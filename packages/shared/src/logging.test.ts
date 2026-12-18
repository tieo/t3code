// oxlint-disable effecttsgo/node-builtin-import -- reads back the log files the logger wrote in a temp dir, synchronously
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, expect } from "vite-plus/test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { decodeRotatedFile, makeAsyncRotatingFileSink } from "./logging.ts";

const tempDirectories: string[] = [];

const makeTempDirectory = (): string => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-logging-"));
  tempDirectories.push(directory);
  return directory;
};

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

effectIt.layer(NodeServices.layer)("rotating file sinks", (it) => {
  it.effect("serializes concurrent appends across rotation and resumes an existing file", () =>
    Effect.gen(function* () {
      const directory = makeTempDirectory();
      const filePath = NodePath.join(directory, "async.log");
      NodeFS.writeFileSync(`${filePath}.50`, "obsolete");
      const lines = Array.from(
        { length: 100 },
        (_, index) => `${index.toString().padStart(3, "0")}\n`,
      );
      const sink = yield* makeAsyncRotatingFileSink({ filePath, maxBytes: 32, maxFiles: 20 });
      yield* Effect.forEach(lines, (line) => sink.write(line), {
        concurrency: "unbounded",
        discard: true,
      });
      const resumed = yield* makeAsyncRotatingFileSink({ filePath, maxBytes: 32, maxFiles: 20 });
      yield* resumed.write("100\n");
      expect(NodeFS.existsSync(`${filePath}.50`)).toBe(false);
      const backups = NodeFS.readdirSync(directory)
        .filter((name) => name.startsWith("async.log."))
        .sort((a, b) => Number(b.slice(10)) - Number(a.slice(10)));
      const contents = [...backups, "async.log"].map((name) =>
        NodeFS.readFileSync(NodePath.join(directory, name), "utf8"),
      );
      expect(contents.every((chunk) => Buffer.byteLength(chunk) <= 32)).toBe(true);
      expect(contents.join("")).toBe(lines.join("") + "100\n");
    }),
  );

  it.effect("gzips each backup as it rotates out and keeps every line readable", () =>
    Effect.gen(function* () {
      const directory = makeTempDirectory();
      const filePath = NodePath.join(directory, "trace.ndjson");
      const lines = Array.from({ length: 40 }, (_, index) => `{"span":${index}}\n`);
      const sink = yield* makeAsyncRotatingFileSink({
        filePath,
        maxBytes: 64,
        maxFiles: 50,
        compressBackups: true,
      });
      for (const line of lines) yield* sink.write(line);

      const backups = NodeFS.readdirSync(directory)
        .filter((name) => /^trace\.ndjson\.\d+$/.test(name))
        .sort((a, b) => Number(b.slice(13)) - Number(a.slice(13)));
      expect(backups.length).toBeGreaterThan(1);
      const raw = backups.map((name) => NodeFS.readFileSync(NodePath.join(directory, name)));
      expect(raw.every((bytes) => bytes[0] === 0x1f && bytes[1] === 0x8b)).toBe(true);
      const texts = yield* Effect.forEach(
        [...raw, NodeFS.readFileSync(filePath)],
        decodeRotatedFile,
      );
      expect(texts.join("")).toBe(lines.join(""));
    }),
  );

  it.effect("removes the oldest backups once they pass the byte budget", () =>
    Effect.gen(function* () {
      const directory = makeTempDirectory();
      const filePath = NodePath.join(directory, "trace.ndjson");
      const sink = yield* makeAsyncRotatingFileSink({
        filePath,
        maxBytes: 32,
        maxFiles: 50,
        maxBackupBytes: 100,
      });
      for (let index = 0; index < 40; index++)
        yield* sink.write(`${String(index).padStart(30, "0")}\n`);

      const backups = NodeFS.readdirSync(directory).filter((name) => /\.\d+$/.test(name));
      const sizes = backups.map((name) => NodeFS.statSync(NodePath.join(directory, name)).size);
      expect(sizes.reduce((sum, size) => sum + size, 0)).toBeLessThanOrEqual(100);
      // The newest backups are the ones kept.
      expect(backups.toSorted()).toEqual(["trace.ndjson.1", "trace.ndjson.2", "trace.ndjson.3"]);
    }),
  );
});
