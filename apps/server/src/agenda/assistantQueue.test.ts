import { assert, describe, it } from "@effect/vitest";

import {
  afterInvalidAnswer,
  afterRowFailure,
  estimateCall,
  isExtractorDown,
} from "./assistantQueue.ts";

describe("Agenda assistant queue", () => {
  it("retries a pass that never answered at 1 min, 10 min and 1 h, then fails it", () => {
    const now = "2026-12-17T12:00:00.000Z";
    assert.deepStrictEqual(afterRowFailure(0, now), {
      state: "waiting",
      attempts: 1,
      nextAt: "2026-12-17T12:01:00.000Z",
    });
    assert.deepStrictEqual(afterRowFailure(1, now), {
      state: "waiting",
      attempts: 2,
      nextAt: "2026-12-17T12:10:00.000Z",
    });
    assert.deepStrictEqual(afterRowFailure(2, now), {
      state: "waiting",
      attempts: 3,
      nextAt: "2026-12-17T13:00:00.000Z",
    });
    assert.deepStrictEqual(afterRowFailure(3, now), { state: "failed", attempts: 4 });
  });

  it("budgets invalid answers by their own count, apart from row failures", () => {
    const now = "2026-12-17T12:00:00.000Z";
    assert.deepStrictEqual(afterInvalidAnswer(0, 0, now), {
      state: "waiting",
      attempts: 1,
      nextAt: "2026-12-17T12:01:00.000Z",
    });
    // A timeout spent a row attempt first; the first invalid still gets its retry.
    assert.deepStrictEqual(afterInvalidAnswer(1, 0, now), {
      state: "waiting",
      attempts: 2,
      nextAt: "2026-12-17T12:01:00.000Z",
    });
    assert.deepStrictEqual(afterInvalidAnswer(2, 1, now), {
      state: "waiting",
      attempts: 3,
      nextAt: "2026-12-17T12:10:00.000Z",
    });
    assert.deepStrictEqual(afterInvalidAnswer(3, 2, now), {
      state: "waiting",
      attempts: 4,
      nextAt: "2026-12-17T13:00:00.000Z",
    });
    assert.deepStrictEqual(afterInvalidAnswer(4, 3, now), { state: "failed", attempts: 5 });
  });

  it.each([
    ["The selected model is not available. Choose another model.", true],
    [
      "No text generation provider is available. Enable a provider that can generate text in Settings.",
      true,
    ],
    ["Claude is not authenticated. Run claude login.", true],
    ["stream reset by peer", false],
    ["Claude returned invalid structured output.", false],
  ])("tells a model this host cannot use from a failed call: %s", (message, down) => {
    assert.strictEqual(isExtractorDown(message), down);
  });

  it("counts the pack as cached once it ran within the cache window", () => {
    const cold = estimateCall({ system: 40_000, prompt: 20_000, answer: 400, systemCached: false });
    const warm = estimateCall({ system: 40_000, prompt: 20_000, answer: 400, systemCached: true });
    assert.strictEqual(cold.inputTokens, 15_000);
    assert.strictEqual(warm.cachedTokens, 10_000);
    assert.isBelow(warm.costUsd, cold.costUsd);
  });
});
