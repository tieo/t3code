import type { RequestTimingStat } from "@t3tools/contracts/usage";

/** Completed turns per model that the aggregate draws from. */
export const REQUEST_TIMING_WINDOW = 50;

export interface TurnTimingSample {
  readonly driver: string;
  readonly model: string;
  readonly startedAt: string;
  readonly firstOutputAt: string;
  readonly lastOutputAt: string;
  readonly outputTokens: number | undefined;
}

/** Milliseconds from the turn reaching the provider to its first output; null when the clock disagrees. */
export function startupMs(sample: TurnTimingSample): number | null {
  const ms = Date.parse(sample.firstOutputAt) - Date.parse(sample.startedAt);
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

/**
 * Output tokens over the span from first to last output. Null when the provider reported no token
 * count or the output arrived in one piece, so no rate can be read from it.
 */
export function tokensPerSecond(sample: TurnTimingSample): number | null {
  if (sample.outputTokens === undefined) return null;
  const ms = Date.parse(sample.lastOutputAt) - Date.parse(sample.firstOutputAt);
  return Number.isFinite(ms) && ms > 0 ? (sample.outputTokens * 1000) / ms : null;
}

/** Linear-interpolated percentile of an ascending list. */
function percentile(sorted: readonly number[], fraction: number): number {
  const position = (sorted.length - 1) * fraction;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  const low = sorted[lower] ?? 0;
  const high = sorted[upper] ?? low;
  return low + (high - low) * (position - lower);
}

export function summarizeStat(values: readonly number[]): RequestTimingStat | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return { median: percentile(sorted, 0.5), p90: percentile(sorted, 0.9), samples: sorted.length };
}

function windowedByModel(
  samples: readonly TurnTimingSample[],
  window: number,
): TurnTimingSample[][] {
  const byModel = new Map<string, TurnTimingSample[]>();
  for (const sample of samples) {
    const key = `${sample.driver}\u0000${sample.model}`;
    const list = byModel.get(key);
    if (list === undefined) byModel.set(key, [sample]);
    else if (list.length < window) list.push(sample);
  }
  return [...byModel.values()];
}

/**
 * Per-model figures over each model's latest `window` samples. Callers pass completed turns only,
 * newest first; interrupted and failed turns never enter.
 */
export function summarizeModelTimings(
  samples: readonly TurnTimingSample[],
  window = REQUEST_TIMING_WINDOW,
): ReadonlyArray<{
  readonly driver: string;
  readonly model: string;
  readonly turns: number;
  readonly startupMs: RequestTimingStat | null;
  readonly tokensPerSecond: RequestTimingStat | null;
}> {
  return windowedByModel(samples, window).map((list) => ({
    driver: list[0]!.driver,
    model: list[0]!.model,
    turns: list.length,
    startupMs: summarizeStat(list.flatMap((sample) => startupMs(sample) ?? [])),
    tokensPerSecond: summarizeStat(list.flatMap((sample) => tokensPerSecond(sample) ?? [])),
  }));
}

/**
 * One pooled figure over every model's windowed samples. The cross-model counterpart of
 * `summarizeModelTimings`: each model still contributes at most `window` turns, so a busier
 * model cannot drown the others out.
 */
export function summarizePooledTimings(
  samples: readonly TurnTimingSample[],
  window = REQUEST_TIMING_WINDOW,
): {
  readonly turns: number;
  readonly startupMs: RequestTimingStat | null;
  readonly tokensPerSecond: RequestTimingStat | null;
} {
  const pooled = windowedByModel(samples, window).flat();
  return {
    turns: pooled.length,
    startupMs: summarizeStat(pooled.flatMap((sample) => startupMs(sample) ?? [])),
    tokensPerSecond: summarizeStat(pooled.flatMap((sample) => tokensPerSecond(sample) ?? [])),
  };
}
