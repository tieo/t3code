import { describe, expect, it } from "@effect/vitest";

import type { SupervisorConnectionState } from "../connection/model.ts";
import {
  recordThreadSyncMark,
  threadSyncRetryFraction,
  threadSyncSeconds,
  threadSyncTimeline,
  threadSyncView,
  type ThreadSyncAttempt,
  type ThreadSyncFailure,
  type ThreadSyncRecord,
  type ThreadSyncStep,
} from "./threadSyncSteps.ts";

type Connection = Pick<SupervisorConnectionState, "phase" | "stage" | "retryAt">;
const connected: Connection = { phase: "connected", stage: null, retryAt: null };
const connecting = (stage: Connection["stage"]): Connection => ({
  phase: "connecting",
  stage,
  retryAt: null,
});

const marks = (steps: ReadonlyArray<readonly [ThreadSyncStep, number]>) =>
  steps.reduce<ThreadSyncRecord | undefined>(
    (sync, [step, at]) => recordThreadSyncMark(sync, step, at),
    undefined,
  );
const record = (steps: ReadonlyArray<readonly [ThreadSyncStep, number]>): ThreadSyncAttempt =>
  marks(steps)?.current ?? [];

const view = (input: {
  readonly connection: Connection;
  readonly attempt?: ThreadSyncAttempt | undefined;
  readonly status?: "empty" | "cached" | "synchronizing" | "live" | "deleted";
  readonly hasError?: boolean;
}) =>
  threadSyncView({
    status: input.status ?? "synchronizing",
    hasError: input.hasError ?? false,
    connection: input.connection,
    attempt: input.attempt,
  });

