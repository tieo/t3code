// Delivery of automatic messages to sessions in T3 Code, and the roster of
// those sessions.
//
// T3 Code runs on one host (T3_HOST); its `t3` command talks to the server
// there. Elsewhere the same command runs over ssh. T3_HOST=local names the
// host's own server, for a host whose sessions run on a T3 server of its own
// with no ssh way to another. A session is a
// thread, known by its title and its project's folder: each session works in
// a project at a worktree of its repository's folder named <folder>-t3-pilot,
// or at the folder itself. Inside a session T3CODE_THREAD_ID names its thread.
//
// `t3 thread send` starts a turn on an idle thread and gives a busy one the
// message as its next turn; nothing running is interrupted.
//
// AGENT_TRANSPORT names how a host reaches its sessions: unset or "t3" is T3
// Code; "paseo" is the Paseo daemon, which only the work laptop still runs and
// declares in its own configuration. transport() is the one place scripts read
// it, so a host never falls back from one to the other.
'use strict';
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

// The package build (fork/nix/t3-send.nix) replaces both defaults with the
// values the deploying configuration names.
const DEFAULT_HOST = 'local';
const DEFAULT_HOME = '/var/lib/t3-code';
const T3_HOST = process.env.T3_HOST || DEFAULT_HOST;
const TIMEOUT_MS = 60000;
// T3 Code's state on T3_HOST, as the t3 wrapper there sets it.
const T3_HOME = process.env.T3CODE_HOME || DEFAULT_HOME;

// "t3" or "paseo"; anything else is a configuration error, never a guess.
function transport(env = process.env) {
  const value = env.AGENT_TRANSPORT || 't3';
  if (value !== 't3' && value !== 'paseo') throw new Error(`AGENT_TRANSPORT is ${JSON.stringify(value)}, not t3 or paseo`);
  return value;
}

// The thread of the session this process runs in, or '' outside one: the
// session's own thread under T3 Code, its Paseo agent on a Paseo host.
function ownSession(env = process.env) {
  return (transport(env) === 'paseo' ? env.PASEO_AGENT_ID : env.T3CODE_THREAD_ID) || '';
}

function isLocal(host = T3_HOST, hostname = os.hostname()) {
  return host === 'local' || host === hostname;
}

// The name of the host T3_HOST is, as rosters and transcripts name it.
function serverHost(hostname = os.hostname()) {
  return T3_HOST === 'local' ? hostname : T3_HOST;
}

const SYSTEM_T3 = '/run/current-system/sw/bin/t3';

