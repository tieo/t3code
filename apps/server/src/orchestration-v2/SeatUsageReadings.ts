import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import {
  chainSeatCandidates,
  quotaEpochSupersedesLimit,
  SEAT_READINGS_FRESH_MS,
  seatModelsMayShareQuota,
  seatWindowMeters,
  type ThreadUsageLimit,
} from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { HubPoolReadings } from "../usage/UsageLimitSources.ts";

// provider-specific: this exact advertised OpenRouter slug is equivalent to native Muse Ember.
const OPENROUTER_MUSE_EMBER = "openrouter/meta/muse-ember-1.1";
const NATIVE_MUSE_EMBER = "muse-ember-1.1";

export function usesMeteredMuseEmber(driver: ProviderDriverKind, selection: ModelSelection) {
  return driver === "opencode" && selection.model === OPENROUTER_MUSE_EMBER;
}

export const checkNativeMuseEmberSeat = Effect.fn("SeatUsageReadings.checkNativeMuseEmberSeat")(
  function* <E>(input: {
    readonly getProviders: Effect.Effect<ReadonlyArray<ServerProvider>>;
    readonly getSettings: Effect.Effect<ServerSettings, E>;
    readonly selection: ModelSelection;
    readonly projectId: ProjectId | null;
    readonly runtimeMode: RuntimeMode;
  }) {
    const settings = yield* Effect.option(input.getSettings);
    if (Option.isNone(settings)) return undefined;
    return nativeMuseEmberSeat({
      settings: settings.value,
      providers: yield* input.getProviders,
      now: DateTime.toEpochMillis(yield* DateTime.now),
      selectedInstanceId: input.selection.instanceId,
      projectId: input.projectId,
      runtimeMode: input.runtimeMode,
    });
  },
);

export function nativeMuseEmberSeat(input: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly now: number;
  readonly settings: ServerSettings;
  readonly selectedInstanceId: ProviderInstanceId;
  readonly projectId: ProjectId | null;
  readonly runtimeMode: RuntimeMode;
}) {
  const selected = input.settings.providerInstances[input.selectedInstanceId];
  if (selected?.driver !== "opencode") return undefined;
  const nativeSeats = input.providers.filter(
    (seat) =>
      seat.driver === "muse" &&
      seat.auth.status === "authenticated" &&
      seat.auth.endpoint === undefined &&
      seat.auth.endpointUnknown !== true &&
      seat.models.some(({ slug, isCustom }) => slug === NATIVE_MUSE_EMBER && !isCustom),
  );
  return chainSeatCandidates(
    { driver: ProviderDriverKind.make("muse"), model: NATIVE_MUSE_EMBER },
    nativeSeats,
    input.now,
    input.settings,
    selected.seatGroup,
    input.projectId,
    [],
    input.runtimeMode,
  ).find(({ room }) => room._tag === "room");
}

const REFRESH_TIMEOUT = "20 seconds";
const REFRESH_BACKOFF_MS = 5 * 60_000;

/**
 * Whether a usage-limit failure on `limitedModel` of `seat` also blocks `model`.
 * Separate quota buckets (such as Antigravity's Gemini vs 3p Claude/GPT pools, or
 * model/provider-scoped windows that do not overlap `model`) stay independent.
 */
export function seatLimitAppliesToModel(
  seat: Pick<ServerProvider, "driver" | "models" | "usageLimits">,
  limitedModel: string,
  model: string,
): boolean {
  if (limitedModel === model) return true;
  if (!seatModelsMayShareQuota(seat, limitedModel, model)) return false;
  const windows = seat.usageLimits?.windows ?? [];
  const metering = windows.filter((window) => seatWindowMeters(seat, window, limitedModel));
  if (metering.length === 0) return true;
  return metering.some((window) => seatWindowMeters(seat, window, model));
}

/** The seat's readings show a window metering `model` spent and not yet reset. */
function seatSpentFor(provider: ServerProvider, model: string, nowMs: number): boolean {
  const limits = provider.usageLimits;
  if (limits === undefined || limits.unavailable !== undefined) return false;
  if (limits.zeroSpendCap === true) return true;
  return limits.windows.some(
    (window) =>
      seatWindowMeters(provider, window, model) &&
      window.usedPercent >= 100 &&
      (window.resetsAt === undefined || !(Date.parse(window.resetsAt) <= nowMs)),
  );
}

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
    if (!seatWindowMeters(provider, window, model) || window.usedPercent < 100) continue;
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
  readonly recoveryProviders: (nowMs: number) => Effect.Effect<ReadonlyArray<ServerProvider>>;
  readonly spent: (instanceId: ProviderInstanceId, model: string) => Effect.Effect<boolean>;
  readonly sharesQuota: (
    instanceId: ProviderInstanceId,
    limitedModel: string,
    model: string,
  ) => Effect.Effect<boolean>;
  readonly supersedes: (
    limit: ThreadUsageLimit & { readonly instanceId: ProviderInstanceId },
  ) => Effect.Effect<boolean>;
  /**
   * When fresh readings prove the seat's model spent, until when. Old readings are read again
   * first; anything that cannot prove it is undefined.
   */
  readonly spentUntil: (
    instanceId: ProviderInstanceId,
    model: string,
    recordedLimit?: ThreadUsageLimit,
  ) => Effect.Effect<{ readonly resetAt: string; readonly seatName: string } | undefined>;
}>("t3/orchestration-v2/SeatUsageReadings", {
  defaultValue: () => ({
    recoveryProviders: () => Effect.succeed([]),
    spent: () => Effect.succeed(false),
    sharesQuota: () => Effect.succeed(true),
    supersedes: () => Effect.succeed(false),
    spentUntil: () => Effect.undefined,
  }),
}) {}

