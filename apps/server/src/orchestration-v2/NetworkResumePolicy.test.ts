import { assert, describe, it } from "@effect/vitest";

import {
  afterFailedAttempt,
  initialNetworkResumeState,
  NETWORK_RESUME_MAX_ATTEMPTS,
  networkResumeBlock,
  networkResumeDelayMs,
  networkResumeStartsAllowed,
  type NetworkResumeFacts,
} from "./NetworkResumePolicy.ts";

const MIN = 60_000;
const open: NetworkResumeFacts = {
  archived: false,
  deleted: false,
  settled: false,
  snoozedUntilMs: null,
  pendingRuntimeRequest: false,
  newerRun: false,
  stopRequested: false,
};

describe("network resume backoff", () => {
  it("tries 60 s after the failure, then waits 2, 4, 8 and 15 minutes, and gives up at 6", () => {
    const first = initialNetworkResumeState("run:1", 1_000_000, undefined, 1_000_000);
    assert.equal(first.nextAttemptAtMs, 1_000_000 + MIN);
    const delays: Array<number> = [];
    let state = first;
    let at = first.nextAttemptAtMs;
    while (!state.gaveUp) {
      state = afterFailedAttempt(state, at);
      delays.push(state.nextAttemptAtMs - at);
      at = state.nextAttemptAtMs;
    }
    assert.deepEqual(
      delays,
      [2, 4, 8, 15, 15, 15].map((minutes) => minutes * MIN),
    );
    assert.equal(state.attempts, NETWORK_RESUME_MAX_ATTEMPTS);
    assert.equal(networkResumeDelayMs(1), 2 * MIN);
  });

  it("continues the count of a resumed run that fails by network again within the hour", () => {
    const previous = {
      runId: "run:1",
      attempts: 3,
      nextAttemptAtMs: 0,
      gaveUp: false,
      resumedAtMs: 1_000_000,
    };
    assert.equal(initialNetworkResumeState("run:2", 1_100_000, previous, 1_100_000).attempts, 3);
    assert.equal(
      initialNetworkResumeState("run:2", 9_000_000, previous, 9_000_000).attempts,
      0,
      "an hour later it is a new outage",
    );
    assert.equal(
      initialNetworkResumeState("run:2", 1_100_000, { ...previous, attempts: 6 }, 1_100_000).gaveUp,
      true,
    );
  });
});

describe("networkResumeBlock", () => {
  it.each<[string, Partial<NetworkResumeFacts>, string | null]>([
    ["nothing blocks", {}, null],
    ["archived", { archived: true }, "archived"],
    ["deleted", { deleted: true }, "deleted"],
    ["a newer run exists", { newerRun: true }, "newer_run"],
    ["the user stopped it", { stopRequested: true }, "stopped"],
    ["settled", { settled: true }, "settled"],
    ["snoozed into the future", { snoozedUntilMs: 2_000 }, "snoozed"],
    ["snooze that ended", { snoozedUntilMs: 500 }, null],
    ["a question waits for the user", { pendingRuntimeRequest: true }, "pending_request"],
    ["delegated task whose parent waits, even settled", { settled: true, parentWaits: true }, null],
    ["delegated task whose parent is done", { parentWaits: false }, "parent_done"],
  ])("%s", (_name, facts, expected) => {
    assert.equal(networkResumeBlock({ ...open, ...facts }, 1_000), expected);
  });
});

describe("networkResumeStartsAllowed", () => {
  it("allows two starts per 10 s window", () => {
    assert.equal(networkResumeStartsAllowed(null, 0), 2);
    assert.equal(networkResumeStartsAllowed(0, 9_999), 0);
    assert.equal(networkResumeStartsAllowed(0, 10_000), 2);
  });
});