function t3(args, input, run = spawnSync, { local = isLocal(), exists = fs.existsSync } = {}) {
  const opts = { encoding: 'utf8', timeout: TIMEOUT_MS, input, maxBuffer: 64 << 20 };
  const argv = local
    ? ['t3', args]
    : ['ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', T3_HOST, 't3', ...args.map((a) => `'${String(a).replace(/'/g, "'\\''")}'`)]];
  let r = run(argv[0], argv[1], opts);
  // Systemd units with a narrow PATH can omit /run/current-system/sw/bin,
  // where NixOS installs t3; retry there when bare `t3` is ENOENT.
  if (local && r.error?.code === 'ENOENT' && exists(SYSTEM_T3)) {
    r = run(SYSTEM_T3, args, opts);
  }
  if (r.error) throw new Error(`t3 ${args[0]} ${args[1]}: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`t3 ${args[0]} ${args[1]} exited ${r.status}: ${(r.stderr || r.stdout || '').trim().split('\n').slice(-2).join(' ')}`);
  return r.stdout;
}

// Delivers `text` to thread `thread`; throws when T3 Code did not take it.
function send(thread, text, run) {
  t3(['thread', 'send', thread, '-'], text, run);
}

// Whether the thread holds a message containing `needle`: null where it could
// not be read, so a caller sends again rather than lose the message.
function readBack(thread, needle, run) {
  try {
    return t3(['thread', 'show', thread, '--json'], undefined, run).includes(needle);
  } catch (e) {
    console.error(`reading back thread ${thread} failed: ${e.message}`);
    return null;
  }
}

// The threads of the projects at `dir`'s T3 worktree (<dir>-t3-pilot) and at
// `dir` itself, together: a repository can have both, and the session working
// on it may be in either. Null where T3 Code has neither or does not answer.
function listThreads(cwd, run) {
  const dir = String(cwd).replace(/^~(?=\/|$)/, os.homedir()).replace(/\/+$/, '');
  let found = null;
  for (const project of [`${dir}-t3-pilot`, dir]) {
    try {
      found = [...(found || []), ...JSON.parse(t3(['thread', 'list', '--project', project, '--json'], undefined, run))];
    } catch (e) {
      if (!/No T3 Code project matches/.test(e.message)) {
        console.error(`listing T3 threads of ${project} failed: ${e.message}`);
        return null;
      }
    }
  }
  return found;
}

// The top-level thread titled `name` (any case) of the projects at the
// agent's folder and its T3 worktree, the newest where several are; null where
// T3 Code has none.
function threadFor({ name, cwd }, run) {
  if (!name || !cwd) return null;
  const threads = listThreads(cwd, run);
  if (!threads) return null;
  const want = name.trim().toLowerCase();
  const hit = threads
    .filter((t) => !t.parentThreadId && String(t.title || '').trim().toLowerCase() === want)
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))[0];
  return hit ? hit.threadId : null;
}

// The main thread of the repository at `dir`: the newest top-level thread of
// its projects, which is the session working on it. A session can work in
// another clone or worktree of the same repository under a name of its own
// (a repository worked on in a clone named otherwise), so where no project sits
// at `dir` the thread is the newest top-level one in the roster whose folder
// has the same origin. Null where neither finds one.
function threadForRepo(dir, run, { all = () => roster(), originOf = gitOrigin } = {}) {
  const threads = listThreads(dir, run);
  const hit = (threads ?? [])
    .filter((t) => !t.parentThreadId)
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))[0];
  if (hit) return hit.threadId;
  const origin = originOf(dir);
  if (!origin) return null;
  let entries;
  try {
    entries = all();
  } catch (e) {
    console.error(`finding the thread of ${dir} by its origin failed: ${e.message}`);
    return null;
  }
  const same = entries
    .filter((t) => !t.parentThreadId && (t.origin ?? (t.cwd ? originOf(t.cwd) : null)) === origin)
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))[0];
  return same ? same.id : null;
}

// The origin of the checkout at `dir` as owner/name; null where it is no
// checkout or has no origin.
const origins = new Map();
function gitOrigin(dir) {
  const full = String(dir).replace(/^~(?=\/|$)/, os.homedir()).replace(/\/+$/, '');
  if (!origins.has(full)) {
    const r = spawnSync('git', ['-C', full, 'remote', 'get-url', 'origin'], { encoding: 'utf8', timeout: 10000 });
    // owner/name, the same for an ssh and an https remote of one repository.
    const m = r.status === 0 ? /([^/:]+)\/([^/]+?)(?:\.git)?\/?$/.exec(r.stdout.trim()) : null;
    origins.set(full, m ? `${m[1]}/${m[2]}`.toLowerCase() : null);
  }
  return origins.get(full);
}

// Run states in which a thread's session is working (or about to).
const ACTIVE_RUNS = new Set(['queued', 'preparing', 'starting', 'running', 'waiting']);

// Every thread of every project, read on T3_HOST from T3 Code's state
// database (read only: the CLI lists one project's top-level threads at a
// time and costs a second of CPU each). Archived and deleted threads are left
// out. Each entry has
//   id, name        the thread's id and title
//   parentThreadId  the thread it was forked from or works for, or null
//   cwd             the folder its session works in: its worktree, else its
//                   project's folder
//   status          "running" while a run is queued or under way, else "idle"
//   updatedAt       when the thread last changed
//   sessionId       its latest Claude session (the transcript's file name),
//                   or null where it never ran Claude
//   host            T3_HOST, where the session and its transcripts are
function localRoster(home = T3_HOME) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(home, 'userdata', 'statev2.sqlite'), { readOnly: true });
  try {
    const roots = new Map(db.prepare('SELECT project_id AS id, workspace_root AS root FROM projection_projects').all().map((p) => [p.id, p.root]));
    const sessions = new Map();
    for (const row of db.prepare("SELECT thread_id AS thread, json_extract(payload_json, '$.nativeThreadRef.nativeId') AS native FROM orchestration_v2_projection_provider_threads WHERE driver = 'claudeAgent' ORDER BY updated_at").all()) {
      // A Claude run not yet started names a placeholder, not a session.
      if (row.native && !String(row.native).startsWith('pending:')) sessions.set(row.thread, row.native);
    }
    const runs = new Map();
    for (const row of db.prepare('SELECT thread_id AS thread, status FROM orchestration_v2_projection_runs ORDER BY ordinal').all()) runs.set(row.thread, row.status);
    const hasTurnItems = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'orchestration_v2_projection_turn_items'").get());
    const runCols = new Set(db.prepare('PRAGMA table_info(orchestration_v2_projection_runs)').all().map((c) => c.name));
    const hasRichRuns = hasTurnItems && runCols.has('run_id') && runCols.has('provider') && runCols.has('requested_at');
    const activeRunStmt = hasRichRuns ? db.prepare(`
      SELECT run_id AS runId, provider, status, requested_at AS requestedAt
      FROM orchestration_v2_projection_runs
      WHERE thread_id = ? AND status IN ('queued','preparing','starting','running','waiting')
      ORDER BY CASE WHEN status = 'queued' THEN 1 ELSE 0 END, ordinal ASC
      LIMIT 1
    `) : null;
    const lastActivityStmt = hasRichRuns
      ? db.prepare('SELECT MAX(updated_at) AS lastAt FROM orchestration_v2_projection_turn_items WHERE run_id = ?')
      : null;
    const busyToolStmt = hasRichRuns ? db.prepare(`
      SELECT 1 AS busy
      FROM orchestration_v2_projection_turn_items
      WHERE run_id = ?
        AND type IN ('command_execution', 'dynamic_tool', 'subagent', 'file_change', 'file_search', 'web_search', 'user_input_request', 'secret_request', 'link_request')
        AND status IN ('pending', 'running', 'waiting')
      LIMIT 1
    `) : null;
    return db.prepare("SELECT thread_id AS id, project_id AS project, title, updated_at AS updatedAt, json_extract(payload_json, '$.worktreePath') AS worktree, json_extract(payload_json, '$.lineage.parentThreadId') AS parent FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL AND archived_at IS NULL").all().map((t) => {
      const running = ACTIVE_RUNS.has(runs.get(t.id));
      let activeRun;
      if (running && activeRunStmt) {
        const active = activeRunStmt.get(t.id);
        if (active) {
          const lastAt = lastActivityStmt.get(active.runId)?.lastAt;
          const lastActivityAt = lastAt && Date.parse(lastAt) >= Date.parse(active.requestedAt || 0) ? lastAt : active.requestedAt;
          activeRun = {
            runId: active.runId,
            provider: active.provider,
            status: active.status,
            requestedAt: active.requestedAt,
            lastActivityAt,
            waitingOnTool: Boolean(busyToolStmt.get(active.runId)),
          };
        }
      }
      return {
        id: t.id,
        name: t.title,
        parentThreadId: t.parent || null,
        cwd: t.worktree || roots.get(t.project) || null,
        status: running ? 'running' : 'idle',
        updatedAt: t.updatedAt,
        sessionId: sessions.get(t.id) || null,
        host: serverHost(),
        // The repository a top-level thread works in, read here where its folder
        // is, so another host can match a thread to a checkout of its own.
        origin: !t.parent && (t.worktree || roots.get(t.project)) ? gitOrigin(t.worktree || roots.get(t.project)) : null,
        ...(activeRun ? { activeRun } : {}),
      };
    });
  } finally {
    db.close();
  }
}

// The roster (localRoster) from any host: on T3_HOST this file runs it in a
// child process (node:sqlite warns on stderr in-process), elsewhere
// `t3-roster` over ssh, the same file as T3_HOST installs it
// (fork/nix/nixos-module.nix). Throws where it could not be read, so no
// caller takes a failure for "no sessions".
function roster(run = spawnSync) {
  const argv = isLocal()
    ? [process.execPath, ['--no-warnings', __filename, 'roster']]
    : ['ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', T3_HOST, 't3-roster']];
  const r = run(argv[0], argv[1], { encoding: 'utf8', timeout: TIMEOUT_MS, maxBuffer: 256 << 20 });
  if (r.error) throw new Error(`T3 roster: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`T3 roster exited ${r.status}: ${(r.stderr || '').trim().split('\n').slice(-2).join(' ')}`);
  return JSON.parse(r.stdout);
}

