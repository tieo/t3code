"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const os = require("os");
const t3 = require("./t3-send.cjs");

// A stand-in for spawnSync that answers per t3 subcommand and records calls.
function fake(answers) {
  const calls = [];
  const run = (cmd, args, opts) => {
    calls.push({ cmd, args, input: opts.input });
    const t3args =
      cmd === "ssh" ? args.slice(args.indexOf("t3") + 1).map((a) => a.replace(/^'|'$/g, "")) : args;
    const key = t3args.slice(0, 2).join(" ");
    const a = typeof answers[key] === "function" ? answers[key](t3args) : answers[key];
    return a ?? { status: 1, stderr: `no answer for ${key}`, stdout: "" };
  };
  return { run, calls };
}

const threads = JSON.stringify([
  { threadId: "sub", title: "TV", parentThreadId: "top", updatedAt: "2026-12-06T15:00:00Z" },
  { threadId: "old", title: "TV", parentThreadId: null, updatedAt: "2026-12-05T10:00:00Z" },
  { threadId: "new", title: "tv ", parentThreadId: null, updatedAt: "2026-12-06T10:00:00Z" },
  { threadId: "x", title: "Other", parentThreadId: null, updatedAt: "2026-12-06T16:00:00Z" },
]);

test("an agent finds the newest top-level thread of its name in its folder's T3 worktree", () => {
  const f = fake({
    "thread list": (a) =>
      a[3].endsWith("/tv-t3-pilot")
        ? { status: 0, stdout: threads }
        : { status: 1, stderr: "No T3 Code project matches" },
  });
  assert.equal(t3.threadFor({ name: "TV", cwd: "~/projects/code/tv" }, f.run), "new");
  assert.ok(f.calls[0].args.join(" ").includes(`${os.homedir()}/projects/code/tv-t3-pilot`));
});

test("an agent whose folder is itself the project is found there", () => {
  const f = fake({
    "thread list": (a) =>
      a[3].endsWith("-t3-pilot")
        ? { status: 1, stderr: "No T3 Code project matches '/p-t3-pilot'." }
        : { status: 0, stdout: threads },
  });
  assert.equal(t3.threadFor({ name: "tv", cwd: "/p" }, f.run), "new");
  assert.equal(f.calls.length, 2);
});

test("no thread of that name, no folder, or T3 Code not answering gives null and goes on", () => {
  const error = console.error;
  console.error = () => {};
  try {
    assert.equal(
      t3.threadFor(
        { name: "Nobody", cwd: "/p" },
        fake({ "thread list": { status: 0, stdout: threads } }).run,
      ),
      null,
    );
    assert.equal(t3.threadFor({ name: "TV" }, fake({}).run), null);
    assert.equal(
      t3.threadFor(
        { name: "TV", cwd: "/p" },
        fake({ "thread list": { status: 1, stderr: "connect ECONNREFUSED" } }).run,
      ),
      null,
    );
  } finally {
    console.error = error;
  }
});

test("a message goes in on stdin, and a refused one throws", () => {
  const f = fake({ "thread send": { status: 0, stdout: "" } });
  t3.send("import:codex:1", "hello\nworld", f.run);
  assert.equal(f.calls[0].input, "hello\nworld");
  assert.ok(f.calls[0].args.join(" ").includes("import:codex:1"));
  assert.throws(
    () => t3.send("t", "x", fake({ "thread send": { status: 1, stderr: "unknown thread" } }).run),
    /unknown thread/,
  );
});

test("reading back says whether the thread holds the text, and null where it cannot be read", () => {
  const error = console.error;
  console.error = () => {};
  try {
    assert.equal(
      t3.readBack(
        "t",
        "[deploy-queue ab12]",
        fake({ "thread show": { status: 0, stdout: '{"items":["… [deploy-queue ab12]"]}' } }).run,
      ),
      true,
    );
    assert.equal(
      t3.readBack(
        "t",
        "[deploy-queue ab12]",
        fake({ "thread show": { status: 0, stdout: "{}" } }).run,
      ),
      false,
    );
    assert.equal(t3.readBack("t", "x", fake({}).run), null);
  } finally {
    console.error = error;
  }
});