export const layer = Layer.effect(
  SeatUsageReadings,
  Effect.gen(function* () {
    const registry = yield* ProviderRegistry.ProviderRegistry;
    const hubPools = yield* HubPoolReadings;
    const provider = Effect.fn("SeatUsageReadings.provider")(function* (
      instanceId: ProviderInstanceId,
    ) {
      return (yield* registry.getProviders).find((entry) => entry.instanceId === instanceId);
    });
    const read = Effect.fn("SeatUsageReadings.read")(function* (
      instanceId: ProviderInstanceId,
      model: string,
      recordedLimit?: ThreadUsageLimit,
    ) {
      const seat = yield* provider(instanceId);
      if (seat === undefined) return { reading: undefined, needsRefresh: false };
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      const reading = seatLimitReading(seat, model, now);
      const checkedAt = Date.parse(seat.usageLimits?.checkedAt ?? "");
      const staleRoom =
        recordedLimit?.model === model &&
        Date.parse(recordedLimit.resetAt) > now &&
        now - checkedAt > SEAT_READINGS_FRESH_MS &&
        quotaEpochSupersedesLimit(seat, recordedLimit, checkedAt);
      return { reading, needsRefresh: reading?._tag === "stale" || staleRoom };
    });
    // A usage read costs a request; a session open on a spent seat costs minutes. Starts that
    // find the same old readings share one read, and a read that brought nothing newer is not
    // tried again for a while, so each start does not wait out the timeout.
    const refreshesInFlight = new Map<ProviderInstanceId, Deferred.Deferred<void>>();
    const refreshBackoffUntil = new Map<ProviderInstanceId, number>();
    const refreshOnce = Effect.fn("SeatUsageReadings.refreshOnce")(function* (
      instanceId: ProviderInstanceId,
    ) {
      if (
        (refreshBackoffUntil.get(instanceId) ?? 0) > DateTime.toEpochMillis(yield* DateTime.now)
      ) {
        return;
      }
      const running = refreshesInFlight.get(instanceId);
      if (running !== undefined) return yield* Deferred.await(running);
      const done = yield* Deferred.make<void>();
      refreshesInFlight.set(instanceId, done);
      yield* registry
        .refreshUsageLimits(instanceId)
        .pipe(
          Effect.timeout(REFRESH_TIMEOUT),
          Effect.ignore,
          Effect.ensuring(
            Effect.sync(() => refreshesInFlight.delete(instanceId)).pipe(
              Effect.andThen(Deferred.succeed(done, undefined)),
            ),
          ),
        );
    });
    return {
      recoveryProviders: Effect.fn("SeatUsageReadings.recoveryProviders")(function* (nowMs) {
        return yield* hubPools.apply(yield* registry.getProviders, nowMs);
      }),
      spent: Effect.fn("SeatUsageReadings.spent")(function* (instanceId, model) {
        const seat = yield* provider(instanceId);
        return (
          seat !== undefined &&
          seatSpentFor(seat, model, DateTime.toEpochMillis(yield* DateTime.now))
        );
      }),
      sharesQuota: Effect.fn("SeatUsageReadings.sharesQuota")(
        function* (instanceId, limitedModel, model) {
          if (limitedModel === model) return true;
          const seat = yield* provider(instanceId);
          return seat === undefined || seatLimitAppliesToModel(seat, limitedModel, model);
        },
      ),
      supersedes: Effect.fn("SeatUsageReadings.supersedes")(function* (limit) {
        const seat = yield* provider(limit.instanceId);
        if (seat === undefined) return false;
        const now = DateTime.toEpochMillis(yield* DateTime.now);
        const [withPools] = yield* hubPools.apply([seat], now);
        return withPools !== undefined && quotaEpochSupersedesLimit(withPools, limit, now);
      }),
      spentUntil: Effect.fn("SeatUsageReadings.spentUntil")(
        function* (instanceId, model, recordedLimit) {
          let result = yield* read(instanceId, model, recordedLimit);
          if (result.needsRefresh) {
            yield* refreshOnce(instanceId);
            result = yield* read(instanceId, model, recordedLimit);
            if (result.needsRefresh) {
              refreshBackoffUntil.set(
                instanceId,
                DateTime.toEpochMillis(yield* DateTime.now) + REFRESH_BACKOFF_MS,
              );
            }
          }
          const { reading } = result;
          return reading?._tag === "spent"
            ? { resetAt: reading.resetAt, seatName: reading.seatName }
            : undefined;
        },
      ),
    };
  }),
);
