// @effect-diagnostics nodeBuiltinImport:off - Builds transcript files in a temp directory and reads them back to compare bytes.
import { expect, it } from "@effect/vitest";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { codexRollout } from "./fixtures/codexRollout.ts";
import {
  applyWithWriter,
  findProviderHistoryFile,
  readEntryWithWriter,
  readWithWriter,
  writerForDriver,
} from "./ProviderFileEditor.ts";
import { revisionOf } from "./transcriptEdit.ts";

const withRollout = async (run: (path: string, home: string) => Promise<void>) => {
  const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "editor-"));
  try {
    const dir = NodePath.join(home, ".codex", "sessions", "2026", "12", "10");
    await NodeFSP.mkdir(dir, { recursive: true });
    const path = NodePath.join(dir, "rollout-2026-12-10T10-00-00-abc123.jsonl");
    await NodeFSP.writeFile(path, codexRollout);
    await run(path, home);
  } finally {
    await NodeFSP.rm(home, { recursive: true, force: true });
  }
};

it("picks a writer for codex and pi only", () => {
  expect(writerForDriver("codex")?.provider).toBe("codex");
  expect(writerForDriver("pi")?.provider).toBe("pi");
  expect(writerForDriver("claudeAgent")).toBeUndefined();
});

it("reads a codex rollout newest first, edits a user message in the file and keeps a copy", async () => {
  await withRollout(async (path, home) => {
    expect(await findProviderHistoryFile("codex", "abc123", home, {})).toBe(path);
    const writer = writerForDriver("codex")!;
    const read = await readWithWriter(path, writer, undefined);
    const user = read.rows.find((row) => row.text === "run the build and tell me the result")!;
    expect(user.kind).toBe("user");
    expect(await readEntryWithWriter(path, writer, user.uuid)).toBe(user.text);

    const applied = await applyWithWriter({
      path,
      writer,
      expectedRevision: read.revision,
      operations: [{ _tag: "edit", uuid: user.uuid, text: "MANGO" }],
      makeCopy: async () => {
        await NodeFSP.copyFile(path, `${path}.copy`);
        return "copy";
      },
      nowMs: 1,
      newId: () => "00000000-0000-4000-8000-000000000000",
    });
    expect(applied.copy).toBe("copy");
    expect(applied.revision).toBe(revisionOf(await NodeFSP.stat(path)));
    const after = await readWithWriter(path, writer, undefined);
    expect(after.rows.some((row) => row.text === "MANGO")).toBe(true);
    expect(after.rows.some((row) => row.text === "run the build and tell me the result")).toBe(
      false,
    );
    expect(await NodeFSP.readFile(`${path}.copy`, "utf8")).toBe(codexRollout);
  });
});

it("refuses to write when the file changed since it was read", async () => {
  await withRollout(async (path) => {
    const writer = writerForDriver("codex")!;
    const read = await readWithWriter(path, writer, undefined);
    await NodeFSP.appendFile(path, "\n");
    await expect(
      applyWithWriter({
        path,
        writer,
        expectedRevision: read.revision,
        operations: [],
        makeCopy: async () => "copy",
        nowMs: 1,
        newId: () => "x",
      }),
    ).rejects.toMatchObject({ reason: "conflict" });
  });
});
