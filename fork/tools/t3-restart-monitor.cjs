#!/usr/bin/env node
// Restarts per day (systemd's "Stopping" line in the journal) and runs held for a restart (the
// event log from the kept sequence: a released run loses its hold reason in the projection). A hold
// within HOLD_WINDOW_MS after a stop was made by it; later ones joined a queue still held.
// Usage in README.md.
"use strict";

const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");

const DAYS = 7;
const HOLD_WINDOW_MS = 10 * 60_000;
const WAIT_MS = 30 * 60_000;
const ACTIVE = ["queued", "preparing", "starting", "running", "waiting"];
const TOOL = "t3-restarts";

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!argv[i].startsWith("--") || argv[i + 1] === undefined)
      throw new Error(`bad argument ${argv[i]}`);
    args[argv[i].slice(2)] = argv[i + 1];
  }
  args.unit ||= process.env.T3_SERVER_UNIT || "t3-code.service";
  for (const need of ["db", "state"]) if (!args[need]) throw new Error(`--${need} is needed`);
  return args;
}

// `journalctl -o short-unix` lines of systemd stopping the unit, as epoch ms.
function stopsFromJournal(text) {
  const stops = [];
  for (const line of text.split("\n")) {
    const m = /^(\d+(?:\.\d+)?) \S+ systemd\[1\]: Stopping /.exec(line);
    if (m) stops.push(Math.round(Number(m[1]) * 1000));
  }
  return stops;
}

// The runs held for a restart since the cursor, and the active runs now. A
// first pass (cursor null) starts at the log's end.
function readDb(file, cursor) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 10000");
    const end = db
      .prepare("SELECT coalesce(max(sequence), 0) AS s FROM orchestration_events")
      .get().s;
    const holds =
      cursor === null
        ? []
        : db
            .prepare(
              `SELECT coalesce(json_extract(payload_json, '$.id'), json_extract(payload_json, '$.runId')) AS runId,
                 json_extract(payload_json, '$.threadId') AS threadId,
                 coalesce(json_extract(payload_json, '$.queueHeldAt'), occurred_at) AS heldAt
               FROM orchestration_events
               WHERE sequence > ? AND sequence <= ?
                 AND event_type IN ('run.created', 'run.updated')
                 AND payload_json LIKE '%"queueHoldReason":"restart"%'
                 AND json_extract(payload_json, '$.queueHoldReason') = 'restart'`,
            )
            .all(cursor, end)
            .map((row) => ({ runId: row.runId, threadId: row.threadId, heldAt: toMs(row.heldAt) }))
            .filter((row) => row.heldAt !== null);
    const active = db
      .prepare(
        `SELECT count(*) AS n FROM orchestration_v2_projection_runs
         WHERE status IN (${ACTIVE.map(() => "?").join(",")})
           AND NOT (status = 'queued' AND json_type(payload_json, '$.queueHeld') IS 'true')`,
      )
      .get(...ACTIVE).n;
    return { holds, active, cursor: end };
  } finally {
    db.close();
  }
}