describe("threadSyncView", () => {
  it("shows connecting from when the attempt began", () => {
    const attempt = record([
      ["route", 1_000],
      ["socket", 1_400],
    ]);
    expect(view({ connection: connecting("opening"), attempt })).toEqual({
      kind: "connecting",
      steps: ["active", "pending", "pending"],
      since: 1_000,
    });
  });

  it("waits for the host from the host config step on", () => {
    const attempt = record([
      ["route", 0],
      ["socket", 300],
      ["config", 700],
    ]);
    expect(view({ connection: connecting("synchronizing"), attempt })).toEqual({
      kind: "waiting",
      steps: ["done", "active", "pending"],
      since: 700,
    });
  });

  it("keeps waiting through the thread request on the same attempt", () => {
    const attempt = record([
      ["config", 1_000],
      ["request", 1_200],
    ]);
    expect(view({ connection: connected, attempt })).toEqual({
      kind: "waiting",
      steps: ["done", "active", "pending"],
      since: 1_000,
    });
  });

  it("keeps waiting however long nothing came back, since a large answer may be on its way", () => {
    const attempt = record([["request", 0]]);
    expect(view({ connection: connected, attempt })?.kind).toBe("waiting");
  });

  it("says the host is not answering only once other frames arrived but none for the request", () => {
    const attempt = record([
      ["request", 0],
      ["silent", 5_000],
    ]);
    expect(view({ connection: connected, attempt })).toEqual({
      kind: "slow",
      steps: ["done", "slow", "pending"],
      since: 0,
    });
  });

  it("says the host is loading the thread once it acknowledged the request, whatever came before", () => {
    const acknowledged = record([
      ["request", 0],
      ["accepted", 300],
    ]);
    expect(view({ connection: connected, attempt: acknowledged })).toEqual({
      kind: "hostLoading",
      steps: ["done", "active", "pending"],
      since: 0,
    });
    const lateAck = record([
      ["request", 0],
      ["silent", 5_000],
      ["accepted", 7_000],
    ]);
    expect(view({ connection: connected, attempt: lateAck })?.kind).toBe("hostLoading");
    const silentAfterAck = marks([
      ["request", 0],
      ["accepted", 300],
    ]);
    expect(recordThreadSyncMark(silentAfterAck, "silent", 5_000)).toBe(silentAfterAck);
    expect(recordThreadSyncMark(undefined, "accepted", 1)).toBeUndefined();
  });

  it("loads messages once this attempt's first items arrived", () => {
    const attempt = record([
      ["request", 0],
      ["silent", 5_000],
      ["apply", 9_000],
    ]);
    expect(view({ connection: connected, attempt })).toEqual({
      kind: "loading",
      steps: ["done", "done", "active"],
      since: 9_000,
    });
  });

  it("counts down from the retry wait to the supervisor's retry time", () => {
    const attempt = record([
      ["route", 0],
      ["retry", 10_000],
    ]);
    expect(
      view({ connection: { phase: "backoff", stage: null, retryAt: 14_000 }, attempt }),
    ).toEqual({ kind: "retry", retryAt: 14_000, waitFrom: 10_000 });
  });

  it("puts a failure on the step it belongs to, from what the client observed", () => {
    const failed = (failure: ThreadSyncFailure) =>
      view({
        connection: connected,
        hasError: true,
        attempt: recordThreadSyncMark(marks([["request", 0]]), "failed", 10, failure)?.current,
      });
    expect(failed("host")).toEqual({
      kind: "failed",
      failure: "host",
      steps: ["done", "failed", "pending"],
      retryable: true,
    });
    expect(failed("auth")).toMatchObject({ steps: ["done", "failed", "pending"] });
    expect(failed("apply")).toMatchObject({ steps: ["done", "done", "failed"] });
    expect(failed("unknown")).toMatchObject({ steps: ["done", "pending", "pending"] });
  });

  it("shows the connection failing, not the host, while the environment is away", () => {
    for (const phase of ["offline", "backoff", "blocked"] as const) {
      expect(
        view({
          connection: { phase, stage: null, retryAt: null },
          hasError: true,
          attempt: record([["request", 0]]),
        }),
      ).toEqual({
        kind: "failed",
        failure: "unknown",
        steps: ["failed", "pending", "pending"],
        retryable: false,
      });
    }
  });

  it("shows nothing once live, deleted, offline, blocked or unwanted", () => {
    const attempt = record([["request", 0]]);
    expect(view({ connection: connected, attempt, status: "live" })).toBeNull();
    expect(view({ connection: connected, attempt, status: "deleted" })).toBeNull();
    for (const phase of ["offline", "blocked", "available"] as const) {
      expect(view({ connection: { phase, stage: null, retryAt: null }, attempt })).toBeNull();
    }
  });
});

describe("threadSyncSeconds", () => {
  it("counts whole seconds up from the step's start and down to a retry", () => {
    expect(
      threadSyncSeconds(
        { kind: "waiting", steps: ["done", "active", "pending"], since: 1_000 },
        4_900,
      ),
    ).toBe(3);
    expect(
      threadSyncSeconds(
        { kind: "waiting", steps: ["done", "active", "pending"], since: null },
        4_900,
      ),
    ).toBeNull();
    const retry = { kind: "retry", retryAt: 14_000, waitFrom: 10_000 } as const;
    expect(threadSyncSeconds(retry, 11_000)).toBe(3);
    expect(threadSyncRetryFraction(retry, 11_000)).toBe(0.75);
    expect(threadSyncRetryFraction({ ...retry, waitFrom: null }, 11_000)).toBe(0);
  });
});

