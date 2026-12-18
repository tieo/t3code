"use strict";
const assert = require("node:assert/strict");
const { after, test } = require("node:test");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const script = path.join(__dirname, "t3-provider-binaries.cjs");
const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
const scratches = [];
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-provider-binaries-"));
  scratches.push(dir);
  return dir;
};
after(() => {
  for (const dir of scratches) fs.rmSync(dir, { recursive: true, force: true });
});

test("a server that never ran gets the instances with their binaries", () => {
  const file = path.join(scratch(), "userdata", "settings.json");
  const result = run(
    file,
    "claudeAgent=/home/u/.nix-profile/bin/claude-linux",
    "codex=/home/u/.nix-profile/bin/codex",
  );
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), {
    providerInstances: {
      claudeAgent: {
        driver: "claudeAgent",
        config: { binaryPath: "/home/u/.nix-profile/bin/claude-linux" },
      },
      codex: { driver: "codex", config: { binaryPath: "/home/u/.nix-profile/bin/codex" } },
    },
  });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test("what the user set stays, a binary set by hand is replaced", () => {
  const file = path.join(scratch(), "settings.json");
  const before = {
    idleCompaction: "onReturn",
    providerInstances: {
      claudeAgent: {
        driver: "claudeAgent",
        usageAccess: "allowed",
        config: { binaryPath: "claude", launchArgs: "--chrome" },
      },
      claudeWork: { driver: "claudeAgent", config: { homePath: "/home/u/.claude-work" } },
    },
  };
  fs.writeFileSync(file, JSON.stringify(before));
  assert.equal(run(file, "claudeAgent=/home/u/bin/claude-linux").status, 0);
  const after = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(after.idleCompaction, "onReturn");
  assert.deepEqual(after.providerInstances.claudeAgent, {
    driver: "claudeAgent",
    usageAccess: "allowed",
    config: { binaryPath: "/home/u/bin/claude-linux", launchArgs: "--chrome" },
  });
  assert.deepEqual(after.providerInstances.claudeWork, before.providerInstances.claudeWork);
});

test("a file already right is not written", () => {
  const file = path.join(scratch(), "settings.json");
  fs.writeFileSync(
    file,
    JSON.stringify({
      providerInstances: {
        codex: { driver: "codex", config: { binaryPath: "/home/u/bin/codex" } },
      },
    }),
  );
  const old = new Date(2000, 0, 1);
  fs.utimesSync(file, old, old);
  assert.equal(run(file, "codex=/home/u/bin/codex").status, 0);
  assert.equal(fs.statSync(file).mtimeMs, old.getTime());
});

test("a broken file is reported and left for the server", () => {
  const file = path.join(scratch(), "settings.json");
  fs.writeFileSync(file, '{"providerInstances": ');
  const result = run(file, "codex=/home/u/bin/codex");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /not readable JSON/);
  assert.equal(fs.readFileSync(file, "utf8"), '{"providerInstances": ');
});

test("a relative binary or a missing instance id is refused", () => {
  const file = path.join(scratch(), "settings.json");
  assert.equal(run(file, "codex=codex").status, 2);
  assert.equal(run(file, "=/home/u/bin/codex").status, 2);
  assert.equal(fs.existsSync(file), false);
});
