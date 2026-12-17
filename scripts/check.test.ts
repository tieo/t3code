// oxlint-disable effecttsgo/node-builtin-import -- runs the script as `vp run check` does, in a child Node process
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

it("refuses to start where the host has less memory than the check needs", () => {
  const result = NodeChildProcess.spawnSync(
    process.execPath,
    [NodePath.join(import.meta.dirname, "check.ts")],
    {
      encoding: "utf8",
      // CI runners always run, so the gate is tried as on a developer host.
      env: { ...process.env, CI: "", T3_CHECK_AVAILABLE_MEMORY_GIB: "0.5" },
    },
  );
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(
    /vp run check: this run needs about \d+ GiB and this host has 0\.5 GiB available/,
  );
  // Nothing ran: the Astro check would print its own header first.
  expect(result.stdout).toBe("");
});