test("the transport is T3 Code unless the host declares paseo, and anything else is an error", () => {
  assert.equal(t3.transport({}), "t3");
  assert.equal(t3.transport({ AGENT_TRANSPORT: "t3" }), "t3");
  assert.equal(t3.transport({ AGENT_TRANSPORT: "paseo" }), "paseo");
  assert.throws(() => t3.transport({ AGENT_TRANSPORT: "pasoe" }), /not t3 or paseo/);
});

test("the own session is the T3 thread, or the Paseo agent only on a Paseo host", () => {
  assert.equal(t3.ownSession({ T3CODE_THREAD_ID: "th", PASEO_AGENT_ID: "ag" }), "th");
  assert.equal(t3.ownSession({ PASEO_AGENT_ID: "ag" }), "");
  assert.equal(
    t3.ownSession({ AGENT_TRANSPORT: "paseo", T3CODE_THREAD_ID: "th", PASEO_AGENT_ID: "ag" }),
    "ag",
  );
});

test("the roster is read over ssh off the T3 host, and a failure throws rather than read as no sessions", () => {
  const calls = [];
  const all = t3.roster((cmd, args) => {
    calls.push([cmd, ...args]);
    return { status: 0, stdout: '[{"id":"a"}]' };
  });
  assert.deepEqual(all, [{ id: "a" }]);
  if (!t3.isLocal()) assert.deepEqual(calls[0].slice(-2), [t3.T3_HOST, "t3-roster"]);
  assert.throws(
    () => t3.roster(() => ({ status: 255, stderr: "Connection refused" })),
    /Connection refused/,
  );
});

test("T3_HOST=local is the T3 server of the host itself, never one over ssh", () => {
  assert.equal(t3.isLocal("local", "laptop"), true);
  assert.equal(t3.isLocal("server", "server"), true);
  assert.equal(t3.isLocal("server", "desktop"), false);
});

test("a thread is found by its name anywhere in the roster, top-level and newest first", () => {
  const all = JSON.parse(threads).map((t) => ({ ...t, name: t.title }));
  assert.equal(t3.threadNamed(all, "TV").threadId, "new");
  assert.equal(t3.threadNamed(all, "nobody"), null);
  assert.equal(t3.threadNamed(all, ""), null);
});

