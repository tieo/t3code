"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { stopsFromJournal, findings, withOwner, parseArgs } = require("./t3-restart-monitor.cjs");

const T = Date.parse("2026-12-09T03:07:22Z");
const unit = "t3-code.service";
const base = { stops: [T], holds: [], active: 0, markAt: null, unit, now: T + 3600_000 };

test("reads systemd stopping lines of the unit, not the server output that mentions them", () => {
  const text = [
    "1796785642.128625 staging systemd[1]: Stopping T3 Code...",
    "1796785660.261885 staging systemd[1]: Started T3 Code.",
    '1796785661.000000 staging t3[1]: "systemd[1]: Stopping something" in a log line',
  ].join("\n");
  assert.deepEqual(stopsFromJournal(text), [1796785642129]);
});

const told = { lastHoldingStop: 0, lastWaitMark: 0, held: {} };

test("a restart followed by held queues is told once; a hold long after it is counted, not told", () => {
  const holds = [
    { runId: "r1", threadId: "a", heldAt: T + 20_000 },
    { runId: "r1", threadId: "a", heldAt: T + 20_000 },
    { runId: "r2", threadId: "a", heldAt: T + 21_000 },
    { runId: "r3", threadId: "b", heldAt: T + 60_000 },
    { runId: "r4", threadId: "c", heldAt: T + 3000_000 },
  ];
  const first = findings({ ...base, holds, state: told });
  assert.deepEqual(first.alerts, ["T3 restart at 03:07Z held 3 queued run(s) in 2 thread(s)"]);
  assert.deepEqual(first.days, [{ day: "2026-12-09", restarts: 1, held: 4 }]);
  const again = findings({
    ...base,
    holds: [{ runId: "r5", threadId: "a", heldAt: T + 300_000 }],
    state: first.state,
  });
  assert.deepEqual(again.alerts, []);
  assert.deepEqual(again.days, [{ day: "2026-12-09", restarts: 1, held: 5 }]);
  assert.deepEqual(findings({ ...base, holds: [], state: told }).alerts, []);
});

test("the first pass learns without telling", () => {
  const first = findings({ ...base, holds: [], state: null });
  assert.deepEqual(first.alerts, []);
});

test("a build waiting for idle past 30 min is told once per deploy", () => {
  const quiet = { ...base, stops: [], holds: [] };
  assert.deepEqual(findings({ ...quiet, markAt: base.now - 10 * 60_000, state: told }).alerts, []);
  const late = findings({ ...quiet, markAt: base.now - 40 * 60_000, active: 72, state: told });
  assert.deepEqual(late.alerts, [
    `T3 build waits 40 min for idle, 72 active run(s); systemctl restart ${unit} to take it now`,
  ]);
  assert.deepEqual(
    findings({ ...quiet, markAt: base.now - 40 * 60_000, active: 72, state: late.state }).alerts,
    [],
  );
});

test("every alert line stays under 160 characters with its owner", () => {
  const holds = Array.from({ length: 99999 }, (_, i) => ({
    runId: `r${i}`,
    threadId: `t${i}`,
    heldAt: T + 1000,
  }));
  const { alerts } = findings({
    ...base,
    holds,
    markAt: base.now - 99999 * 60_000,
    active: 99999,
    state: told,
  });
  assert.equal(alerts.length, 2);
  for (const alert of alerts)
    assert.ok(withOwner(alert, "t3code").length < 160, withOwner(alert, "t3code"));
});

test("the unit comes from --unit, else T3_SERVER_UNIT, else t3-code.service", () => {
  const prior = process.env.T3_SERVER_UNIT;
  try {
    delete process.env.T3_SERVER_UNIT;
    const need = ["--db", "d", "--state", "s"];
    assert.equal(parseArgs(need).unit, "t3-code.service");
    process.env.T3_SERVER_UNIT = "t3-code-test.service";
    assert.equal(parseArgs(need).unit, "t3-code-test.service");
    assert.equal(parseArgs([...need, "--unit", "x.service"]).unit, "x.service");
  } finally {
    if (prior === undefined) delete process.env.T3_SERVER_UNIT;
    else process.env.T3_SERVER_UNIT = prior;
  }
});
