// @effect-diagnostics nodeBuiltinImport:off - Drives the real CLI against a throwaway git repository.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { findPrivateNames, parseDenyList } from "./private-names.ts";

const denyList = parseDenyList(["# hosts", "", "alpha-host", "  203.0.113.  ", "Beta2"].join("\n"));

describe("parseDenyList", () => {
  it("keeps one entry per non-empty, non-comment line, trimmed", () => {
    expect(denyList).toEqual(["alpha-host", "203.0.113.", "Beta2"]);
  });
});

describe("findPrivateNames", () => {
  const scan = (content: string) => findPrivateNames([{ path: "a.ts", content }], denyList);

  it("reports file, line and entry for each hit", () => {
    expect(scan("fine\nssh alpha-host now\nand 203.0.113.4")).toEqual([
      { path: "a.ts", line: 2, entry: "alpha-host" },
      { path: "a.ts", line: 3, entry: "203.0.113." },
    ]);
  });

  it("matches case-insensitively and next to punctuation", () => {
    expect(scan("ALPHA-HOST's deploy, beta2-ci-runner")).toHaveLength(2);
  });

  it("does not match inside a longer word", () => {
    expect(scan("xbeta2 beta22 alpha-hosts")).toEqual([]);
  });

  it("reports a line once per entry however often it repeats", () => {
    expect(scan("beta2 beta2 beta2")).toHaveLength(1);
  });

  it("skips binary content", () => {
    expect(scan("beta2\0beta2")).toEqual([]);
  });

  it("finds nothing with an empty deny list", () => {
    expect(findPrivateNames([{ path: "a.ts", content: "beta2" }], [])).toEqual([]);
  });
});

describe("private-names CLI", () => {
  const cli = NodePath.join(import.meta.dirname, "private-names.ts");
  const makeRepo = (files: Record<string, string>) => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "private-names-"));
    NodeChildProcess.execFileSync("git", ["init", "-q"], { cwd: dir });
    for (const [file, content] of Object.entries(files)) {
      NodeFS.mkdirSync(NodePath.dirname(NodePath.join(dir, file)), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(dir, file), content);
    }
    NodeChildProcess.execFileSync("git", ["add", "."], { cwd: dir });
    return dir;
  };
  const run = (dir: string, env: Record<string, string | undefined>) =>
    NodeChildProcess.spawnSync(process.execPath, [cli], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, T3CODE_PRIVATE_NAMES_FILE: undefined, HOME: dir, ...env },
    });

  it("fails on a tracked file that holds a listed name and names where, not what", () => {
    const dir = makeRepo({ "src/a.ts": "const host = 'beta2';\n", "src/b.ts": "ok\n" });
    const list = NodePath.join(dir, "..", `${NodePath.basename(dir)}.list`);
    NodeFS.writeFileSync(list, "beta2\n");
    const result = run(dir, { T3CODE_PRIVATE_NAMES_FILE: list });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/a.ts:1");
    expect(result.stderr).not.toContain("beta2");
    expect(result.stderr).not.toContain("src/b.ts");
  });

  it("passes on a clean tree", () => {
    const dir = makeRepo({ "src/a.ts": "ok\n" });
    const list = NodePath.join(dir, "..", `${NodePath.basename(dir)}.list`);
    NodeFS.writeFileSync(list, "beta2\n");
    expect(run(dir, { T3CODE_PRIVATE_NAMES_FILE: list }).status).toBe(0);
  });

  it("fails when the listed file is missing instead of passing unchecked", () => {
    const dir = makeRepo({ "src/a.ts": "ok\n" });
    const result = run(dir, { T3CODE_PRIVATE_NAMES_FILE: NodePath.join(dir, "absent") });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("absent");
  });

  it("reports a skipped check, not a pass, when no list is configured", () => {
    const dir = makeRepo({ "src/a.ts": "beta2\n" });
    const result = run(dir, {});
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("skipped");
  });
});