// The top-level thread titled `name` (any case) anywhere in the roster `all`,
// the newest where several are; null where there is none.
function threadNamed(all, name) {
  const want = String(name || '').trim().toLowerCase();
  if (!want) return null;
  return all
    .filter((t) => !t.parentThreadId && String(t.name || '').trim().toLowerCase() === want)
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))[0] ?? null;
}

// Starts a thread titled `title` in the project at `dir` (its T3 worktree
// <dir>-t3-pilot where T3 Code has one, else `dir`) with `text` as its first
// message, and returns its id.
function start(dir, title, text, run) {
  const full = String(dir).replace(/^~(?=\/|$)/, os.homedir()).replace(/\/+$/, '');
  let last;
  for (const project of [`${full}-t3-pilot`, full]) {
    try {
      return t3(['thread', 'start', project, '-', '--title', title], text, run).trim().split('\n').pop();
    } catch (e) {
      if (!/No T3 Code project matches/.test(e.message)) throw e;
      last = e;
    }
  }
  throw last;
}

// The thread `to` names: a thread id of the roster, else the top-level thread
// of that title. Null where there is none.
function resolve(all, to) {
  return all.find((t) => t.id === to) ?? threadNamed(all, to) ?? bareId(all, to);
}

// The native id a session sees of its own thread ("c3dfeba2-...") is the part
// of the T3 id after its last ':' ("import:claudeAgent:c3dfeba2-..."); it
// names a thread only where exactly one id ends in it.
function bareId(all, to) {
  const hits = all.filter((t) => typeof t.id === 'string' && t.id.slice(t.id.lastIndexOf(':') + 1) === to);
  return hits.length === 1 ? hits[0] : undefined;
}

