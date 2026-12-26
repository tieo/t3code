"use strict";
const assert = require("node:assert/strict");
const { after, test } = require("node:test");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const script = path.join(__dirname, "t3-restart-when-idle.py");
const roots = [];
after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

function makeEnv(statuses) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t3-restart-"));
  roots.push(root);
  const db = path.join(root, "statev2.sqlite");
  const con = new DatabaseSync(db);
  con.exec("CREATE TABLE orchestration_v2_projection_runs (status TEXT, payload_json TEXT)");
  const ins = con.prepare(
    "INSERT INTO orchestration_v2_projection_runs (status, payload_json) VALUES (?, ?)",
  );
  for (const s of statuses) {
    if (typeof s === "string") ins.run(s, "{}");
    else ins.run(s.status, JSON.stringify({ queueHeld: s.held }));
  }
  con.exec("CREATE TABLE orchestration_events (sequence INTEGER)");
  con.close();

  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  const log = path.join(root, "systemctl.log");
  fs.writeFileSync(
    path.join(bin, "systemctl"),
    `#!${process.execPath}\nconst fs = require('node:fs');\nconst args = process.argv.slice(2);\nif (args.includes('show')) { process.stdout.write('${process.pid}\\n'); }\nelse { fs.appendFileSync(${JSON.stringify(log)}, args.join(' ') + '\\n'); }\n`,
    { mode: 0o755 },
  );
  // Session scopes are read from a fake cgroup tree under root, empty unless a test fills it.
  const run = (declared = "/nix/store/aaaa-t3/bin/t3", extraArgs = [], extraEnv = {}) =>
    spawnSync("python3", [script, declared, db, "t3code.service", "--user", ...extraArgs], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        XDG_RUNTIME_DIR: root,
        T3_SESSION_CGROUPS: path.join(root, "cg"),
        T3_PROC_ROOT: path.join(root, "proc"),
        ...extraEnv,
      },
    });
  // A process in a session scope: cgroup.procs lists its pid, /proc/<pid>/cmdline its command.
  const sessionProcess = (scope, pid, argv) => {
    const dir = path.join(root, "cg", "app.slice", scope);
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, "cgroup.procs"), `${pid}\n`);
    const proc = path.join(root, "proc", String(pid));
    fs.mkdirSync(proc, { recursive: true });
    fs.writeFileSync(path.join(proc, "cmdline"), `${argv.join("\0")}\0`);
    return proc;
  };
  // Dates the mark that long before it was first written, so repeated calls do not add up.
  let markedAt;
  const ageMark = (minutes) => {
    markedAt ??= fs.statSync(mark).mtimeMs;
    const at = new Date(markedAt - minutes * 60_000);
    fs.utimesSync(mark, at, at);
  };
  const runRaw = (args, extraEnv = {}) =>
    spawnSync("python3", [script, ...args.map((a) => (a === "$DB" ? db : a))], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        XDG_RUNTIME_DIR: root,
        T3_SESSION_CGROUPS: path.join(root, "cg"),
        ...extraEnv,
      },
    });
  const mark = path.join(root, "t3code.service-restart-pending");
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "");
  return { db, root, run, runRaw, mark, calls, sessionProcess, ageMark };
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
  assert.match(later.stdout, /still waiting after 24 h for idle with 1 active run/);
  assert.equal(fs.existsSync(mark), true);
});