test("the local roster reads threads, their folders, run state and Claude session from the state database", () => {
  const fs = require("fs");
  const path = require("path");
  const { DatabaseSync } = require("node:sqlite");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "t3-roster-"));
  fs.mkdirSync(path.join(home, "userdata"));
  const db = new DatabaseSync(path.join(home, "userdata", "statev2.sqlite"));
  db.exec(`
    CREATE TABLE projection_projects (project_id TEXT, workspace_root TEXT);
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, project_id TEXT, title TEXT, updated_at TEXT, deleted_at TEXT, archived_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_runs (thread_id TEXT, ordinal INTEGER, status TEXT);
    CREATE TABLE orchestration_v2_projection_provider_threads (thread_id TEXT, driver TEXT, updated_at TEXT, payload_json TEXT);
    INSERT INTO projection_projects VALUES ('p', '/home/u/tv-t3-pilot');
    INSERT INTO orchestration_v2_projection_threads VALUES
      ('top', 'p', 'TV', '2026-12-06', NULL, NULL, '{"lineage":{"parentThreadId":null}}'),
      ('sub', 'p', 'Review', '2026-12-06', NULL, NULL, '{"worktreePath":"/home/u/wt","lineage":{"parentThreadId":"top"}}'),
      ('gone', 'p', 'Old', '2026-12-01', '2026-12-02', NULL, '{}'),
      ('shelved', 'p', 'Shelved', '2026-12-01', NULL, '2026-12-02', '{}');
    INSERT INTO orchestration_v2_projection_runs VALUES ('top', 1, 'running'), ('top', 0, 'completed'), ('sub', 0, 'completed');
    INSERT INTO orchestration_v2_projection_provider_threads VALUES
      ('top', 'claudeAgent', '2026-12-05', '{"nativeThreadRef":{"nativeId":"old-session"}}'),
      ('top', 'claudeAgent', '2026-12-06', '{"nativeThreadRef":{"nativeId":"session-1"}}'),
      ('top', 'claudeAgent', '2026-12-07', '{"nativeThreadRef":{"nativeId":"pending:run:x"}}'),
      ('sub', 'codex', '2026-12-06', '{"nativeThreadRef":{"nativeId":"codex-1"}}');
  `);
  db.close();
  try {
    const all = t3.localRoster(home);
    assert.deepEqual(all.map((t) => t.id).sort(), ["sub", "top"]);
    const top = all.find((t) => t.id === "top");
    assert.deepEqual(
      { ...top, host: undefined },
      {
        id: "top",
        name: "TV",
        parentThreadId: null,
        cwd: "/home/u/tv-t3-pilot",
        status: "running",
        updatedAt: "2026-12-06",
        sessionId: "session-1",
        host: undefined,
        origin: null,
      },
    );
    const sub = all.find((t) => t.id === "sub");
    assert.equal(sub.cwd, "/home/u/wt");
    assert.equal(sub.parentThreadId, "top");
    assert.equal(sub.status, "idle");
    assert.equal(sub.sessionId, null);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// The command line against a fixed roster; t3 calls answered by `answers`.
function cli(argv, answers, all) {
  const f = fake(answers);
  let printed = "";
  const error = console.error;
  const errors = [];
  console.error = (m) => errors.push(m);
  try {
    const code = t3.main(argv, {
      run: f.run,
      out: {
        write: (s) => {
          printed += s;
        },
      },
      all: () => all,
    });
    return { code, printed, errors, calls: f.calls };
  } finally {
    console.error = error;
  }
}

test("the command line sends to a thread found by title or id and prints its id", () => {
  const fs = require("fs");
  const path = require("path");
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "t3-send-")), "prompt.md");
  fs.writeFileSync(file, "new offers");
  const all = [{ id: "d1", name: "Dealer", parentThreadId: null, status: "idle", updatedAt: "2" }];
  const byName = cli(
    ["send", "dealer", "--file", file],
    { "thread send": { status: 0, stdout: "" } },
    all,
  );
  assert.equal(byName.code, 0);
  assert.equal(byName.printed, "d1\n");
  assert.equal(byName.calls[0].input, "new offers");
  assert.equal(
    cli(["send", "d1", "--file", file], { "thread send": { status: 0, stdout: "" } }, all).printed,
    "d1\n",
  );
  fs.rmSync(path.dirname(file), { recursive: true });
});

test("a busy thread is left alone with --if-idle, and a missing one is started only with --start-in", () => {
  const fs = require("fs");
  const path = require("path");
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "t3-send-")), "prompt.md");
  fs.writeFileSync(file, "alerts");
  const busy = [
    { id: "m1", name: "Monitor", parentThreadId: null, status: "running", updatedAt: "2" },
  ];
  const left = cli(["send", "Monitor", "--file", file, "--if-idle"], {}, busy);
  assert.equal(left.code, 4);
  assert.equal(left.calls.length, 0);
  const missing = cli(["send", "Monitor", "--file", file], {}, []);
  assert.equal(missing.code, 3);
  assert.equal(missing.calls.length, 0);
  const started = cli(
    ["send", "Monitor", "--file", file, "--start-in", "/home/u/config"],
    {
      "thread start": (a) =>
        a[2] === "/home/u/config-t3-pilot"
          ? { status: 0, stdout: "new-thread\n" }
          : { status: 1, stderr: "unexpected project" },
    },
    [],
  );
  assert.equal(started.code, 0);
  assert.equal(started.printed, "new-thread\n");
  assert.ok(
    started.calls[0].args.join(" ").includes("--title Monitor") ||
      started.calls[0].args.join(" ").includes("'--title' 'Monitor'"),
  );
  fs.rmSync(path.dirname(file), { recursive: true });
});

test("a refused send fails the command, never reported as sent", () => {
  const fs = require("fs");
  const path = require("path");
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "t3-send-")), "prompt.md");
  fs.writeFileSync(file, "x");
  const all = [{ id: "d1", name: "Dealer", parentThreadId: null, status: "idle", updatedAt: "2" }];
  assert.throws(
    () =>
      cli(
        ["send", "Dealer", "--file", file],
        { "thread send": { status: 1, stderr: "thread is archived" } },
        all,
      ),
    /archived/,
  );
  fs.rmSync(path.dirname(file), { recursive: true });
});

