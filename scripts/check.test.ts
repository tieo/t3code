// oxlint-disable effecttsgo/node-builtin-import -- runs the script as `vp run check` does, in a child Node process
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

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
