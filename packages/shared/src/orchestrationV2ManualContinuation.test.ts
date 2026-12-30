import { describe, expect, it } from "vite-plus/test";
import type { RunAttemptId, RunId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";

import * as DateTime from "effect/DateTime";

import {
  unsentManualContinuationSource,
  usageLimitRefusedContinuationSource,
} from "./orchestrationV2ManualContinuation.ts";

// The source only reads id/manualContinuationOfRunId on runs, runId+attemptOrdinal+reason+id
// on attempts, and runAttemptId on turns, so the fixtures carry just those fields.
const run = (id: string, manualContinuationOfRunId?: string) =>
  ({ id, manualContinuationOfRunId }) as unknown as OrchestrationV2Run;

const attempt = (id: string, runId: string, ordinal: number, reason = "initial") =>
  ({ id, runId, attemptOrdinal: ordinal, reason }) as unknown as OrchestrationV2RunAttempt;

const turn = (runAttemptId: string | null) =>
  ({ runAttemptId: runAttemptId as RunAttemptId | null }) as OrchestrationV2ProviderTurn;

const projection = (
  runs: OrchestrationV2Run[],
  attempts: OrchestrationV2RunAttempt[],
  providerTurns: OrchestrationV2ProviderTurn[],
) =>
  ({ runs, attempts, providerTurns }) as Pick<
    OrchestrationV2ThreadProjection,
    "runs" | "attempts" | "providerTurns"
  >;

describe("unsentManualContinuationSource", () => {
  it("returns the source run when it never had an accepted attempt", () => {
    const source = run("src");
    expect(
      unsentManualContinuationSource(run("r2", "src" as RunId), projection([source], [], [])),
    ).toBe(source);
  });

  it("returns undefined once the source attempt was accepted", () => {
    const a1 = attempt("a1", "src", 1);
    expect(
      unsentManualContinuationSource(
        run("r2", "src" as RunId),
        projection([run("src")], [a1], [turn("a1")]),
      ),
    ).toBeUndefined();
  });

  it("returns the source when a steering restart ran after the accepted attempt", () => {
    const source = run("src");
    const a1 = attempt("a1", "src", 1);
    const a2 = attempt("a2", "src", 2, "steering_restart");
    expect(
      unsentManualContinuationSource(
        run("r2", "src" as RunId),
        projection([source], [a1, a2], [turn("a1")]),
      ),
    ).toBe(source);
  });

  it("ignores a steering restart that predates the accepted attempt", () => {
    const a1 = attempt("a1", "src", 1, "steering_restart");
    const a2 = attempt("a2", "src", 2);
    expect(
      unsentManualContinuationSource(
        run("r2", "src" as RunId),
        projection([run("src")], [a1, a2], [turn("a2")]),
      ),
    ).toBeUndefined();
  });

  it("walks a chain of manual continuations until a source that never delivered", () => {
    const root = run("root");
    const mid = run("mid", "root" as RunId);
    expect(
      unsentManualContinuationSource(run("r3", "mid" as RunId), projection([root, mid], [], [])),
    ).toBe(root);
  });

  it("treats a turn with promptDropped as unsent", () => {
    const source = run("src");
    const a1 = attempt("a1", "src", 1);
    const dropped = { ...turn("a1"), promptDropped: true as const };
    expect(
      unsentManualContinuationSource(
        run("r2", "src" as RunId),
        projection([source], [a1], [dropped]),
      ),
    ).toBe(source);
  });
});

describe("usageLimitRefusedContinuationSource", () => {
  const failed = (id: string, manualContinuationOfRunId?: string) =>
    ({
      id,
      manualContinuationOfRunId,
      status: "failed",
      rootNodeId: `node-${id}`,
    }) as unknown as OrchestrationV2Run;
  const failure = (runId: string, failureClass: string) =>
    ({
      type: "error",
      status: "failed",
      runId,
      nodeId: `node-${runId}`,
      ordinal: 1,
      id: `error-${runId}`,
      updatedAt: DateTime.makeUnsafe("2026-12-09T12:00:00Z"),
      failure: { class: failureClass },
    }) as unknown as OrchestrationV2TurnItem;
  const limited = (
    runs: OrchestrationV2Run[],
    turnItems: OrchestrationV2TurnItem[],
    continuation = run("next", runs.at(-1)!.id),
  ) => usageLimitRefusedContinuationSource(continuation, { runs, turnItems });

  it("names the run whose message a usage limit refused", () => {
    const source = failed("src");
    expect(limited([source], [failure("src", "usage_limit")])?.run).toBe(source);
  });

  it("walks back to the first message through continuations the limit also refused", () => {
    const root = failed("root");
    expect(
      limited(
        [root, failed("mid", "root")],
        [failure("root", "usage_limit"), failure("mid", "usage_limit")],
      )?.run,
    ).toBe(root);
  });

  it("tells a refused run that did work from one that did nothing yet", () => {
    const source = failed("src");
    const items = [failure("src", "usage_limit")];
    const worked = (types: ReadonlyArray<string>) =>
      usageLimitRefusedContinuationSource(run("next", "src"), {
        runs: [source],
        turnItems: [
          ...items,
          ...types.map((type) => ({ type, runId: "src" }) as unknown as OrchestrationV2TurnItem),
        ],
      })?.didWork;
    expect(worked([])).toBe(false);
    expect(worked(["user_message", "reasoning", "system_notice"])).toBe(false);
    expect(worked(["assistant_message"])).toBe(true);
    expect(worked(["command_execution"])).toBe(true);
  });

  it("names nothing for a run that failed for another reason, or one before it", () => {
    expect(limited([failed("src")], [failure("src", "provider_error")])).toBeUndefined();
    expect(
      limited(
        [failed("root"), failed("mid", "root")],
        [failure("root", "provider_error"), failure("mid", "usage_limit")],
      ),
    ).toBeUndefined();
  });
});
