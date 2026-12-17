// oxlint-disable effecttsgo/node-builtin-import -- asks the real git binary which config it reads.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

describe("git test setup", () => {
  it("starts tests without the repository selectors git exported to the run", async () => {
    // Importing again isolates git config afresh; the stub restores this file's config afterwards.
    vi.stubEnv("GIT_CONFIG_GLOBAL", process.env.GIT_CONFIG_GLOBAL);
    onTestFinished(() => {
      const reimported = process.env.GIT_CONFIG_GLOBAL;
      vi.unstubAllEnvs();
      if (reimported && reimported !== process.env.GIT_CONFIG_GLOBAL) {
        NodeFS.rmSync(NodePath.dirname(reimported), { recursive: true, force: true });
      }
    });
    vi.stubEnv("GIT_DIR", "/repo/.git/worktrees/wt");
    vi.stubEnv("GIT_INDEX_FILE", "/repo/.git/worktrees/wt/index");
    vi.stubEnv("GIT_EDITOR", "true");

    vi.resetModules();
    await import("./gitEnv.ts");

    expect(process.env).not.toHaveProperty("GIT_DIR");
    expect(process.env).not.toHaveProperty("GIT_INDEX_FILE");
    expect(process.env.GIT_EDITOR).toBe("true");
  });

  it("starts tests without the host's git config", () => {
    const config = NodeChildProcess.execFileSync("git", ["config", "--list", "--show-scope"], {
      cwd: NodeOS.tmpdir(),
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_COUNT: "0" },
    });
    expect(
      config.split("\n").filter((line) => line !== "" && !line.startsWith("global\t")),
    ).toEqual([]);
    expect(config).not.toMatch(/hookspath|gpgsign/iu);
  });
});