test("find prints the thread, or exits 3 where none has that title", () => {
  const all = [
    { id: "d1", name: "Dealer", parentThreadId: null, status: "running", updatedAt: "2" },
  ];
  const found = cli(["find", "Dealer"], {}, all);
  assert.equal(found.code, 0);
  assert.equal(JSON.parse(found.printed).status, "running");
  assert.equal(cli(["find", "Nobody"], {}, all).code, 3);
});

test("a repository with no T3 project at its folder goes to the thread working in another clone of it", () => {
  // config-repo is worked on in config-t3-pilot: the checkout-sync watch
  // found no thread for it and handed nothing on.
  const run = () => ({ status: 1, stdout: "", stderr: "No T3 Code project matches" });
  const origins = {
    "/h/config-repo": "owner/config",
    "/h/config-t3-pilot": "owner/config",
    "/h/other": "owner/other",
  };
  const all = () => [
    { id: "old", cwd: "/h/config-t3-pilot", parentThreadId: null, updatedAt: "2026-01-01" },
    { id: "new", cwd: "/h/config-t3-pilot", parentThreadId: null, updatedAt: "2026-02-01" },
    { id: "child", cwd: "/h/config-t3-pilot", parentThreadId: "new", updatedAt: "2026-03-01" },
    { id: "o", cwd: "/h/other", parentThreadId: null, updatedAt: "2026-04-01" },
  ];
  const originOf = (d) => origins[d] ?? null;
  assert.equal(t3.threadForRepo("/h/config-repo", run, { all, originOf }), "new");
  assert.equal(t3.threadForRepo("/h/nothing", run, { all, originOf }), null);
});

test("a host without the thread's folder matches it by the origin the roster read on the T3 host", () => {
  // desktop's checkout-sync found no thread for config-repo: the roster's
  // config-t3-pilot folder is on server only.
  const run = () => ({ status: 1, stdout: "", stderr: "No T3 Code project matches" });
  const all = () => [
    {
      id: "d",
      cwd: "/server/only/config-t3-pilot",
      origin: "owner/config",
      parentThreadId: null,
      updatedAt: "2026-02-01",
    },
  ];
  const originOf = (d) => (d === "/desktop/config-repo" ? "owner/config" : null);
  assert.equal(t3.threadForRepo("/desktop/config-repo", run, { all, originOf }), "d");
});

test("a local t3 call retries /run/current-system/sw/bin/t3 when bare t3 is missing from a narrow PATH", () => {
  // a watch on server omitted /run/current-system/sw/bin from PATH and
  // failed on its first real alert with `spawnSync t3 ENOENT`.
  const calls = [];
  const run = (cmd, args) => {
    calls.push([cmd, args]);
    if (cmd === "t3")
      return {
        error: Object.assign(new Error("spawnSync t3 ENOENT"), { code: "ENOENT" }),
        status: null,
        stdout: "",
        stderr: "",
      };
    return { status: 0, stdout: "delivered\n", stderr: "" };
  };
  assert.equal(
    t3.t3(["thread", "send", "s1", "-"], "msg", run, {
      local: true,
      exists: (p) => p === "/run/current-system/sw/bin/t3",
    }),
    "delivered\n",
  );
  assert.deepEqual(
    calls.map((c) => c[0]),
    ["t3", "/run/current-system/sw/bin/t3"],
  );
  // When /run/current-system/sw/bin/t3 is absent too, the ENOENT error surfaces.
  assert.throws(
    () => t3.t3(["thread", "send", "s1", "-"], "msg", run, { local: true, exists: () => false }),
    /ENOENT/,
  );
});

