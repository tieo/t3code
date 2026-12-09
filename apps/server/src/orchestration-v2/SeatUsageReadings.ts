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

const REFRESH_TIMEOUT = "20 seconds";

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

/** Readings older than this may predate a reset, a cap raise, a redeemed credit or a new sign-in. */
const SEAT_READINGS_FRESH_MS = 15 * 60_000;

type SeatLimitReading =
  | { readonly _tag: "spent"; readonly resetAt: string; readonly seatName: string }
  | { readonly _tag: "stale" }
  | undefined;

/**
 * Whether the readings prove `model` spent until a known reset. Readings that are old, failed
 * or carry no reset time cannot prove it; a $0 spend cap has none either.
 */
export function seatLimitReading(
  provider: ServerProvider,
  model: string,
  nowMs: number,
): SeatLimitReading {
  const limits = provider.usageLimits;
  if (limits === undefined || limits.unavailable !== undefined) return undefined;
  let resetAt: string | undefined;
  for (const window of limits.windows) {
    if (!windowMeters(window, model) || window.usedPercent < 100) continue;
    if (window.resetsAt === undefined) continue;
    const resetMs = Date.parse(window.resetsAt);
    if (!(resetMs > nowMs)) continue;
    if (resetAt === undefined || resetMs > Date.parse(resetAt)) resetAt = window.resetsAt;
  }
  if (resetAt === undefined) return undefined;
  const checkedMs = Date.parse(limits.checkedAt);
  if (!(nowMs - checkedMs <= SEAT_READINGS_FRESH_MS)) return { _tag: "stale" };
  return { _tag: "spent", resetAt, seatName: provider.displayName ?? provider.instanceId };
}

/** Reads a seat's usage readings for the orchestrator; without readings nothing reads as spent. */
export class SeatUsageReadings extends Context.Reference<{
  readonly spent: (instanceId: ProviderInstanceId, model: string) => Effect.Effect<boolean>;
  /**
   * When fresh readings prove the seat's model spent, until when. Old readings are read again
   * first; anything that cannot prove it is undefined.
   */
  readonly spentUntil: (
    instanceId: ProviderInstanceId,
    model: string,
  ) => Effect.Effect<{ readonly resetAt: string; readonly seatName: string } | undefined>;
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
    const provider = Effect.fn("SeatUsageReadings.provider")(function* (
      instanceId: ProviderInstanceId,
    ) {
      return (yield* registry.getProviders).find((entry) => entry.instanceId === instanceId);
    });
    const read = Effect.fn("SeatUsageReadings.read")(function* (
      instanceId: ProviderInstanceId,
      model: string,
    ) {
      const seat = yield* provider(instanceId);
      return seat === undefined
        ? undefined
        : seatLimitReading(seat, model, DateTime.toEpochMillis(yield* DateTime.now));
    });
    return {
      spent: Effect.fn("SeatUsageReadings.spent")(function* (instanceId, model) {
        const seat = yield* provider(instanceId);
        return (
          seat !== undefined &&
          seatSpentFor(seat, model, DateTime.toEpochMillis(yield* DateTime.now))
        );
      }),
      spentUntil: Effect.fn("SeatUsageReadings.spentUntil")(function* (instanceId, model) {
        let reading = yield* read(instanceId, model);
        if (reading?._tag === "stale") {
          // A usage read costs a request; a session open on a spent seat costs minutes.
          yield* registry
            .refreshUsageLimits(instanceId)
            .pipe(Effect.timeout(REFRESH_TIMEOUT), Effect.ignore);
          reading = yield* read(instanceId, model);
        }
        return reading?._tag === "spent"
          ? { resetAt: reading.resetAt, seatName: reading.seatName }
          : undefined;
      }),
    };
  }),
);
