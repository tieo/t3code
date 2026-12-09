import type {
  ProviderInstanceId,
  ServerProvider,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";

/**
 * Whether `window` may meter `model`. Empty modelIds name no model the provider can tell
 * apart, such as an aggregate of per-model spend, so they may meter any of them.
 */
function windowMeters(window: ServerProviderUsageWindow, model: string): boolean {
  return (
    (window.modelIds === undefined ||
      window.modelIds.length === 0 ||
      window.modelIds.includes(model)) &&
    (window.providerIds === undefined || window.providerIds.includes(model.split("/")[0] ?? ""))
  );
}

/** The seat's readings show a window metering `model` spent and not yet reset. */
function seatSpentFor(provider: ServerProvider, model: string, nowMs: number): boolean {
  const limits = provider.usageLimits;
  if (limits === undefined || limits.unavailable !== undefined) return false;
  if (limits.zeroSpendCap === true) return true;
  return limits.windows.some(
    (window) =>
      windowMeters(window, model) &&
      window.usedPercent >= 100 &&
      (window.resetsAt === undefined || !(Date.parse(window.resetsAt) <= nowMs)),
  );
}

/** Reads a seat's usage readings for the orchestrator; without readings nothing reads as spent. */
export class SeatUsageReadings extends Context.Reference<{
  readonly spent: (instanceId: ProviderInstanceId, model: string) => Effect.Effect<boolean>;
}>("t3/orchestration-v2/SeatUsageReadings", {
  defaultValue: () => ({ spent: () => Effect.succeed(false) }),
}) {}

export const layer = Layer.effect(
  SeatUsageReadings,
  Effect.gen(function* () {
    const registry = yield* ProviderRegistry.ProviderRegistry;
    return {
      spent: Effect.fn("SeatUsageReadings.spent")(function* (instanceId, model) {
        const provider = (yield* registry.getProviders).find(
          (entry) => entry.instanceId === instanceId,
        );
        if (provider === undefined) return false;
        return seatSpentFor(provider, model, DateTime.toEpochMillis(yield* DateTime.now));
      }),
    };
  }),
);
