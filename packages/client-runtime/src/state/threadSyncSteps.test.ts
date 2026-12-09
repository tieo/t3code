import { describe, expect, it } from "@effect/vitest";

import type { SupervisorConnectionState } from "../connection/model.ts";
import {
  recordThreadSyncMark,
  threadSyncTimeline,
  threadSyncView,
  type ThreadSyncAttempt,
  type ThreadSyncStep,
} from "./threadSyncSteps.ts";

type Connection = Pick<SupervisorConnectionState, "phase" | "stage" | "retryAt">;
const connected: Connection = { phase: "connected", stage: null, retryAt: null };
const connecting = (stage: Connection["stage"]): Connection => ({
  phase: "connecting",
  stage,
  retryAt: null,
});

const record = (marks: ReadonlyArray<readonly [ThreadSyncStep, number]>) =>
  marks.reduce<ThreadSyncAttempt | undefined>(
    (attempt, [step, at]) => recordThreadSyncMark(attempt, step, at),
    undefined,
  );

const view = (input: {
  readonly connection: Connection;
  readonly attempt?: ThreadSyncAttempt | undefined;
  readonly now: number;
  readonly status?: "empty" | "cached" | "synchronizing" | "live" | "deleted";
  readonly hasError?: boolean;
}) =>
  threadSyncView({
    status: input.status ?? "synchronizing",
    hasError: input.hasError ?? false,
    connection: input.connection,
    attempt: input.attempt,
    now: input.now,
  });

describe("threadSyncView", () => {
  it("shows connecting with seconds since the attempt began", () => {
    const attempt = record([
      ["route", 1_000],
      ["socket", 1_400],
    ]);
    expect(view({ connection: connecting("opening"), attempt, now: 3_000 })).toEqual({
      kind: "connecting",
      steps: ["active", "pending", "pending"],
      elapsedMs: 2_000,
    });
  });

  it("waits for the host from the host config step on", () => {
    const attempt = record([
      ["route", 0],
      ["socket", 300],
      ["config", 700],
    ]);
    expect(view({ connection: connecting("synchronizing"), attempt, now: 3_700 })).toEqual({
      kind: "waiting",
      steps: ["done", "active", "pending"],
      elapsedMs: 3_000,
    });
  });

  it("keeps waiting through the thread request on the same attempt", () => {
    const attempt = record([
      ["config", 1_000],
      ["request", 1_200],
    ]);
    expect(view({ connection: connected, attempt, now: 4_000 })?.kind).toBe("waiting");
    expect(view({ connection: connected, attempt, now: 4_000 })).toMatchObject({
      elapsedMs: 3_000,
    });
  });

  it("says the host is not answering after five seconds without a reply", () => {
    const attempt = record([["request", 0]]);
    expect(view({ connection: connected, attempt, now: 4_999 })?.kind).toBe("waiting");
    expect(view({ connection: connected, attempt, now: 5_000 })).toEqual({
      kind: "slow",
      steps: ["done", "slow", "pending"],
      elapsedMs: 5_000,
    });
  });

  it("loads messages once this attempt's first items arrived", () => {
    const attempt = record([
      ["request", 0],
      ["apply", 9_000],
    ]);
    expect(view({ connection: connected, attempt, now: 9_500 })).toEqual({
      kind: "loading",
      steps: ["done", "done", "active"],
      elapsedMs: 500,
    });
  });

  it("counts down to the supervisor's retry time", () => {
    const attempt = record([
      ["route", 0],
      ["retry", 10_000],
    ]);
    expect(
      view({
        connection: { phase: "backoff", stage: null, retryAt: 14_000 },
        attempt,
        now: 11_000,
      }),
    ).toEqual({ kind: "retry", retryInMs: 3_000, retryFraction: 0.75 });
  });

  it("shows a failed sync while the thread holds an error", () => {
    expect(view({ connection: connected, attempt: undefined, now: 0, hasError: true })).toEqual({
      kind: "failed",
      steps: ["done", "failed", "pending"],
    });
  });

  it("shows nothing once live, deleted, offline, blocked or unwanted", () => {
    const attempt = record([["request", 0]]);
    expect(view({ connection: connected, attempt, now: 1, status: "live" })).toBeNull();
    expect(view({ connection: connected, attempt, now: 1, status: "deleted" })).toBeNull();
    for (const phase of ["offline", "blocked", "available"] as const) {
      expect(
        view({ connection: { phase, stage: null, retryAt: null }, attempt, now: 1 }),
      ).toBeNull();
    }
  });
});

describe("recordThreadSyncMark", () => {
  it("starts a new attempt on a route check, a retry, or a request after items arrived", () => {
    expect(
      record([
        ["route", 0],
        ["socket", 1],
        ["route", 2],
      ]),
    ).toEqual([{ step: "route", at: 2 }]);
    expect(
      record([
        ["route", 0],
        ["retry", 5],
      ]),
    ).toEqual([{ step: "retry", at: 5 }]);
    expect(
      record([
        ["request", 0],
        ["apply", 1],
        ["request", 9],
      ]),
    ).toEqual([{ step: "request", at: 9 }]);
  });

  it("keeps the attempt it was given when the step repeats or items come without a request", () => {
    const attempt = record([["request", 0]]);
    expect(recordThreadSyncMark(attempt, "request", 5)).toBe(attempt);
    const live = record([
      ["request", 0],
      ["apply", 1],
    ]);
    expect(recordThreadSyncMark(live, "apply", 50)).toBe(live);
  });
});

describe("threadSyncTimeline", () => {
  it("gives each measured step its duration and merges request and apply into messages", () => {
    const attempt = record([
      ["route", 0],
      ["socket", 300],
      ["config", 700],
      ["request", 900],
      ["apply", 14_000],
    ]);
    expect(threadSyncTimeline(attempt, 15_000, "loading")).toEqual({
      totalMs: 15_000,
      rows: [
        { step: "route", durationMs: 300, state: "done" },
        { step: "socket", durationMs: 400, state: "done" },
        { step: "config", durationMs: 200, state: "done" },
        { step: "messages", durationMs: 14_100, state: "active" },
      ],
    });
  });

  it("marks the open step slow or failed as the row shows it", () => {
    const attempt = record([["request", 0]]);
    expect(threadSyncTimeline(attempt, 6_000, "slow").rows).toEqual([
      { step: "messages", durationMs: 6_000, state: "slow" },
    ]);
    expect(threadSyncTimeline(attempt, 6_000, "failed").rows).toEqual([
      { step: "messages", durationMs: 6_000, state: "failed" },
    ]);
    expect(threadSyncTimeline(undefined, 6_000, "failed")).toEqual({ totalMs: 0, rows: [] });
  });
});
