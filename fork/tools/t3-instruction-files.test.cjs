"use strict";
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { normalizePaths, syncFile } = require("./t3-instruction-files.cjs");

function mkTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "t3-instruction-files-"));
}

describe("normalizePaths", () => {
  it("accepts absolute and tilde paths and deduplicates in order", () => {
    assert.deepEqual(
      normalizePaths([
        "/home/u/projects/code/codeguard/rules/general.md",
        "~/projects/code/codeguard/rules/personal.md",
        "/home/u/projects/code/codeguard/rules/general.md",
      ]),
      [
        "/home/u/projects/code/codeguard/rules/general.md",
        "~/projects/code/codeguard/rules/personal.md",
      ],
    );
  });

  it("rejects relative paths", () => {
    assert.throws(() => normalizePaths(["rules/general.md"]), /must be absolute/);
  });
});

describe("syncFile", () => {
  it("writes atomically with mode 0600, preserves unrelated settings, and is idempotent", () => {
    const dir = mkTmp();
    try {
      const settingsPath = path.join(dir, "userdata", "settings.json");
      fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
      fs.writeFileSync(
        settingsPath,
        JSON.stringify(
          {
            linkedEnvironmentsEnabled: true,
            mcpServers: { neuland: { enabled: true } },
          },
          null,
          2,
        ),
        { mode: 0o644 },
      );

      const files = [
        "/home/u/projects/code/codeguard/rules/general.md",
        "/home/u/projects/code/codeguard/rules/personal.md",
      ];
      const first = syncFile({ file: settingsPath, files });
      assert.equal(first.changed, true);
      assert.equal(fs.statSync(settingsPath).mode & 0o777, 0o600);

      const saved = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
      assert.equal(saved.linkedEnvironmentsEnabled, true);
      assert.deepEqual(saved.mcpServers, { neuland: { enabled: true } });
      assert.deepEqual(saved.agentInstructionFiles, files);

      const mtime1 = fs.statSync(settingsPath).mtimeMs;
      const second = syncFile({ file: settingsPath, files });
      assert.equal(second.changed, false);
      assert.equal(fs.statSync(settingsPath).mtimeMs, mtime1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("creates settings.json via CLI when missing", () => {
    const dir = mkTmp();
    try {
      const settingsPath = path.join(dir, "fresh", "settings.json");
      execFileSync(process.execPath, [
        path.join(__dirname, "t3-instruction-files.cjs"),
        settingsPath,
        "/home/u/projects/codeguard/rules/general.md",
        "/home/u/projects/codeguard/rules/work.md",
      ]);

      const saved = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
      assert.deepEqual(saved.agentInstructionFiles, [
        "/home/u/projects/codeguard/rules/general.md",
        "/home/u/projects/codeguard/rules/work.md",
      ]);
      assert.equal(fs.statSync(settingsPath).mode & 0o777, 0o600);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