describe("recordThreadSyncMark", () => {
  it("starts a new attempt on a route check or a request after items arrived", () => {
    expect(
      marks([
        ["route", 0],
        ["socket", 1],
        ["route", 2],
      ]),
    ).toEqual({ current: [{ step: "route", at: 2 }] });
    expect(
      marks([
        ["request", 0],
        ["apply", 1],
        ["request", 9],
      ]),
    ).toEqual({ current: [{ step: "request", at: 9 }] });
  });

  it("keeps a failed attempt as the previous one when the next begins", () => {
    expect(
      marks([
        ["route", 0],
        ["socket", 300],
        ["retry", 2_000],
        ["route", 6_000],
      ]),
    ).toEqual({
      previous: [
        { step: "route", at: 0 },
        { step: "socket", at: 300 },
        { step: "retry", at: 2_000 },
      ],
      current: [{ step: "route", at: 6_000 }],
    });
    expect(
      marks([
        ["request", 0],
        ["failed", 4_000],
        ["request", 4_250],
      ]),
    ).toEqual({
      previous: [
        { step: "request", at: 0 },
        { step: "failed", at: 4_000 },
      ],
      current: [{ step: "request", at: 4_250 }],
    });
  });

  it("drops the previous attempt once an attempt ends without failing", () => {
    expect(
      marks([
        ["request", 0],
        ["failed", 1],
        ["request", 2],
        ["apply", 3],
        ["request", 9],
      ]),
    ).toEqual({ current: [{ step: "request", at: 9 }] });
  });

  it("keeps a failure's class on its mark and ignores a silence with no request waiting", () => {
    expect(recordThreadSyncMark(marks([["request", 0]]), "failed", 3, "auth")?.current).toEqual([
      { step: "request", at: 0 },
      { step: "failed", at: 3, failure: "auth" },
    ]);
    const live = marks([
      ["request", 0],
      ["apply", 1],
    ]);
    expect(recordThreadSyncMark(live, "silent", 9)).toBe(live);
  });

  it("keeps the record it was given when the step repeats or items come without a request", () => {
    const sync = marks([["request", 0]]);
    expect(recordThreadSyncMark(sync, "request", 5)).toBe(sync);
    const live = marks([
      ["request", 0],
      ["apply", 1],
    ]);
    expect(recordThreadSyncMark(live, "apply", 50)).toBe(live);
    expect(recordThreadSyncMark(undefined, "apply", 50)).toBeUndefined();
  });
});

describe("threadSyncTimeline", () => {
  it("gives each measured step its duration and merges request and apply into messages", () => {
    const sync = marks([
      ["route", 0],
      ["socket", 300],
      ["config", 700],
      ["request", 900],
      ["apply", 14_000],
    ]);
    expect(threadSyncTimeline(sync, 15_000, "loading")).toEqual({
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
    const sync = marks([
      ["request", 0],
      ["silent", 5_000],
    ]);
    expect(threadSyncTimeline(sync, 6_000, "slow").rows).toEqual([
      { step: "messages", durationMs: 6_000, state: "slow" },
    ]);
    expect(threadSyncTimeline(sync, 6_000, "failed").rows).toEqual([
      { step: "messages", durationMs: 6_000, state: "failed" },
    ]);
    expect(threadSyncTimeline(undefined, 6_000, "failed")).toEqual({ totalMs: 0, rows: [] });
  });

  it("shows the failed attempt before the current one, ending at the step that failed", () => {
    const sync = marks([
      ["route", 0],
      ["socket", 300],
      ["retry", 2_000],
      ["route", 6_000],
    ]);
    expect(threadSyncTimeline(sync, 7_000, "connecting")).toEqual({
      totalMs: 1_000,
      rows: [{ step: "route", durationMs: 1_000, state: "active" }],
      previous: {
        totalMs: 6_000,
        rows: [
          { step: "route", durationMs: 300, state: "done" },
          { step: "socket", durationMs: 1_700, state: "failed" },
          { step: "retry", durationMs: 4_000, state: "done" },
        ],
      },
    });
    const failed = marks([
      ["request", 0],
      ["failed", 4_000],
      ["request", 4_250],
    ]);
    expect(threadSyncTimeline(failed, 5_000, "waiting").previous).toEqual({
      totalMs: 4_250,
      rows: [{ step: "messages", durationMs: 4_000, state: "failed" }],
    });
  });

  it("ends the current attempt at its failure while the thread holds the error", () => {
    const sync = marks([
      ["request", 0],
      ["failed", 3_000],
    ]);
    expect(threadSyncTimeline(sync, 9_000, "failed").rows).toEqual([
      { step: "messages", durationMs: 3_000, state: "failed" },
    ]);
  });
});
