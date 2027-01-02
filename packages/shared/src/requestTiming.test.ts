import { describe, expect, it } from "vite-plus/test";

import {
  startupMs,
  summarizeModelTimings,
  summarizePooledTimings,
  summarizeStat,
  tokensPerSecond,
  type TurnTimingSample,
} from "./requestTiming.ts";

const sample = (overrides: Partial<TurnTimingSample> = {}): TurnTimingSample => ({
  driver: "codex",
  model: "gpt-x",
  startedAt: "2026-01-01T00:00:00.000Z",
  firstOutputAt: "2026-01-01T00:00:02.000Z",
  lastOutputAt: "2026-01-01T00:00:12.000Z",
  outputTokens: 500,
  ...overrides,
});

describe("request timing", () => {
  it("measures startup from the turn start to the first output", () => {
    expect(startupMs(sample())).toBe(2000);
  });

  it("reads startup as unknown when the clock runs backwards", () => {
    expect(startupMs(sample({ firstOutputAt: "2025-12-31T23:59:59.000Z" }))).toBeNull();
  });

  it("derives tokens per second from output tokens over first to last output", () => {
    expect(tokensPerSecond(sample())).toBe(50);
  });

  it("reports unknown, not zero, when the provider gave no token count", () => {
    expect(tokensPerSecond(sample({ outputTokens: undefined }))).toBeNull();
  });

  it("reports unknown when all output came in one piece", () => {
    expect(tokensPerSecond(sample({ lastOutputAt: sample().firstOutputAt }))).toBeNull();
  });

  it("keeps a real zero token count as zero", () => {
    expect(tokensPerSecond(sample({ outputTokens: 0 }))).toBe(0);
  });

  it("takes median and p90 of a fixed sample", () => {
    const stat = summarizeStat([10, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(stat).toEqual({ median: 5.5, p90: 9.1, samples: 10 });
    expect(summarizeStat([])).toBeNull();
  });

  it("leaves unknown-token turns out of the rate and counts them as turns", () => {
    const [model] = summarizeModelTimings([
      sample(),
      sample({ outputTokens: undefined }),
      sample({ outputTokens: 1000 }),
    ]);
    expect(model?.turns).toBe(3);
    expect(model?.startupMs?.samples).toBe(3);
    expect(model?.tokensPerSecond).toEqual({ median: 75, p90: 95, samples: 2 });
  });

  it("gives a model with no token counts no rate at all", () => {
    const [model] = summarizeModelTimings([sample({ outputTokens: undefined })]);
    expect(model?.tokensPerSecond).toBeNull();
  });

  it("uses only each model's newest samples and keeps models apart", () => {
    const newest = sample({ model: "a", outputTokens: 100 });
    const old = sample({ model: "a", outputTokens: 10_000 });
    const models = summarizeModelTimings([newest, old, sample({ model: "b" })], 1);
    expect(models.map((m) => [m.model, m.turns])).toEqual([
      ["a", 1],
      ["b", 1],
    ]);
    expect(models[0]?.tokensPerSecond?.median).toBe(10);
  });

  it("pools windowed samples across models for the cross-model figure", () => {
    const pooled = summarizePooledTimings(
      [
        sample({ model: "a", outputTokens: 100 }),
        sample({ model: "a", outputTokens: 10_000 }),
        sample({ model: "b", outputTokens: 500 }),
      ],
      1,
    );
    expect(pooled.turns).toBe(2);
    expect(pooled.tokensPerSecond).toEqual({ median: 30, p90: 46, samples: 2 });
    expect(pooled.startupMs?.samples).toBe(2);
  });

  it("pools to no rate when no turn in any window reports tokens", () => {
    const pooled = summarizePooledTimings([sample({ outputTokens: undefined })]);
    expect(pooled.turns).toBe(1);
    expect(pooled.tokensPerSecond).toBeNull();
  });
});
