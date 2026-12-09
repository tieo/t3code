"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const script = path.join(__dirname, "t3-restart-when-idle.py");

function makeEnv(statuses) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t3-restart-"));
  const db = path.join(root, "statev2.sqlite");
  const con = new DatabaseSync(db);
  con.exec("CREATE TABLE orchestration_v2_projection_runs (status TEXT)");
  const ins = con.prepare("INSERT INTO orchestration_v2_projection_runs (status) VALUES (?)");
  for (const s of statuses) ins.run(s);
  con.close();

  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  const log = path.join(root, "systemctl.log");
  fs.writeFileSync(
    path.join(bin, "systemctl"),
    `#!${process.execPath}\nconst fs = require('node:fs');\nconst args = process.argv.slice(2);\nif (args.includes('show')) { process.stdout.write('${process.pid}\\n'); }\nelse { fs.appendFileSync(${JSON.stringify(log)}, args.join(' ') + '\\n'); }\n`,
    { mode: 0o755 },
  );
  const run = (declared = "/nix/store/aaaa-t3/bin/t3", extraArgs = []) =>
    spawnSync("python3", [script, declared, db, "t3code.service", "--user", ...extraArgs], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        XDG_RUNTIME_DIR: root,
      },
    });
  const mark = path.join(root, "t3code.service-restart-pending");
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "");
  return { run, mark, calls };
}

test("restarts immediately when idle", () => {
  const { run, mark, calls } = makeEnv(["completed"]);
  const r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(calls(), /--user restart t3code\.service/);
  assert.equal(fs.existsSync(mark), false);
});

test("never restarts while a run is active, however long the new build waits", () => {
  const { run, mark, calls } = makeEnv(["running"]);
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  assert.equal(calls(), "");
  assert.equal(fs.existsSync(mark), true);
  assert.match(first.stdout, /waiting for idle with 1 active run/);

  const past = new Date(fs.statSync(mark).mtimeMs - 24 * 3600_000);
  fs.utimesSync(mark, past, past);
  const later = run();
  assert.equal(later.status, 0, later.stderr);
  assert.equal(calls(), "");
  assert.equal(later.stdout, "");
});

test("with --restart-after, a busy server restarts once the build has waited that long", () => {
  const { run, mark, calls } = makeEnv(["running"]);
  assert.equal(run(undefined, ["--restart-after", "30"]).status, 0);
  assert.equal(calls(), "");
  const marked = fs.statSync(mark).mtimeMs;
  const early = new Date(marked - 20 * 60_000);
  fs.utimesSync(mark, early, early);
  assert.equal(run(undefined, ["--restart-after", "30"]).stdout, "");
  assert.equal(calls(), "");
  const late = new Date(marked - 31 * 60_000);
  fs.utimesSync(mark, late, late);
  const restarted = run(undefined, ["--restart-after", "30"]);
  assert.equal(restarted.status, 0, restarted.stderr);
  assert.match(calls(), /--user restart t3code\.service/);
  assert.match(restarted.stdout, /after waiting 31 min with 1 active run/);
  assert.equal(fs.existsSync(mark), false);
});

test("restarts when --env value differs even if binary matches, and skips when both match", () => {
  const { run, calls } = makeEnv(["completed"]);
  const curBin = fs.readFileSync(`/proc/${process.pid}/cmdline`, "utf8").split("\0")[0];
  const same = run(curBin, ["--env", `PATH=${process.env.PATH}`]);
  assert.equal(same.status, 0, same.stderr);
  assert.equal(calls(), "");

  const diff = run(curBin, ["--env", "T3CODE_PRE_TOOL_GUARDS=/nix/store/new-guards"]);
  assert.equal(diff.status, 0, diff.stderr);
  assert.match(calls(), /--user restart t3code\.service/);
  assert.match(diff.stdout, /T3CODE_PRE_TOOL_GUARDS changed/);
});
