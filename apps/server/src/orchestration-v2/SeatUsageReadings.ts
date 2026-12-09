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

/**
 * When the seat's readings show a window metering `model` spent and not yet reset: the latest
 * reset among them, null when one has none. Undefined while it has room or no readings.
 */
function seatSpentUntil(
  provider: ServerProvider,
  model: string,
  nowMs: number,
): { readonly resetAt: string | null } | undefined {
  const limits = provider.usageLimits;
  if (limits === undefined || limits.unavailable !== undefined) return undefined;
  if (limits.zeroSpendCap === true) return { resetAt: null };
  let spent: { resetAt: string | null } | undefined;
  for (const window of limits.windows) {
    if (!windowMeters(window, model) || window.usedPercent < 100) continue;
    if (window.resetsAt === undefined) return { resetAt: null };
    const resetMs = Date.parse(window.resetsAt);
    if (resetMs <= nowMs) continue;
    if (spent === undefined || (spent.resetAt !== null && resetMs > Date.parse(spent.resetAt))) {
      spent = { resetAt: window.resetsAt };
    }
  }
  return spent;
}

/** Reads a seat's usage readings for the orchestrator; without readings nothing reads as spent. */
export class SeatUsageReadings extends Context.Reference<{
  readonly spent: (instanceId: ProviderInstanceId, model: string) => Effect.Effect<boolean>;
  /** When the seat's model reads as spent, until when; undefined while it has room. */
  readonly spentUntil: (
    instanceId: ProviderInstanceId,
    model: string,
  ) => Effect.Effect<{ readonly resetAt: string | null } | undefined>;
}>("t3/orchestration-v2/SeatUsageReadings", {
  defaultValue: () => ({
    spent: () => Effect.succeed(false),
    spentUntil: () => Effect.undefined,
  }),
}) {}

export const layer = Layer.effect(
  SeatUsageReadings,
  Effect.gen(function* () {
    const registry = yield* ProviderRegistry.ProviderRegistry;
    const spentUntil = Effect.fn("SeatUsageReadings.spentUntil")(function* (
      instanceId: ProviderInstanceId,
      model: string,
    ) {
      const provider = (yield* registry.getProviders).find(
        (entry) => entry.instanceId === instanceId,
      );
      if (provider === undefined) return undefined;
      return seatSpentUntil(provider, model, DateTime.toEpochMillis(yield* DateTime.now));
    });
    return {
      spent: Effect.fn("SeatUsageReadings.spent")(function* (instanceId, model) {
        return (yield* spentUntil(instanceId, model)) !== undefined;
      }),
      spentUntil,
    };
  }),
);
