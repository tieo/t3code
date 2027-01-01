import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { makeTurnOutputTracker, reportedOutputTokens, timingOfEndedTurn } from "./turnTiming.ts";
import type {
  OrchestrationV2ProviderTurn,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";

const turnId = "turn-1" as never;

const item = (overrides: Record<string, unknown>) =>
  ({
    type: "assistant_message",
    providerTurnId: turnId,
    text: "hi",
    streaming: true,
    ...overrides,
  }) as unknown as OrchestrationV2TurnItem;

const turn = (overrides: Record<string, unknown> = {}) =>
  ({
    id: turnId,
    status: "completed",
    startedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
    completedAt: DateTime.makeUnsafe("2026-01-01T00:00:12.000Z"),
    ...overrides,
  }) as unknown as OrchestrationV2ProviderTurn;

const complete = { usageStatus: "complete", inputTokens: 10, outputTokens: 500 };

describe("turn output tracker", () => {
  it("takes the first and last model text, not tool rows or empty text", () => {
    const tracker = makeTurnOutputTracker();
    tracker.observe(item({ type: "command_execution" }), "t0");
    tracker.observe(item({ text: "" }), "t1");
    tracker.observe(item({}), "t2");
    tracker.observe(item({ type: "reasoning" }), "t3");
    expect(tracker.get(turnId)).toEqual({ first: "t2", last: "t3" });
  });

  it("ignores mid-turn async messages", () => {
    const tracker = makeTurnOutputTracker();
    tracker.observe(item({ delivery: "async" }), "t1");
    expect(tracker.get(turnId)).toBeUndefined();
  });
});

describe("timing of an ended turn", () => {
  const span = { first: "2026-01-01T00:00:02.000Z", last: "2026-01-01T00:00:12.000Z" };

  it("records model, output span and a complete token count", () => {
    expect(
      timingOfEndedTurn({ turn: turn({ turnTokenUsage: complete }), span, model: "m" }),
    ).toEqual({
      model: "m",
      firstOutputAt: span.first,
      lastOutputAt: span.last,
      outputTokens: 500,
    });
  });

  it("leaves tokens out when the provider reported none", () => {
    const timing = timingOfEndedTurn({ turn: turn(), span, model: "m" });
    expect(timing).toBeDefined();
    expect(timing).not.toHaveProperty("outputTokens");
  });

  it("does not take a partial or unavailable count for a total", () => {
    for (const usageStatus of ["partial", "unavailable"]) {
      expect(
        reportedOutputTokens(turn({ turnTokenUsage: { usageStatus, outputTokens: 7 } })),
      ).toBeUndefined();
    }
  });

  it("still records an interrupted turn, marked by its status", () => {
    expect(
      timingOfEndedTurn({ turn: turn({ status: "interrupted" }), span, model: "m" }),
    ).toBeDefined();
  });

  it("records nothing for a running turn, one without output, or without a start", () => {
    expect(
      timingOfEndedTurn({ turn: turn({ status: "running" }), span, model: "m" }),
    ).toBeUndefined();
    expect(timingOfEndedTurn({ turn: turn(), span: undefined, model: "m" })).toBeUndefined();
    expect(
      timingOfEndedTurn({ turn: turn({ startedAt: null }), span, model: "m" }),
    ).toBeUndefined();
    expect(timingOfEndedTurn({ turn: turn(), span, model: undefined })).toBeUndefined();
  });
});
