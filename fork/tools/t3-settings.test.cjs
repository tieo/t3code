"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const script = path.join(__dirname, "t3-settings.cjs");
const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), "t3-settings-"));
const json = (dir, name, value) => {
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify(value));
  return file;
};
const run = (args) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });

test("declared views replace those of the same id, views added in the app stay, and set values win", () => {
  const dir = scratch();
  const file = json(dir, "settings.json", {
    theme: "dark",
    linkedEnvironmentsEnabled: false,
    linkedViews: [
      { id: "mine", label: "Mine", upstream: "http://127.0.0.1:1/" },
      { id: "declared", label: "Old", upstream: "http://127.0.0.1:2/" },
    ],
  });
  const views = json(dir, "views.json", [
    { id: "declared", label: "New", icon: "shield-check", upstream: "http://127.0.0.1:3/" },
  ]);
  const set = json(dir, "set.json", {
    linkedEnvironmentsEnabled: true,
    autoResumeLimitedThreads: true,
  });
  const result = run([file, "--linked-views", views, "--set", set]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), {
    theme: "dark",
    linkedEnvironmentsEnabled: true,
    linkedViews: [
      { id: "mine", label: "Mine", upstream: "http://127.0.0.1:1/" },
      { id: "declared", label: "New", icon: "shield-check", upstream: "http://127.0.0.1:3/" },
    ],
    autoResumeLimitedThreads: true,
  });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test("a server that never ran gets no settings file", () => {
  const dir = scratch();
  const file = path.join(dir, "userdata", "settings.json");
  assert.equal(
    run([file, "--set", json(dir, "set.json", { idleCompaction: "beforeCacheExpires" })]).status,
    0,
  );
  assert.equal(fs.existsSync(file), false);
});

test("an aligned file is not rewritten", () => {
  const dir = scratch();
  const file = json(dir, "settings.json", { autoResumeLimitedThreads: true });
  const old = new Date(2000, 0, 1);
  fs.utimesSync(file, old, old);
  assert.equal(
    run([file, "--set", json(dir, "set.json", { autoResumeLimitedThreads: true })]).status,
    0,
  );
  assert.equal(fs.statSync(file).mtimeMs, old.getTime());
});

test("broken JSON is reported and left as it is", () => {
  const dir = scratch();
  const file = path.join(dir, "settings.json");
  fs.writeFileSync(file, '{"linkedViews": ');
  const result = run([file, "--set", json(dir, "set.json", { a: 1 })]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /not readable JSON/);
  assert.equal(fs.readFileSync(file, "utf8"), '{"linkedViews": ');
});

test("views without an id are refused before the file is touched", () => {
  const dir = scratch();
  const file = json(dir, "settings.json", {});
  assert.equal(run([file, "--linked-views", json(dir, "views.json", [{ label: "x" }])]).status, 2);
  assert.equal(fs.readFileSync(file, "utf8"), "{}");
});