test("the local roster exposes provider-neutral activeRun progress from turn items for every provider", () => {
  const fs = require("fs");
  const path = require("path");
  const { DatabaseSync } = require("node:sqlite");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "t3-roster-active-"));
  fs.mkdirSync(path.join(home, "userdata"));
  const db = new DatabaseSync(path.join(home, "userdata", "statev2.sqlite"));
  db.exec(`
    CREATE TABLE projection_projects (project_id TEXT, workspace_root TEXT);
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, project_id TEXT, title TEXT, updated_at TEXT, deleted_at TEXT, archived_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_runs (run_id TEXT, thread_id TEXT, ordinal INTEGER, provider TEXT, status TEXT, requested_at TEXT);
    CREATE TABLE orchestration_v2_projection_provider_threads (thread_id TEXT, driver TEXT, updated_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_turn_items (turn_item_id TEXT, thread_id TEXT, run_id TEXT, ordinal INTEGER, type TEXT, status TEXT, updated_at TEXT);
    INSERT INTO projection_projects VALUES ('p', '/home/u/t3code');
    INSERT INTO orchestration_v2_projection_threads VALUES
      ('zen', 'p', 'Build Zen (tundra)', '2026-12-08T16:07:52Z', NULL, NULL, '{}'),
      ('tool', 'p', 'Long build', '2026-12-08T16:00:00Z', NULL, NULL, '{}'),
      ('idle', 'p', 'Done', '2026-12-08T15:00:00Z', NULL, NULL, '{}');
    INSERT INTO orchestration_v2_projection_provider_threads VALUES
      ('zen', 'claudeAgent', '2026-12-08T15:48:12Z', '{"nativeThreadRef":{"nativeId":"stale-claude"}}'),
      ('zen', 'antigravity', '2026-12-08T16:07:52Z', '{"nativeThreadRef":{"nativeId":"ag-1"}}');
    INSERT INTO orchestration_v2_projection_runs VALUES
      ('r-zen-1', 'zen', 146, 'claudeAgent', 'completed', '2026-12-08T15:40:00Z'),
      ('r-zen-2', 'zen', 147, 'antigravity', 'running', '2026-12-08T15:48:11Z'),
      ('r-zen-3', 'zen', 148, 'antigravity', 'queued', '2026-12-08T16:06:00Z'),
      ('r-tool-1', 'tool', 1, 'codex', 'running', '2026-12-08T15:45:00Z'),
      ('r-idle-1', 'idle', 1, 'antigravity', 'completed', '2026-12-08T14:59:00Z');
    INSERT INTO orchestration_v2_projection_turn_items VALUES
      ('i1', 'zen', 'r-zen-2', 1, 'dynamic_tool', 'completed', '2026-12-08T16:07:52Z'),
      ('i2', 'tool', 'r-tool-1', 1, 'command_execution', 'running', '2026-12-08T15:46:00Z');
  `);
  db.close();
  try {
    const all = t3.localRoster(home);
    const zen = all.find((x) => x.id === "zen");
    assert.deepEqual(zen.activeRun, {
      runId: "r-zen-2",
      provider: "antigravity",
      status: "running",
      requestedAt: "2026-12-08T15:48:11Z",
      lastActivityAt: "2026-12-08T16:07:52Z",
      waitingOnTool: false,
    });
    const tool = all.find((x) => x.id === "tool");
    assert.deepEqual(tool.activeRun, {
      runId: "r-tool-1",
      provider: "codex",
      status: "running",
      requestedAt: "2026-12-08T15:45:00Z",
      lastActivityAt: "2026-12-08T15:46:00Z",
      waitingOnTool: true,
    });
    const idle = all.find((x) => x.id === "idle");
    assert.equal(idle.activeRun, undefined);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("a bare native thread id resolves to the one roster thread whose id ends in it (NeuBuy alert_to_session, 2026-12-09)", () => {
  const { resolve } = require("./t3-send.cjs");
  const all = [
    { id: "import:claudeAgent:c3dfeba2-b2b8-5e5b-9212-5019d561662f", title: "CAD (3D)" },
    { id: "import:codex:aaaa", title: "one" },
    { id: "import:claudeAgent:aaaa", title: "two" },
  ];
  assert.equal(resolve(all, "c3dfeba2-b2b8-5e5b-9212-5019d561662f")?.title, "CAD (3D)");
  assert.equal(resolve(all, "aaaa"), undefined, "two threads end in it: none");
  assert.equal(resolve(all, "import:codex:aaaa")?.title, "one", "a full id still wins");
});
