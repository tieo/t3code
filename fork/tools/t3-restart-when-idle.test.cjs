"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const script = path.join(__dirname, "t3-restart-when-idle.py");

function makeEnv(statuses, { maxWait = 1500 } = {}) {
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
        T3_RESTART_MAX_WAIT_S: String(maxWait),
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

test("waits while busy below the cap, then restarts once the cap passes", () => {
  const { run, mark, calls } = makeEnv(["running"], { maxWait: 600 });
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  assert.equal(calls(), "");
  assert.equal(fs.existsSync(mark), true);

  const second = run();
  assert.equal(second.status, 0, second.stderr);
  assert.equal(calls(), "");

  const past = new Date(2000, 0, 1);
  fs.utimesSync(mark, past, past);
  const third = run();
  assert.equal(third.status, 0, third.stderr);
  assert.match(calls(), /--user restart t3code\.service/);
  assert.match(third.stdout, /after waiting \d+ min with 1 active run/);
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
