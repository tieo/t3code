// oxlint-disable effecttsgo/node-builtin-import -- runs the script as `vp run check` does, in a child Node process
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { expect, it } from "vite-plus/test";

import { ancestorCgroupRoom } from "./lib/memory-gate.ts";

const check = (args: ReadonlyArray<string>, availableGiB: string) =>
  NodeChildProcess.spawnSync(
    process.execPath,
    [NodePath.join(import.meta.dirname, "check.ts"), ...args],
    {
      cwd: NodePath.join(import.meta.dirname, ".."),
      encoding: "utf8",
      // CI runners always run, so the gate is tried as on a developer host. An empty peak
      // history keeps the defaults this test is about.
      env: {
        ...process.env,
        CI: "",
        T3_CHECK_AVAILABLE_MEMORY_GIB: availableGiB,
        T3_CHECK_PEAKS_FILE: NodePath.join(import.meta.dirname, "no-such-peaks.json"),
      },
    },
  );

it("refuses to start where the host has less memory than the check needs", () => {
  const result = check([], "0.5");
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(
    /vp run check: this run needs about \d+ GiB and this host has 0\.5 GiB available/,
  );
  // Nothing ran: the Astro check would print its own header first.
  expect(result.stdout).toBe("");
});

it("sizes a check of a few web files by the web program, not by the file count", () => {
  // Type-aware lint loads the whole web program: a few web files peaked at 6.4 GiB.
  const result = check(["apps/web/src/main.tsx"], "6");
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(/this run needs about ([7-9]|\d\d) GiB/);
});

effectIt.effect("counts the room left in a shared parent slice, not only the job's own limit", () =>
  Effect.gen(function* () {
    // A queued job's own cgroup allows 18 GiB, but its slice holds 14 GiB and sibling jobs
    // use 11 of them: the job may only take the remaining 3.
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "cgroup-" });
    const GiB = 1024 ** 3;
    const level = Effect.fn(function* (dir: string, max: string, current: number) {
      yield* fs.makeDirectory(path.join(root, dir), { recursive: true });
      yield* fs.writeFileString(path.join(root, dir, "memory.max"), `${max}\n`);
      yield* fs.writeFileString(path.join(root, dir, "memory.current"), `${current}\n`);
    });
    yield* level("batch.slice", String(14 * GiB), 11 * GiB);
    yield* level("batch.slice/job.scope", String(18 * GiB), 1 * GiB);
    yield* level("other.slice", "max", 0);
    const procCgroup = path.join(root, "self-cgroup");
    yield* fs.writeFileString(procCgroup, "0::/batch.slice/job.scope\n");
    expect(yield* ancestorCgroupRoom(procCgroup, root)).toBe(3 * GiB);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