function toMs(value) {
  if (typeof value === "number") return value;
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

const day = (ms) => new Date(ms).toISOString().slice(0, 10);
const clock = (ms) => new Date(ms).toISOString().slice(11, 16);

const distinct = (holds, key) => new Set(holds.map((hold) => hold[key])).size;

// What to tell the owner, and the state to keep once told. A first pass only
// learns, so an old backlog is never sent.
function findings({ stops, holds, active, markAt, unit, state, now }) {
  const sorted = [...stops].sort((a, b) => a - b);
  const prev = state ?? { lastHoldingStop: 0, lastWaitMark: 0, held: {} };
  const sets = new Map(Object.entries(prev.held ?? {}).map(([d, runs]) => [d, new Set(runs)]));
  for (const hold of holds) {
    const d = day(hold.heldAt);
    if (!sets.has(d)) sets.set(d, new Set());
    sets.get(d).add(hold.runId);
  }
  const held = {};
  for (const [d, runs] of sets) if (Date.parse(d) >= now - DAYS * 86_400_000) held[d] = [...runs];

  const byStop = new Map();
  for (const hold of holds) {
    const stop = sorted.findLast((at) => at <= hold.heldAt);
    if (stop === undefined || hold.heldAt - stop >= HOLD_WINDOW_MS) continue;
    if (!byStop.has(stop)) byStop.set(stop, []);
    byStop.get(stop).push(hold);
  }
  const alerts = [];
  let lastHoldingStop = prev.lastHoldingStop ?? 0;
  for (const [stop, list] of [...byStop].sort((a, b) => a[0] - b[0])) {
    if (stop <= lastHoldingStop) continue;
    lastHoldingStop = stop;
    if (state !== null)
      alerts.push(
        `T3 restart at ${clock(stop)}Z held ${distinct(list, "runId")} queued run(s) in ${distinct(list, "threadId")} thread(s)`,
      );
  }
  const waiting = markAt !== null && now - markAt >= WAIT_MS ? markAt : 0;
  if (state !== null && waiting && waiting !== prev.lastWaitMark) {
    alerts.push(
      `T3 build waits ${Math.round((now - waiting) / 60_000)} min for idle, ${active} active run(s); systemctl restart ${unit} to take it now`,
    );
  }

  const days = new Map();
  for (const at of sorted) {
    const d = days.get(day(at)) ?? { day: day(at), restarts: 0, held: 0 };
    d.restarts += 1;
    days.set(d.day, d);
  }
  for (const [d, runs] of Object.entries(held))
    days.set(d, { ...(days.get(d) ?? { day: d, restarts: 0 }), held: runs.length });
  return {
    days: [...days.values()].sort((a, b) => a.day.localeCompare(b.day)),
    alerts,
    state: { lastHoldingStop, lastWaitMark: waiting || (prev.lastWaitMark ?? 0), held },
  };
}

const withOwner = (line, owner) => `${line}. ${TOOL}, owner "${owner}"`;

function main(argv) {
  const args = parseArgs(argv);
  const now = Date.now();
  const journal = spawnSync(
    "journalctl",
    ["--system", "-u", args.unit, "--since", `-${DAYS}d`, "-o", "short-unix", "--no-pager", "-q"],
    { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
  );
  if (journal.status !== 0)
    throw new Error(`journalctl failed: ${journal.stderr.trim().slice(0, 300)}`);
  const state = fs.existsSync(args.state) ? JSON.parse(fs.readFileSync(args.state, "utf8")) : null;
  const { holds, active, cursor } = readDb(args.db, state?.cursor ?? null);
  const markAt = args.mark && fs.existsSync(args.mark) ? fs.statSync(args.mark).mtimeMs : null;
  const result = findings({
    stops: stopsFromJournal(journal.stdout),
    holds,
    active,
    markAt,
    unit: args.unit,
    state,
    now,
  });

  for (const d of result.days)
    console.log(`${d.day} restarts ${d.restarts}, runs held for a restart ${d.held}`);
  for (const alert of result.alerts) {
    const line = withOwner(alert, args.thread ?? "none");
    console.log(line);
    if (!args.thread || !args.send) continue;
    const sent = spawnSync(args.send, ["send", args.thread], {
      input: `${line}\n`,
      encoding: "utf8",
    });
    // Unsent, the state stays, so the next pass tries again.
    if (sent.status !== 0)
      throw new Error(
        `t3-send to ${args.thread} failed (${sent.status}): ${sent.stderr.trim().slice(0, 300)}`,
      );
  }
  fs.writeFileSync(args.state, JSON.stringify({ ...result.state, cursor }));
  return 0;
}

module.exports = { readDb, stopsFromJournal, findings, withOwner, parseArgs };

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