// The command line, for programs that hand a session work (the NeuBuy and
// monitoring feeds):
//   t3-send find <thread id or title>
//     prints the thread's roster entry as JSON; exit 3 where there is none
//   t3-send send <thread id or title> [--file F] [--start-in DIR] [--if-idle]
//     delivers F (else stdin) and prints the thread's id. Without a thread of
//     that title, --start-in starts one in the project at DIR; else exit 3.
//     --if-idle leaves a working thread alone: exit 4, nothing sent.
// Any other failure exits 1 with the reason on stderr.
function main(argv, { run, out = process.stdout, all = () => roster(run) } = {}) {
  const [command, to, ...rest] = argv;
  const flag = (name) => {
    const i = rest.indexOf(name);
    return i < 0 ? null : rest[i + 1];
  };
  if (command === 'roster') {
    out.write(JSON.stringify(localRoster()));
    return 0;
  }
  if (!['find', 'send'].includes(command) || !to) {
    console.error('usage: t3-send find <thread> | t3-send send <thread> [--file F] [--start-in DIR] [--if-idle]');
    return 1;
  }
  const thread = resolve(all(), to);
  if (command === 'find') {
    if (!thread) {
      console.error(`no T3 thread is named ${to}`);
      return 3;
    }
    out.write(`${JSON.stringify(thread)}\n`);
    return 0;
  }
  if (thread && rest.includes('--if-idle') && thread.status === 'running') return 4;
  const text = fs.readFileSync(flag('--file') ?? 0, 'utf8');
  if (thread) {
    send(thread.id, text, run);
    out.write(`${thread.id}\n`);
    return 0;
  }
  if (!flag('--start-in')) {
    console.error(`no T3 thread is named ${to}`);
    return 3;
  }
  out.write(`${start(flag('--start-in'), to, text, run)}\n`);
  return 0;
}

module.exports = { isLocal, serverHost, send, start, readBack, threadFor, threadForRepo, threadNamed, resolve, roster, localRoster, transport, ownSession, main, t3, T3_HOST };

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
