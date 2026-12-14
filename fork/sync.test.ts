import assert from "node:assert/strict";
import { test } from "node:test";

import { failureStep } from "./sync.ts";

const now = new Date("2026-12-15T00:00:00.000Z");

test("a first failure is reported to the owner only", () => {
  const step = failureStep(null, { base: "v1", tag: "v2" }, now);
  assert.equal(step.escalate, false);
  assert.deepEqual(step.open, {
    base: "v1",
    tag: "v2",
    firstReported: now.toISOString(),
    escalatedThread: null,
  });
});

test("a failure on the same base a later night escalates and keeps its start", () => {
  const open = { base: "v1", tag: "v2", firstReported: "2026-12-14T00:00:00.000Z", escalatedThread: "t" };
  const step = failureStep(open, { base: "v1", tag: "v3" }, now);
  assert.equal(step.escalate, true);
  assert.deepEqual(step.open, { ...open, tag: "v3" });
});

test("main moved since the last failure starts over", () => {
  const open = { base: "v1", tag: "v2", firstReported: "2026-12-14T00:00:00.000Z", escalatedThread: "t" };
  const step = failureStep(open, { base: "v2", tag: "v3" }, now);
  assert.equal(step.escalate, false);
  assert.equal(step.open.escalatedThread, null);
});