test("logs that it still waits once per hour, and keeps the wait's start", () => {
  const { run, mark, ageMark } = makeEnv(["running"]);
  run();
  assert.equal(run().stdout, "", "no line within the first hour");
  ageMark(61);
  const started = fs.statSync(mark).mtimeMs;
  assert.match(run().stdout, /still waiting after 1 h/);
  assert.equal(run().stdout, "", "once per hour");
  assert.equal(fs.statSync(mark).mtimeMs, started);
  ageMark(125);
  assert.match(run().stdout, /still waiting after 2 h/);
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

// A restart ends every session's provider process and the commands it still runs. A
// turn that ended leaves no active run, so the gate reads the sessions' scopes.
test("waits while a session still runs a queued or remote job, restarts once it ended", () => {
  const { run, mark, calls, sessionProcess } = makeEnv(["completed"]);
  const proc = sessionProcess("t3code-claude-abc12345.scope", 4242, [
    "node",
    "/run/current-system/sw/bin/heavy-queue",
    "run",
    "--mem",
    "8",
    "--",
    "probe",
  ]);
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  assert.equal(calls(), "", "no restart while the job runs");
  assert.equal(fs.existsSync(mark), true);
  assert.match(
    first.stdout,
    /waiting for idle with 0 active runs but 1 job\(s\) of sessions \(node \/run\/current-system\/sw\/bin\/heavy-queue/,
  );
  fs.writeFileSync(
    path.join(proc, "cmdline"),
    ["/bin/claude", "--output-format", "stream-json", ""].join("\0"),
  );
  assert.equal(run().status, 0);
  assert.match(calls(), /--user restart t3code\.service/);
  assert.equal(fs.existsSync(mark), false);
});

test("sessions of any provider hold the restart, a T3 job's scope does not", () => {
  const { run, calls, sessionProcess } = makeEnv(["completed"]);
  sessionProcess("t3code-job-abc12345.scope", 5001, ["sh", "-c", "pnpm build"]);
  assert.equal(run().status, 0);
  assert.match(calls(), /--user restart t3code\.service/, "a detached T3 job survives the restart");
  const held = makeEnv(["completed"]);
  held.sessionProcess("t3code-codex-abc12345.scope", 5002, [
    "remote-run",
    "--mem",
    "10",
    "--",
    "vp",
    "test",
  ]);
  held.run();
  assert.equal(held.calls(), "");
});

test("jobs hold the restart for 3 hours at most", () => {
  const { run, mark, calls, sessionProcess, ageMark } = makeEnv(["completed"]);
  sessionProcess("t3code-claude-abc12345.scope", 4242, ["deploy-queue", "somehost"]);
  run();
  ageMark(170);
  assert.equal(run().status, 0);
  assert.equal(calls(), "");
  ageMark(181);
  const r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(calls(), /--user restart t3code\.service/);
  assert.match(r.stdout, /after waiting 181 min with 0 active runs but 1 job/);
  assert.equal(fs.existsSync(mark), false);
});

test("--restart-after wins over the job cap when it is shorter, and active runs ignore the job cap", () => {
  const jobs = makeEnv(["completed"]);
  jobs.sessionProcess("t3code-claude-abc12345.scope", 4242, ["heavy-queue", "run"]);
  jobs.run(undefined, ["--restart-after", "30"]);
  jobs.ageMark(31);
  assert.equal(jobs.run(undefined, ["--restart-after", "30"]).status, 0);
  assert.match(jobs.calls(), /--user restart t3code\.service/);

  const busy = makeEnv(["running"]);
  busy.sessionProcess("t3code-claude-abc12345.scope", 4242, ["heavy-queue", "run"]);
  busy.run();
  busy.ageMark(181);
  assert.equal(busy.run().status, 0);
  assert.equal(busy.calls(), "", "active runs never time out at 3 h without --restart-after");
});

test("the system manager's unit form and $T3_SERVER_UNIT still name the unit to restart", () => {
  const { runRaw, calls } = makeEnv(["completed"]);
  const named = runRaw(["/nix/store/aaaa-t3/bin/t3", "$DB", "x.service"]);
  assert.equal(named.status, 0, named.stderr);
  assert.equal(calls(), "restart x.service\n");
  const fromEnv = runRaw(["/nix/store/aaaa-t3/bin/t3", "$DB"], { T3_SERVER_UNIT: "y.service" });
  assert.equal(fromEnv.status, 0, fromEnv.stderr);
  assert.equal(calls(), "restart x.service\nrestart y.service\n");
});

test("--help prints the usage and restarts nothing", () => {
  const { calls } = makeEnv(["completed"]);
  const r = spawnSync("python3", [script, "--help"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Usage: t3-restart-when-idle <declared t3 binary>/);
  assert.equal(calls(), "");
});

test("restart and monitor ignore four stopped prompts and still wait for runnable work", (t) => {
  const { readDb } = require("./t3-restart-monitor.cjs");
  const stopped = Array.from({ length: 4 }, () => ({ status: "queued", held: true }));
  for (const extra of [
    [],
    ["queued"],
    [{ status: "queued", held: false }],
    [{ status: "running", held: true }],
  ]) {
    const { db, root, run, calls } = makeEnv([...stopped, ...extra]);
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(calls().includes("restart"), extra.length === 0);
    assert.equal(readDb(db, null).active, extra.length);
  }
});
