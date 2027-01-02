import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  UsageLimitsReport,
  ProviderConsumeResetCreditInput,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
  UsageLimitSourceAccount,
  UsageLimitSourceSnapshot,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts/providerUsageLimits";
import {
  type ServerProviderSlashCommand,
  type ServerProvider,
  isProviderAvailable,
} from "@t3tools/contracts/server";
import {
  type ModelChainEntry,
  type ServerSettings,
  resolveProjectProviderInstanceEnabled,
} from "@t3tools/contracts/settings";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { chainEntryNamesModel, chainEntryServedBy } from "./modelChain.ts";
import { modelSelectionsEqual } from "./model.ts";

import * as DateTime from "effect/DateTime";

import { isMachineLocalUrlHost } from "./hostClassification.ts";

const MINUTE = 60_000;

// Seat-based Codex plans spend credits only after their plan windows. An empty
// credit balance is a hard limit only on plans without those windows.
export function planUsageWindows(
  driver: string | undefined,
  windows: ReadonlyArray<ServerProviderUsageWindow>,
) {
  return driver === "codex" && windows.some(({ id }) => id === "primary" || id === "secondary")
    ? windows.filter(({ id }) => id !== "individual")
    : windows;
}

const SCOPED_WINDOW_PREFIX = "seven_day_";
const scopeToken = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "_");

export function claudeScopedWindowId(displayName: string): string {
  return `${SCOPED_WINDOW_PREFIX}${scopeToken(displayName)}`;
}

/** A model-scoped weekly allowance blocks only its own model; an unknown model is not blocked. */
export function windowLimitsModel(
  window: Pick<ServerProviderUsageWindow, "id">,
  model: string | null,
): boolean {
  if (!window.id.startsWith(SCOPED_WINDOW_PREFIX)) return true;
  return model !== null && scopeToken(model).includes(window.id.slice(SCOPED_WINDOW_PREFIX.length));
}

export function exhaustedUsageWindow(
  provider: ServerProvider | undefined,
  now: number,
  model?: string | null,
) {
  const windows = planUsageWindows(provider?.driver, provider?.usageLimits?.windows ?? []);
  // Claude's monthly spend cap covers extra usage when the account has plan windows.
  const hasClaudePlanWindows =
    provider?.driver === "claudeAgent" &&
    windows.some((window) => window.id === "five_hour" || window.id === "seven_day");
  const exhausted = windows.filter(
    (window) =>
      !(hasClaudePlanWindows && window.id === "monthly_spend") &&
      window.overageAllowed !== true &&
      (window.usedPercent ?? 0) >= 100 &&
      (model == null || usageWindowMeters(window, model)) &&
      (!window.resetsAt ||
        !Number.isFinite(Date.parse(window.resetsAt)) ||
        Date.parse(window.resetsAt) > now),
  );
  if (model === undefined) return exhausted[0];
  // A null model asks when the first usable pool reopens for the account.
  // Within a pool, every exhausted window must reset before it is usable.
  if (model === null) {
    const limits = exhausted
      .filter((window) => !window.modelIds && !window.providerIds)
      .sort((a, b) => (Date.parse(b.resetsAt ?? "") || 0) - (Date.parse(a.resetsAt ?? "") || 0));
    switch (provider?.driver) {
      case "claudeAgent": {
        // Extra spend is a fallback when the subscription includes rolling allowances.
        const rolling = windows.some(({ id }) => id === "five_hour" || id === "seven_day");
        return limits.find(
          ({ id }) => !id.startsWith("seven_day_") && !(rolling && id === "monthly_spend"),
        );
      }
      case "cursor":
        if (
          !windows.some(({ id }) => id === "apiPercentUsed") ||
          !windows.some(({ id }) => id === "autoPercentUsed")
        )
          return limits.find(({ id }) => id === "totalPercentUsed");
        return limits.filter(({ id }) => id === "apiPercentUsed" || id === "autoPercentUsed")[1];
      case "antigravity": {
        const offered = new Set(
          provider.models.flatMap(({ slug }) => {
            const family = antigravityModelFamily(provider, slug);
            return family === undefined ? [] : [family === "gemini" ? "gemini" : "3p"];
          }),
        );
        for (const { id } of windows) {
          const pool = /^(gemini|3p)-/.exec(id)?.[1];
          if (pool) offered.add(pool);
        }
        const requiredPools = offered.size;
        const pools = new Set<string>();
        return limits.find(({ id }) => {
          const pool = /^(gemini|3p)-/.exec(id)?.[1];
          if (!pool) return true;
          pools.add(pool);
          return pools.size === requiredPools;
        });
      }
      default:
        return limits[0];
    }
  }
  switch (provider?.driver) {
    case "claudeAgent":
      return exhausted.find((window) => windowLimitsModel(window, model));
    case "cursor": {
      const api = exhausted.find((window) => window.id === "apiPercentUsed");
      const auto = exhausted.find((window) => window.id === "autoPercentUsed");
      const total =
        !windows.some(({ id }) => id === "apiPercentUsed") ||
        !windows.some(({ id }) => id === "autoPercentUsed")
          ? exhausted.find((window) => window.id === "totalPercentUsed")
          : undefined;
      return total ?? (/^(auto|default|grok|composer)/.test(model) ? auto && api : api);
    }
    case "antigravity":
      return exhausted.find((window) => antigravityBucketMeters(provider, window, model));
    case "codex": {
      // Seat-based plans spend credits only past their plan windows, so the credit cap blocks only plans without them.
      const hasPlanWindows = windows.some(
        (window) => window.id === "primary" || window.id === "secondary",
      );
      return exhausted.find((window) => window.id !== "individual" || !hasPlanWindows);
    }
    case "opencode":
      return exhausted.find(
        (window) => !window.id.startsWith("go_") || model.startsWith("opencode-go/"),
      );
    case "fx":
      return exhausted.find((window) => {
        // Exhausted Token Pass falls back to AI Gateway team credits on fx login and standard keys.
        if (window.id === "gateway_token_pass") return false;
        if (window.id.startsWith("gateway_")) return model.startsWith("gateway:");
        // Only the main Codex limit blocks Codex chat models; feature-specific limits (e.g. Code Review, Cloud Tasks) do not.
        if (window.id === "codex_codex_primary" || window.id === "codex_codex_secondary") {
          return model.startsWith("codex:");
        }
        if (window.id.startsWith("codex_")) return false;
        // Only the overall Grok allowance or Grok Build product window blocks Grok models.
        if (window.id === "grok_allowance" || window.id === "grok_grok_build") {
          return model.startsWith("grok:");
        }
        if (window.id.startsWith("grok_")) return false;
        return true;
      });
    default:
      return exhausted[0];
  }
}

/** Readings older than this may predate a reset, a cap raise, a redeemed credit or a new sign-in. */
export const SEAT_READINGS_FRESH_MS = 15 * MINUTE;

/**
 * Whether `window` may meter `model`. Empty modelIds name no model the provider can tell
 * apart, such as an aggregate of per-model spend, so they may meter any of them.
 */
export function isModelScopedUsageWindow(
  window: Pick<ServerProviderUsageWindow, "id" | "modelIds" | "providerIds">,
  driver?: string,
): boolean {
  return (
    !!window.modelIds?.length ||
    window.providerIds !== undefined ||
    window.id.startsWith(SCOPED_WINDOW_PREFIX) ||
    (driver === "antigravity" && /^(gemini|3p)-/.test(window.id))
  );
}

export function usageWindowMeters(
  window: Pick<ServerProviderUsageWindow, "id" | "modelIds" | "providerIds">,
  model: string,
  provider?: Pick<ServerProvider, "driver" | "models">,
): boolean {
  // A scoped window names its model as a display name ("Fable") where the
  // routed model is a slug ("claude-fable-5"): token containment is the match.
  const modelToken = scopeToken(model);
  return (
    windowLimitsModel(window, model) &&
    (provider?.driver !== "antigravity" || antigravityBucketMeters(provider, window, model)) &&
    (window.modelIds === undefined ||
      window.modelIds.length === 0 ||
      window.modelIds.some((id) => id === model || modelToken.includes(scopeToken(id)))) &&
    (window.providerIds === undefined || window.providerIds.includes(model.split("/")[0] ?? ""))
  );
}

/**
 * `agy usage` meters Gemini and Claude/GPT ("3p-") models in separate buckets, named by the
 * window id where no window lists its models. A saved default is an alias of the model the
 * instance advertises as its default.
 */
function antigravityBucketMeters(
  seat: Pick<ServerProvider, "models">,
  window: Pick<ServerProviderUsageWindow, "id">,
  model: string,
): boolean {
  const family = antigravityModelFamily(seat, model);
  const pool = window.id.match(/^(gemini|3p)-/)?.[1];
  return (
    pool === undefined || family === undefined || (pool === "gemini") === (family === "gemini")
  );
}

function antigravityModelFamily(seat: Pick<ServerProvider, "models">, model: string) {
  const slug = seat.models?.find((entry) => entry.aliases?.includes(model))?.slug ?? model;
  return slug.match(/^(gemini|claude|gpt)-/)?.[1];
}

/**
 * Whether two models of one seat may draw on the same quota. Antigravity keeps Gemini apart from
 * Claude and GPT whatever the readings say; every other seat's models may share a window.
 */
export function seatModelsMayShareQuota(
  seat: Pick<ServerProvider, "driver" | "models">,
  model: string,
  other: string,
): boolean {
  if (seat.driver !== "antigravity") return true;
  const family = antigravityModelFamily(seat, model);
  const otherFamily = antigravityModelFamily(seat, other);
  return (
    family === undefined ||
    otherFamily === undefined ||
    (family === "gemini") === (otherFamily === "gemini")
  );
}

/**
 * Whether a seat can take no turn whatever its readings say: the service refused it (an account
 * disabled, an unpaid plan) or its last check failed. Room on such a seat is never room.
 */
export function seatCannotRun(seat: Pick<ServerProvider, "status" | "availability">): boolean {
  return seat.status === "error" || seat.availability === "unavailable";
}

/** Whether `seat` runs a thread in `runtimeMode` as it is: one that lists other modes clamps it to approval-required. */
export function seatRunsRuntimeMode(
  seat: Pick<ServerProvider, "supportedRuntimeModes">,
  runtimeMode: RuntimeMode | undefined,
): boolean {
  const supported = seat.supportedRuntimeModes;
  return (
    runtimeMode === undefined ||
    supported === undefined ||
    supported.length === 0 ||
    supported.includes(runtimeMode)
  );
}

/** Whether `window` of `seat` may meter `model`, Antigravity's separate buckets included. */
export function seatWindowMeters(
  seat: Pick<ServerProvider, "driver" | "models">,
  window: ServerProviderUsageWindow,
  model: string,
): boolean {
  return (
    usageWindowMeters(window, model) &&
    (seat.driver !== "antigravity" || antigravityBucketMeters(seat, window, model))
  );
}

/** Whether a provider's failure text reports a usage or rate limit rather than another error. */
export function isUsageLimitFailureText(text: string): boolean {
  return /\b(usage|session|weekly|rate) limit\b|\blimit reached\b|\bquota exceeded\b/i.test(text);
}

export type SeatModelRoom =
  | { readonly _tag: "room"; readonly percentLeft: number }
  | { readonly _tag: "unknown" }
  | { readonly _tag: "full" };

const UNKNOWN_ROOM: SeatModelRoom = { _tag: "unknown" };

/**
 * What a seat's readings say about `model`: room, full, or unknown when they are missing, failed,
 * older than {@link SEAT_READINGS_FRESH_MS}, taken before a window's reset that has passed, or
 * from before the client lost its connection.
 */
export function seatModelRoom(seat: ServerProvider, model: string, nowMs: number): SeatModelRoom {
  if (seat.unknownSince !== undefined || !isProviderAvailable(seat)) return UNKNOWN_ROOM;
  const limits = seat.usageLimits;
  if (limits === undefined || limits.unavailable !== undefined || limits.needsUsageAccess === true)
    return UNKNOWN_ROOM;
  if (!(nowMs - Date.parse(limits.checkedAt) <= SEAT_READINGS_FRESH_MS)) return UNKNOWN_ROOM;
  if (limits.zeroSpendCap === true || exhaustedUsageWindow(seat, nowMs, model) !== undefined)
    return { _tag: "full" };
  const metering = limits.windows.filter((window) => seatWindowMeters(seat, window, model));
  if (
    metering.length === 0 ||
    metering.some(
      (window) => window.resetsAt !== undefined && !(Date.parse(window.resetsAt) > nowMs),
    )
  )
    return UNKNOWN_ROOM;
  return {
    _tag: "room",
    percentLeft: Math.max(0, 100 - Math.max(...metering.map((window) => window.usedPercent))),
  };
}

/** What a seat can give `model` as one reading for callers: room, unknown, or full until a reset. */
export type ModelUsageState =
  | { readonly state: "room" }
  | { readonly state: "unknown" }
  | { readonly state: "full"; readonly resetsAt?: string };

/** {@link seatModelRoom} with the reset of the window that holds a full model, when known. */
export function modelUsageState(
  seat: ServerProvider,
  model: string,
  nowMs: number,
): ModelUsageState {
  const room = seatModelRoom(seat, model, nowMs);
  if (room._tag !== "full") return { state: room._tag };
  const resetsAt = exhaustedUsageWindow(seat, nowMs, model)?.resetsAt;
  return resetsAt === undefined ? { state: "full" } : { state: "full", resetsAt };
}

/**
 * The best candidate by one rule for new threads and limited threads alike: the first entry with a
 * seat whose readings show room, on its seat with the most room; failing that the first entry with
 * a seat whose readings cannot tell; never a seat whose readings show it full.
 */
export function pickBySeatRoom<
  Entry,
  Candidate extends { readonly room: SeatModelRoom; readonly instanceId: string },
>(
  entries: ReadonlyArray<Entry>,
  candidatesOf: (entry: Entry) => ReadonlyArray<Candidate>,
): { readonly entry: Entry; readonly candidate: Candidate } | null {
  const candidates = entries.map((entry) => ({ entry, candidates: candidatesOf(entry) }));
  for (const tag of ["room", "unknown"] as const) {
    for (const { entry, candidates: options } of candidates) {
      const pick = options
        .filter((candidate) => candidate.room._tag === tag)
        .sort(
          (a, b) =>
            (b.room._tag === "room" ? b.room.percentLeft : 0) -
              (a.room._tag === "room" ? a.room.percentLeft : 0) ||
            a.instanceId.localeCompare(b.instanceId),
        )[0];
      if (pick !== undefined) return { entry, candidate: pick };
    }
  }
  return null;
}

/**
 * Seats of `group` that may run `entry`, with their room. A seat that has not listed its models
 * yet takes the entry's model as named.
 */
export function chainSeatCandidates(
  entry: ModelChainEntry,
  providers: readonly ServerProvider[],
  now: number,
  settings: ServerSettings,
  group: string | undefined,
  projectId: ProjectId | null | undefined,
  limited: ReadonlyArray<ThreadUsageLimit> = [],
  runtimeMode?: RuntimeMode,
) {
  const groupOf = (instanceId: ProviderInstanceId) =>
    settings.providerInstances[instanceId]?.seatGroup;
  return providers.flatMap((seat) => {
    if (
      !seat.enabled ||
      !seat.installed ||
      seat.auth.status === "unauthenticated" ||
      seatCannotRun(seat) ||
      groupOf(seat.instanceId) !== group ||
      !resolveProjectProviderInstanceEnabled(settings, projectId ?? null, seat.instanceId) ||
      // A seat that lacks the thread's mode would clamp it to approval-required and stall it.
      !seatRunsRuntimeMode(seat, runtimeMode) ||
      !chainEntryServedBy(entry, seat, group)
    )
      return [];
    const model =
      seat.models.length === 0
        ? entry.model
        : seat.models.find(
            (candidate) =>
              candidate.slug === entry.model || candidate.aliases?.includes(entry.model),
          )?.slug;
    if (model === undefined) return [];
    return [
      {
        instanceId: seat.instanceId,
        model,
        room: limitedByThread(limited, seat, model, now)
          ? FULL_ROOM
          : seatModelRoom(seat, model, now),
      },
    ];
  });
}

/** A seat, or one model of it, a usage-limit failure of the thread reported limited until `resetAt`. */
export interface ThreadUsageLimit {
  readonly instanceId: string;
  readonly resetAt: string;
  readonly model?: string;
  readonly failedAt?: string;
}

/** A fresh, later quota period with room can supersede an earlier thread failure. */
export function quotaEpochSupersedesLimit(
  seat: ServerProvider,
  limit: ThreadUsageLimit,
  now: number,
): boolean {
  const { model, failedAt } = limit;
  const usage = seat.usageLimits;
  if (
    seat.instanceId !== limit.instanceId ||
    model === undefined ||
    failedAt === undefined ||
    usage === undefined ||
    seatCannotRun(seat) ||
    seatModelRoom(seat, model, now)._tag !== "room"
  )
    return false;

  const failed = Date.parse(failedAt);
  const checked = Date.parse(usage.checkedAt);
  // Fresh room readings after the failure supersede its resetAt, which may come
  // from another seat or a rolled window.
  return checked <= now && checked > failed;
}

const FULL_ROOM: SeatModelRoom = { _tag: "full" };

/** Whether the thread's own limit records hold `model` on `instanceId` full until a reset ahead. */
function limitedByThread(
  limited: ReadonlyArray<ThreadUsageLimit>,
  seat: ServerProvider,
  model: string,
  now: number,
): boolean {
  return limited.some(
    (entry) =>
      entry.instanceId === seat.instanceId &&
      (entry.model === undefined || entry.model === model) &&
      Date.parse(entry.resetAt) > now &&
      !quotaEpochSupersedesLimit(seat, entry, now),
  );
}

/**
 * Where an imported session's first run goes: the chain's first entry with a seat of the
 * session's group that shows room, else one whose readings cannot tell, never a full one. Without
 * such an entry it starts on its own seat, where it was recorded.
 */
export function importedSessionStartSelection(input: {
  readonly runtimeMode?: RuntimeMode;
  readonly groupSource?: ProviderInstanceId;
  readonly own: ModelSelection;
  readonly modelChain: ReadonlyArray<ModelChainEntry>;
  readonly providers: readonly ServerProvider[];
  readonly now: number;
  readonly settings: ServerSettings;
  readonly projectId: ProjectId | null;
}): ModelSelection {
  const group =
    input.settings.providerInstances[input.groupSource ?? input.own.instanceId]?.seatGroup;
  const pick = pickBySeatRoom(input.modelChain, (entry) =>
    chainSeatCandidates(
      entry,
      input.providers,
      input.now,
      input.settings,
      group,
      input.projectId,
      [],
      input.runtimeMode,
    ),
  );
  return pick === null
    ? input.own
    : {
        instanceId: pick.candidate.instanceId,
        model: pick.candidate.model,
        ...(pick.entry.options === undefined ? {} : { options: pick.entry.options }),
      };
}

/**
 * A new thread's model: an explicit pick stands; the chain's unpinned first entry takes its
 * group's seat by {@link pickBySeatRoom}, then the chain's other entries of that group from the
 * top; a pinned default moves only when full. Without settings no group is known, so the default
 * stands.
 */
export function resolveNewThreadModelSelection(input: {
  readonly defaultSelection: ModelSelection | null;
  readonly explicitSelection?: ModelSelection | null;
  readonly modelChain: ReadonlyArray<ModelChainEntry>;
  readonly providers: readonly ServerProvider[];
  readonly now: number;
  readonly settings?: ServerSettings;
  readonly projectId?: ProjectId | null;
  /** The thread's own usage-limit records; a seat's model they name counts as full. */
  readonly limited?: ReadonlyArray<ThreadUsageLimit>;
  /** The thread's runtime mode; a seat that does not run it never takes the thread. */
  readonly runtimeMode?: RuntimeMode;
}) {
  const selection = input.explicitSelection ?? input.defaultSelection;
  const unchanged = { selection, fallback: null, moved: false };
  if (input.explicitSelection || !selection) return unchanged;
  const provider = input.providers.find((entry) => entry.instanceId === selection.instanceId);
  const settings = input.settings;
  if (!provider || settings === undefined) return unchanged;
  const limited = input.limited ?? [];
  const defaultRoom = limitedByThread(limited, provider, selection.model, input.now)
    ? FULL_ROOM
    : seatModelRoom(provider, selection.model, input.now);
  const groupOf = (instanceId: ProviderInstanceId) =>
    settings.providerInstances[instanceId]?.seatGroup;
  const group = groupOf(provider.instanceId);
  const first = input.modelChain[0];
  const own: ModelChainEntry =
    first !== undefined &&
    first.instanceId === undefined &&
    chainEntryNamesModel(first, provider.driver, selection.model) &&
    chainEntryServedBy(first, provider, group)
      ? first
      : {
          driver: provider.driver,
          model: selection.model,
          ...(selection.options === undefined ? {} : { options: selection.options }),
          instanceId: provider.instanceId,
        };
  if (own.instanceId !== undefined && defaultRoom._tag !== "full") return unchanged;
  const at = input.modelChain.findIndex(
    (entry) =>
      chainEntryNamesModel(entry, provider.driver, selection.model) &&
      chainEntryServedBy(entry, provider, group),
  );
  const pinnedFull = own.instanceId !== undefined;
  const entries = [
    // A full pinned default may still run on another seat of its group.
    pinnedFull
      ? {
          driver: own.driver,
          model: own.model,
          ...(own.options === undefined ? {} : { options: own.options }),
          ...(group === undefined ? {} : { seatGroup: group }),
        }
      : own,
    // Entries above the default count too: the move is to a model with room, wherever it sits.
    ...input.modelChain.filter((_entry, index) => index !== at),
  ];
  const pick = pickBySeatRoom(entries, (entry) =>
    chainSeatCandidates(
      entry,
      input.providers,
      input.now,
      settings,
      group,
      input.projectId,
      limited,
      input.runtimeMode,
    ),
  );
  if (
    pick === null ||
    (pick.candidate.instanceId === selection.instanceId && pick.candidate.model === selection.model)
  )
    return unchanged;
  const window = exhaustedUsageWindow(provider, input.now, selection.model);
  return {
    selection: {
      instanceId: pick.candidate.instanceId,
      model: pick.candidate.model,
      ...(pick.entry.options === undefined ? {} : { options: pick.entry.options }),
    },
    fallback: defaultRoom._tag === "full" ? { provider, resetsAt: window?.resetsAt ?? null } : null,
    moved: true,
  };
}

/** Whether a model slug names an Astra model; quota-limited Astra threads pause rather than fall back. */
export const isAstraModel = (model: string): boolean => /astra/i.test(model);

/**
 * Where a message to a thread goes once its model reads full, with
 * `continueLimitedThreadsDownModelChain` on. Null means no move: setting off, an explicit
 * other pick, room or unreadable readings, or an Astra model, which pauses instead.
 */
export function limitedSendSelection(input: {
  readonly current: ModelSelection;
  readonly requested: ModelSelection | undefined;
  readonly modelChain: ReadonlyArray<ModelChainEntry>;
  readonly providers: readonly ServerProvider[];
  readonly now: number;
  readonly settings: ServerSettings;
  readonly projectId: ProjectId | null;
  readonly limited?: ReadonlyArray<ThreadUsageLimit>;
  readonly runtimeMode?: RuntimeMode;
}): ModelSelection | null {
  if (
    input.settings.providerRecoveryOwner === "external" ||
    !input.settings.continueLimitedThreadsDownModelChain ||
    input.modelChain.length < 2 ||
    // An Astra thread out of quota pauses on its own seat; it never falls back to another model.
    isAstraModel(input.current.model)
  ) {
    return null;
  }
  if (
    input.requested !== undefined &&
    (input.requested.instanceId !== input.current.instanceId ||
      input.requested.model !== input.current.model)
  ) {
    return null;
  }
  const resolution = resolveNewThreadModelSelection({
    defaultSelection: input.current,
    modelChain: input.modelChain,
    providers: input.providers,
    now: input.now,
    settings: input.settings,
    projectId: input.projectId,
    ...(input.limited === undefined ? {} : { limited: input.limited }),
    ...(input.runtimeMode === undefined ? {} : { runtimeMode: input.runtimeMode }),
  });
  return resolution.fallback === null ? null : resolution.selection;
}

/** A dispatch on a pinned pick a cross-brand route left full: run it there, or hold it there. */
export type PinnedFullModelPickRoute =
  | { readonly _tag: "restore"; readonly pinned: ModelSelection }
  | { readonly _tag: "hold"; readonly pinned: ModelSelection };

/**
 * Re-asserting the exact cross-brand `fullModelPick` pins the send: restore on its exact
 * seat with room, hold there while full. Null leaves the ordinary chain walk untouched.
 */
export function pinnedFullModelPickRoute(input: {
  readonly pick: ModelSelection | undefined;
  readonly current: ModelSelection;
  readonly fullModelPick: ModelSelection | undefined;
  readonly routedSelection: ModelSelection | undefined;
  readonly providers: readonly ServerProvider[];
  readonly now: number;
  readonly limited?: ReadonlyArray<ThreadUsageLimit>;
  readonly runtimeMode?: RuntimeMode;
}): PinnedFullModelPickRoute | null {
  const { pick, fullModelPick, routedSelection } = input;
  if (pick === undefined || fullModelPick === undefined || routedSelection === undefined)
    return null;
  if (!modelSelectionsEqual(pick, fullModelPick)) return null;
  const pinnedSeat = input.providers.find((seat) => seat.instanceId === pick.instanceId);
  const routedSeat = input.providers.find((seat) => seat.instanceId === routedSelection.instanceId);
  if (pinnedSeat === undefined || routedSeat === undefined) return null;
  if (pinnedSeat.driver === routedSeat.driver) return null;
  const limited = input.limited ?? [];
  const eligible =
    !seatCannotRun(pinnedSeat) &&
    seatRunsRuntimeMode(pinnedSeat, input.runtimeMode) &&
    !limitedByThread(limited, pinnedSeat, pick.model, input.now) &&
    seatModelRoom(pinnedSeat, pick.model, input.now)._tag !== "full";
  return { _tag: eligible ? "restore" : "hold", pinned: pick };
}

export const CHATGPT_USAGE_URL = "https://chatgpt.com/#settings/Usage";
export const CHATGPT_USAGE_LIMIT_CODE = "subscription_sharing_usage_limit_exceeded";
/** A ChatGPT Business admin caps plan use in other apps; only the admin can raise it. */
export const CHATGPT_WORKSPACE_USAGE_LIMIT_CODE =
  "subscription_sharing_workplace_individual_usage_limit_exceeded";
/** OpenAI's partner guidelines fix this wording; the user sends it to their admin themselves. */
export const CHATGPT_WORKSPACE_ADMIN_REQUEST =
  "I've reached the limit for using my ChatGPT plan in T3 Code. Could you increase our workspace's usage limits so I can continue?\n\nGo to admin.openai.com → Workspace → Usage limits. Thank you!";

export function usesChatGptSharing(provider: ServerProvider | null | undefined): boolean {
  return provider?.auth.status === "authenticated" && provider.auth.subscriptionSharing === true;
}

export const CURSOR_USAGE_WINDOWS = [
  {
    id: "totalPercentUsed",
    label: "Overall",
    description: "All usage on your plan this billing cycle.",
  },
  {
    id: "autoPercentUsed",
    label: "Cursor Models",
    description: "Grok, Composer, and Auto use this allowance.",
  },
  {
    id: "apiPercentUsed",
    label: "Other Models",
    description: "Usage allowance for third-party models such as Claude, GPT, and Gemini.",
  },
] as const;

export function cursorUsageWindowDetails(id: string, pool: LimitPool) {
  const details = CURSOR_USAGE_WINDOWS.find((window) => window.id === id);
  return details &&
    ((pool.windows.length === 1 && id === "totalPercentUsed") || hasDuplicateCursorTotal(pool))
    ? { ...details, label: null, description: undefined }
    : details;
}

function cursorUsageWindowRank(id: string): number {
  const rank = CURSOR_USAGE_WINDOWS.findIndex((window) => window.id === id);
  return rank < 0 ? CURSOR_USAGE_WINDOWS.length : rank;
}

function providersWithLimits(providers: readonly ServerProvider[]): readonly ServerProvider[] {
  return providers.filter(
    (provider) =>
      provider.enabled &&
      provider.installed &&
      isProviderAvailable(provider) &&
      provider.usageLimits !== undefined,
  );
}

export type LimitPresentations = ReadonlyMap<
  EnvironmentId,
  {
    readonly entry: { readonly target: { readonly label: string } };
    readonly serverConfig: {
      readonly providers: readonly ServerProvider[];
      readonly usageLimitSources?: UsageLimitSourceSnapshots | undefined;
    } | null;
  }
>;

export function collectExternalUsageLinks(
  presentations: LimitPresentations,
  accountLabel = (provider: string, environment: string) => `${provider} on ${environment}`,
) {
  const links = new Map<
    string,
    {
      readonly label: string;
      readonly url: string;
      readonly driver: ServerProvider["driver"];
      readonly message: string | undefined;
      readonly accounts: readonly string[];
    }
  >();
  for (const presentation of presentations.values()) {
    for (const provider of providersWithLimits(presentation.serverConfig?.providers ?? [])) {
      const external = provider.usageLimits?.externalUsage;
      if (external && provider.auth.status !== "unauthenticated") {
        const account = accountLabel(
          provider.displayName ?? provider.instanceId,
          presentation.entry.target.label,
        );
        const key = `${provider.driver}\0${external.url}`;
        const existing = links.get(key);
        links.set(key, {
          ...external,
          driver: provider.driver,
          message: existing?.message ?? provider.usageLimits?.unavailable?.message,
          accounts: [...new Set([...(existing?.accounts ?? []), account])],
        });
      }
    }
  }
  return [...links.values()];
}

function accountKey(
  driver: ServerProvider["driver"],
  email: string | undefined,
  limits?: ServerProviderUsageLimits,
): string | null {
  const normalizedEmail = email?.trim().toLowerCase();
  if (normalizedEmail) return `${driver}:${normalizedEmail}`;
  return limits?.credentialFingerprint
    ? `${driver}:credential:${limits.credentialFingerprint}`
    : null;
}

interface AccountReport {
  readonly driver: ServerProvider["driver"];
  readonly email?: string | undefined;
  readonly workspaceId?: string | undefined;
  readonly usageLimits?: ServerProviderUsageLimits | undefined;
}

const nativeReport = (provider: ServerProvider): AccountReport => ({
  driver: provider.driver,
  email: provider.auth.email,
  workspaceId: provider.auth.workspaceId,
  usageLimits: provider.usageLimits,
});

// Include every enabled login, even unreadable workspaces.
function accountKeyResolver(reports: Iterable<AccountReport>) {
  const workspaces = new Map<string, Set<string>>();
  for (const report of reports) {
    const key = accountKey(report.driver, report.email, report.usageLimits);
    if (key && report.workspaceId) {
      workspaces.set(key, (workspaces.get(key) ?? new Set()).add(report.workspaceId));
    }
  }
  return (report: AccountReport): string | null => {
    const key = accountKey(report.driver, report.email, report.usageLimits);
    if (!key) return null;
    if (report.workspaceId) return `${key}:${report.workspaceId}`;
    const known = workspaces.get(key);
    if (!known) return key;
    return known.size === 1 ? `${key}:${[...known][0]}` : null;
  };
}

const hubAccountName = (account: { readonly id: string }) => account.id.replace(/\.json$/i, "");

function limitAccountKeyResolver(presentations: LimitPresentations) {
  return accountKeyResolver(
    [...presentations.values()].flatMap((presentation) => [
      ...(presentation.serverConfig?.providers ?? [])
        .filter((provider) => provider.enabled)
        .map(nativeReport),
      ...(presentation.serverConfig?.usageLimitSources ?? []).flatMap((source) => source.accounts),
    ]),
  );
}

const nativeRowKey = (
  resolveKey: ReturnType<typeof accountKeyResolver>,
  environmentId: EnvironmentId,
  provider: ServerProvider,
) => resolveKey(nativeReport(provider)) ?? `${environmentId}:${provider.instanceId}`;

const hubRowKey = (
  resolveKey: ReturnType<typeof accountKeyResolver>,
  environmentId: EnvironmentId,
  source: UsageLimitSourceSnapshot,
  account: UsageLimitSourceAccount,
) =>
  resolveKey(account) ??
  `${hubIdentity(environmentId, source)}:${account.id}${account.workspaceId ? `:${account.workspaceId}` : ""}`;

// Source ids are environment-local, so only a remote endpoint names the same hub across environments.
function hubIdentity(environmentId: EnvironmentId, source: UsageLimitSourceSnapshot): string {
  // The server supplies canonical endpoints; native URL polyfills can misparse IPv6 hosts.
  const endpoint = source.endpoint;
  const host = endpoint?.match(/^https?:\/\/(\[[\da-f:.]+\]|[^:/?#@]+)(?::\d+)?(?:\/|$)/)?.[1];
  return endpoint && host && !isMachineLocalUrlHost(host)
    ? endpoint
    : `${environmentId}:${source.id}`;
}

export interface LimitAccount {
  readonly key: string;
  readonly driver: ServerProvider["driver"];
  readonly displayName: string | null;
  /** The instance `displayName` came from; merged reports can span several. Absent for hub names. */
  readonly namedBy?:
    | { readonly environmentId: EnvironmentId; readonly instanceId: ProviderInstanceId }
    | undefined;
  readonly email: string | undefined;
  readonly plan: string | undefined;
  readonly accentColor: string | undefined;
  readonly badgeIcon?: string | undefined;
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  readonly sourceLabel: string | null;
  readonly redeem: {
    readonly environmentId: EnvironmentId;
    readonly input: ProviderConsumeResetCreditInput;
  } | null;
  readonly limits: ServerProviderUsageLimits;
}

function validQuotaAccounts(
  source: UsageLimitSourceSnapshot,
): NonNullable<UsageLimitSourceSnapshot["quotaAccounts"]> {
  return (source.quotaAccounts ?? []).flatMap((account) => {
    const windows = account.windows.filter((window) => Number.isFinite(window.usedPercent));
    return windows.length === 0 ? [] : [{ ...account, windows }];
  });
}

function httpQuotaSourceGroupKey(
  environmentId: EnvironmentId,
  source: UsageLimitSourceSnapshot,
): string {
  const identity = hubIdentity(environmentId, source);
  return identity === `${environmentId}:${source.id}`
    ? `local:${source.id}:${source.label}`
    : identity;
}

export function collectHttpQuotaSources(presentations: Parameters<typeof collectLimitAccounts>[0]) {
  const sources = new Map<
    string,
    {
      source: UsageLimitSourceSnapshot;
      environmentLabels: Set<string>;
      accounts: Map<
        string,
        {
          account: NonNullable<UsageLimitSourceSnapshot["quotaAccounts"]>[number];
          checkedAtMs: number;
        }
      >;
    }
  >();
  for (const [environmentId, presentation] of presentations) {
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      if (source.kind !== "http") continue;
      const quotaAccounts = validQuotaAccounts(source);
      if (quotaAccounts.length === 0) continue;
      const key = httpQuotaSourceGroupKey(environmentId, source);
      const seen = sources.get(key);
      const environmentLabels = seen?.environmentLabels ?? new Set<string>();
      environmentLabels.add(presentation.entry.target.label);
      const accounts =
        seen?.accounts ??
        new Map<
          string,
          {
            account: NonNullable<UsageLimitSourceSnapshot["quotaAccounts"]>[number];
            checkedAtMs: number;
          }
        >();
      const sourceCheckedAtMs = Date.parse(source.checkedAt);
      for (const account of quotaAccounts) {
        const prev = accounts.get(account.id);
        const replace =
          !prev ||
          sourceCheckedAtMs > prev.checkedAtMs ||
          (sourceCheckedAtMs === prev.checkedAtMs &&
            account.windows.length > prev.account.windows.length);
        if (replace) accounts.set(account.id, { account, checkedAtMs: sourceCheckedAtMs });
      }
      const freshest =
        seen && Date.parse(seen.source.checkedAt) >= sourceCheckedAtMs ? seen.source : source;
      sources.set(key, { source: freshest, environmentLabels, accounts });
    }
  }
  return [...sources].map(([key, { source, environmentLabels, accounts }]) => ({
    ...source,
    quotaAccounts: [...accounts.values()].map(({ account }) => account),
    key,
    label:
      presentations.size > 1 && environmentLabels.size === 1
        ? `${[...environmentLabels][0]} · ${source.label}`
        : source.label,
  }));
}

export function collectLimitAccounts(presentations: LimitPresentations): readonly LimitAccount[] {
  const accounts = new Map<string, LimitAccount>();
  const creditSources = new Map<string, LimitAccount>();
  const hubRedeems = new Map<string, LimitAccount>();
  const planSources = new Map<string, LimitAccount>();
  const merge = (key: string, next: LimitAccount) => {
    // Prefer hub redemption to clear its routing cooldown too; displayed balance still follows the freshest read.
    const previousHub = hubRedeems.get(key);
    if (
      next.redeem &&
      "sourceId" in next.redeem.input &&
      (!previousHub || Date.parse(next.limits.checkedAt) > Date.parse(previousHub.limits.checkedAt))
    ) {
      hubRedeems.set(key, next);
    }
    const previousCredit = creditSources.get(key);
    if (
      next.limits.resetCredits &&
      (!previousCredit ||
        Date.parse(next.limits.checkedAt) > Date.parse(previousCredit.limits.checkedAt))
    ) {
      creditSources.set(key, next);
    }
    const previousPlan = planSources.get(key);
    if (
      next.plan &&
      (!previousPlan ||
        Date.parse(next.limits.checkedAt) > Date.parse(previousPlan.limits.checkedAt))
    ) {
      planSources.set(key, next);
    }
    const previous = accounts.get(key);
    if (!previous) {
      accounts.set(key, next);
      return;
    }
    const fresher = Date.parse(next.limits.checkedAt) > Date.parse(previous.limits.checkedAt);
    const environments = [
      ...previous.environments,
      ...next.environments.filter(
        (candidate) =>
          !previous.environments.some((seen) => seen.environmentId === candidate.environmentId),
      ),
    ];
    const winner = fresher ? next : previous;
    const creditSource = creditSources.get(key);
    // A hub e-mail names the account better than the driver's default instance name.
    const hubEmail = [previous, next].some(
      (account) => account.environments.length === 0 && account.email,
    );
    const isDriverName = (name: string | null) =>
      name?.toLowerCase() === PROVIDER_DISPLAY_NAMES[previous.driver]?.toLowerCase();
    const { displayName, namedBy } =
      [previous, next].find(
        (account) => account.displayName && !isDriverName(account.displayName),
      ) ?? (previous.displayName === null ? next : previous);
    accounts.set(key, {
      ...previous,
      displayName: hubEmail && isDriverName(displayName) ? null : displayName,
      namedBy,
      plan: planSources.get(key)?.plan ?? previous.plan ?? next.plan,
      accentColor: previous.accentColor ?? next.accentColor,
      ...((previous.badgeIcon ?? next.badgeIcon)
        ? { badgeIcon: previous.badgeIcon ?? next.badgeIcon }
        : {}),
      environments,
      sourceLabel: environments.length > 0 ? null : (previous.sourceLabel ?? next.sourceLabel),
      redeem:
        hubRedeems.get(key)?.redeem ??
        (creditSource ? creditSource.redeem : (winner.redeem ?? previous.redeem ?? next.redeem)),
      limits: {
        ...winner.limits,
        ...(creditSource?.limits.resetCredits
          ? { resetCredits: creditSource.limits.resetCredits }
          : { resetCredits: undefined }),
      },
    });
  };
  const resolveKey = limitAccountKeyResolver(presentations);
  for (const [environmentId, presentation] of presentations) {
    const label = presentation.entry.target.label;
    for (const provider of providersWithLimits(presentation.serverConfig?.providers ?? [])) {
      if (!provider.usageLimits || limitsNotice(provider.usageLimits) !== null) continue;
      merge(nativeRowKey(resolveKey, environmentId, provider), {
        key: `${environmentId}:${provider.instanceId}`,
        driver: provider.driver,
        displayName: provider.displayName?.trim() || null,
        namedBy: { environmentId, instanceId: provider.instanceId },
        email: provider.auth.email,
        plan: provider.auth.label,
        accentColor: provider.accentColor,
        ...(provider.badgeIcon ? { badgeIcon: provider.badgeIcon } : {}),
        environments: [{ environmentId, label }],
        sourceLabel: null,
        redeem: { environmentId, input: { instanceId: provider.instanceId } },
        limits: provider.usageLimits,
      });
    }
  }
  const labelEnvironment = presentations.size > 1;
  for (const [environmentId, presentation] of presentations) {
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      const sourceLabel = labelEnvironment
        ? `${presentation.entry.target.label} · ${source.label}`
        : source.label;
      for (const account of source.accounts) {
        if (limitsNotice(account.usageLimits) !== null) continue;
        const resolved = resolveKey(account);
        // A resolved account already has an identity; its public key must stay distinct from others'.
        const hub = resolved ? `${environmentId}:${source.id}` : hubIdentity(environmentId, source);
        const key = `${hub}:${account.id}${account.workspaceId ? `:${account.workspaceId}` : ""}`;
        merge(hubRowKey(resolveKey, environmentId, source, account), {
          key,
          driver: account.driver,
          displayName: account.email ? null : hubAccountName(account),
          email: account.email,
          plan: account.plan,
          accentColor: undefined,
          environments: [],
          sourceLabel,
          redeem: account.usageLimits.resetCredits?.nextCreditId
            ? {
                environmentId,
                input: {
                  sourceId: source.id,
                  accountId: account.id,
                  creditId: account.usageLimits.resetCredits.nextCreditId,
                },
              }
            : null,
          limits: account.usageLimits,
        });
      }
    }
  }
  return [...accounts.values()];
}

/** Hub accounts whose read failed and that no other report shows as a row, with their names. */
export function unshownFailedHubAccounts(
  presentations: LimitPresentations,
): ReadonlyMap<UsageLimitSourceAccount, string> {
  const resolveKey = limitAccountKeyResolver(presentations);
  const shownRows = new Set<string>();
  for (const [environmentId, presentation] of presentations) {
    for (const provider of providersWithLimits(presentation.serverConfig?.providers ?? [])) {
      if (provider.usageLimits && limitsNotice(provider.usageLimits) === null) {
        shownRows.add(nativeRowKey(resolveKey, environmentId, provider));
      }
    }
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      for (const account of source.accounts) {
        if (limitsNotice(account.usageLimits) === null) {
          shownRows.add(hubRowKey(resolveKey, environmentId, source, account));
        }
      }
    }
  }
  const failed = new Map<UsageLimitSourceAccount, string>();
  for (const [environmentId, presentation] of presentations) {
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      for (const account of source.accounts) {
        if (account.usageLimits.unavailable?.reason !== "probeFailed") continue;
        const row = hubRowKey(resolveKey, environmentId, source, account);
        if (shownRows.has(row)) continue;
        shownRows.add(row);
        failed.set(account, account.email ?? hubAccountName(account));
      }
    }
  }
  return failed;
}

export interface LimitPoolMember {
  readonly account: LimitAccount;
  readonly window: ServerProviderUsageWindow;
  readonly refillPercent: number;
}

export interface LimitPoolWindow {
  readonly id: string;
  readonly kind: ServerProviderUsageWindow["kind"];
  readonly label: string;
  readonly members: readonly LimitPoolMember[];
  readonly columns: ReadonlyArray<
    LimitPoolMember | { readonly account: LimitAccount; readonly window: null }
  >;
  readonly remainingPercent: number;
  readonly usedPercent: number;
  readonly pace: LimitPace | null;
  readonly paceRemainingPercent: number | null;
  readonly resets: ReadonlyArray<{
    readonly member: LimitPoolMember;
    readonly at: number;
    readonly restoresPercent: number;
  }>;
}

export interface LimitPool {
  readonly driver: ServerProvider["driver"];
  readonly accounts: readonly LimitAccount[];
  readonly windows: readonly LimitPoolWindow[];
}

function hasDuplicateCursorTotal(pool: LimitPool): boolean {
  if (pool.windows.length !== 2) return false;
  const total = pool.windows.find((window) => window.id === "totalPercentUsed");
  const auto = pool.windows.find((window) => window.id === "autoPercentUsed");
  return (
    total !== undefined &&
    auto !== undefined &&
    total.members.length === auto.members.length &&
    total.members.every(({ account, window }) =>
      account.limits.windows.some(
        (candidate) =>
          candidate.id === auto.id &&
          candidate.kind === auto.kind &&
          candidate.usedPercent === window.usedPercent &&
          candidate.resetsAt === window.resetsAt,
      ),
    )
  );
}

export function displayLimitWindows(pool: LimitPool) {
  if (pool.driver !== "cursor") return pool.windows;
  const hasAuto = pool.windows.some((window) => window.id === "autoPercentUsed");
  const hasApi = pool.windows.some((window) => window.id === "apiPercentUsed");
  const hideTotal = (hasAuto && hasApi) || hasDuplicateCursorTotal(pool);
  return pool.windows
    .filter((window) => !hideTotal || window.id !== "totalPercentUsed")
    .sort((left, right) => cursorUsageWindowRank(left.id) - cursorUsageWindowRank(right.id));
}

const WINDOW_KIND_ORDER: Record<ServerProviderUsageWindow["kind"], number> = {
  session: 0,
  daily: 1,
  weekly: 2,
  monthly: 3,
  other: 4,
};

function antigravityWindowGroup(window: Pick<ServerProviderUsageWindow, "id" | "label">): {
  readonly rank: number;
  readonly key: string;
} {
  // Older servers separate the family with a dot. The primary family now omits its name.
  const label = window.label.trim().toLowerCase();
  const labelGroup = label.match(/^(.+?)(?: · .+| session| weekly)$/)?.[1]?.trim();
  const idPrefix = window.id.match(/^(.+)-[^-]+$/)?.[1]?.toLowerCase();
  const key =
    idPrefix ?? (labelGroup !== "antigravity" ? labelGroup : null) ?? window.id.toLowerCase();
  if (
    idPrefix === "gemini" ||
    idPrefix?.startsWith("gemini-") ||
    label === "session" ||
    label === "weekly" ||
    label.startsWith("gemini ") ||
    labelGroup?.startsWith("gemini")
  ) {
    return { rank: 0, key: idPrefix ?? "gemini" };
  }
  if (
    idPrefix === "3p" ||
    idPrefix?.startsWith("3p-") ||
    label.startsWith("claude and gpt ") ||
    labelGroup?.includes("claude") ||
    labelGroup?.includes("gpt")
  ) {
    return { rank: 1, key: idPrefix ?? "3p" };
  }
  return { rank: 2, key };
}

function compareUsageWindows(
  driver: ServerProvider["driver"] | undefined,
  left: Pick<ServerProviderUsageWindow, "id" | "kind" | "label">,
  right: Pick<ServerProviderUsageWindow, "id" | "kind" | "label">,
): number {
  if (driver === "antigravity") {
    const leftGroup = antigravityWindowGroup(left);
    const rightGroup = antigravityWindowGroup(right);
    return (
      leftGroup.rank - rightGroup.rank ||
      leftGroup.key.localeCompare(rightGroup.key) ||
      WINDOW_KIND_ORDER[left.kind] - WINDOW_KIND_ORDER[right.kind] ||
      left.id.localeCompare(right.id)
    );
  }
  return WINDOW_KIND_ORDER[left.kind] - WINDOW_KIND_ORDER[right.kind];
}

export function sortUsageWindows<
  T extends Pick<ServerProviderUsageWindow, "id" | "kind" | "label">,
>(driver: ServerProvider["driver"] | undefined, windows: readonly T[]): readonly T[] {
  if (driver !== "antigravity" || windows.length < 2) return windows;
  return [...windows].sort((left, right) => compareUsageWindows(driver, left, right));
}

function withOrderedWindows(
  driver: ServerProvider["driver"],
  limits: ServerProviderUsageLimits,
): ServerProviderUsageLimits {
  const windows = sortUsageWindows(driver, limits.windows);
  return windows === limits.windows ? limits : { ...limits, windows };
}

export function collectLimitPools(
  accounts: readonly LimitAccount[],
  now: number,
): readonly LimitPool[] {
  const byDriver = new Map<ServerProvider["driver"], LimitAccount[]>();
  for (const account of accounts) {
    const list = byDriver.get(account.driver);
    if (list) list.push(account);
    else byDriver.set(account.driver, [account]);
  }
  return [...byDriver].map(([driver, members]) => {
    const orderWindow = members
      .flatMap((account) => account.limits.windows)
      .sort((left, right) => compareUsageWindows(driver, left, right))[0];
    const orderReset = (account: LimitAccount) => {
      const window = account.limits.windows.find(
        (window) => orderWindow && poolKey(driver, window) === poolKey(driver, orderWindow),
      );
      return (
        (window ? resetMillis(poolMember(account, window, now).window) : null) ??
        Number.POSITIVE_INFINITY
      );
    };
    const sorted = [...members].sort(
      (left, right) =>
        orderReset(left) - orderReset(right) ||
        accountSortName(left).localeCompare(accountSortName(right)) ||
        left.key.localeCompare(right.key),
    );
    return { driver, accounts: sorted, windows: poolWindows(sorted, now) };
  });
}

function accountSortName(account: LimitAccount): string {
  return (account.displayName ?? account.email ?? account.key).toLowerCase();
}

const CODEX_PLAN_CAPACITY: Record<string, number> = {
  "ChatGPT Plus Subscription": 1,
  "ChatGPT Pro 100 Subscription": 5,
  "ChatGPT Pro 200 Subscription": 20,
};
// Claude's published plan multipliers describe the session allowance only.
const CLAUDE_SESSION_CAPACITY: Record<string, number> = {
  "Claude Pro Subscription": 1,
  "Claude Max Subscription": 5,
  "Claude Ultra Subscription": 20,
};

function planCapacity(account: LimitAccount, kind: ServerProviderUsageWindow["kind"]) {
  if (!account.plan) return undefined;
  if (account.driver === "codex" && (kind === "session" || kind === "weekly")) {
    return CODEX_PLAN_CAPACITY[account.plan];
  }
  if (account.driver === "claudeAgent" && kind === "session") {
    return CLAUDE_SESSION_CAPACITY[account.plan];
  }
  return undefined;
}

// Codex primary/secondary ids name slots; its individual credit cap is a separate allowance.
function poolKey(driver: ServerProvider["driver"], window: ServerProviderUsageWindow): string {
  return driver === "codex" && window.id !== "individual"
    ? window.kind
    : `${window.kind}:${window.id}`;
}

function poolMember(account: LimitAccount, reported: ServerProviderUsageWindow, now: number) {
  const spentWeekly =
    reported.kind === "session"
      ? account.limits.windows.find(
          (window) =>
            window.usedPercent >= 100 &&
            (account.driver === "claudeAgent"
              ? window.id === "seven_day"
              : account.driver === "codex" && window.kind === "weekly"),
        )
      : undefined;
  if (!spentWeekly) return { account, window: reported, refillPercent: reported.usedPercent };

  const weeklyReset = resetMillis(spentWeekly);
  const sessionReset = resetMillis(reported);
  const cutoff = Math.max(now, Date.parse(account.limits.checkedAt));
  let resetsAt: string | undefined;
  let refillPercent = 0;
  // A stale or missing clock cannot tell us when blocked quota becomes usable.
  if (
    weeklyReset !== null &&
    sessionReset !== null &&
    weeklyReset > cutoff &&
    sessionReset > cutoff
  ) {
    if (sessionReset <= weeklyReset) {
      resetsAt = spentWeekly.resetsAt;
      refillPercent = 100;
    } else if (reported.usedPercent >= 100) {
      resetsAt = reported.resetsAt;
      refillPercent = 100;
    } else {
      resetsAt = spentWeekly.resetsAt;
      refillPercent = 100 - Math.max(0, Math.min(100, reported.usedPercent));
    }
  }
  return {
    account,
    // Suppression is not session spending, so it has no session pace clock.
    window: { ...reported, usedPercent: 100, resetsAt, windowDurationMins: undefined },
    refillPercent,
  };
}

/** Neumaier compensated summation. */
function compensatedSum(values: readonly number[]): number {
  let sum = 0;
  let correction = 0;
  for (const value of values) {
    const next = sum + value;
    correction += Math.abs(sum) >= Math.abs(value) ? sum - next + value : value - next + sum;
    sum = next;
  }
  return sum + correction;
}

function poolWindows(accounts: readonly LimitAccount[], now: number): readonly LimitPoolWindow[] {
  const byKey = new Map<string, LimitPoolMember[]>();
  for (const account of accounts) {
    for (const reported of account.limits.windows) {
      const member = poolMember(account, reported, now);
      const { window } = member;
      const pooled = poolKey(account.driver, window);
      const key = byKey.get(pooled)?.some((member) => member.account === account)
        ? `${window.kind}:${window.id}`
        : pooled;
      const list = byKey.get(key);
      if (list) list.push(member);
      else byKey.set(key, [member]);
    }
  }
  const pools = [...byKey].map(([key, members]): LimitPoolWindow => {
    const memberByAccount = new Map(members.map((member) => [member.account.key, member]));
    const first = members[0]!.window;
    const id = members[0]!.account.driver === "codex" ? key : first.id;
    // One unknown plan makes the pool incomparable by plan, so every member then counts once.
    const capacities = members.map((m) => planCapacity(m.account, first.kind));
    const weights = capacities.every((capacity) => capacity !== undefined)
      ? capacities
      : members.map(() => 1);
    const weightOf = new Map(members.map((m, index) => [m, weights[index]!]));
    const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
    // Sum in value order so reset order cannot change the rounded result.
    const usedPercent =
      compensatedSum(
        members.map((m) => m.window.usedPercent * weightOf.get(m)!).sort((a, b) => a - b),
      ) / totalWeight;
    // Judge pace only for windows with reset clocks; others add spend without elapsed time.
    const timed = members.flatMap((m) => {
      const share = elapsedShare(m.window, now);
      return share === null
        ? []
        : [{ used: m.window.usedPercent, elapsed: share, weight: weightOf.get(m)! }];
    });
    const timedWeight = timed.reduce((sum, t) => sum + t.weight, 0);
    const timedUsed = timed.reduce((sum, t) => sum + t.used * t.weight, 0) / timedWeight;
    const meanElapsed =
      timed.length > 0
        ? timed.reduce((sum, t) => sum + t.elapsed * t.weight, 0) / timedWeight
        : null;
    const resets = members
      .flatMap((member) => {
        const at = resetMillis(member.window);
        return at === null
          ? []
          : [
              {
                member,
                at,
                restoresPercent: Math.round(
                  (member.refillPercent * weightOf.get(member)!) / totalWeight,
                ),
              },
            ];
      })
      .sort((left, right) => left.at - right.at);
    const clampedUsed = Math.max(0, Math.min(100, usedPercent));
    return {
      id,
      kind: first.kind,
      label: first.label,
      members,
      columns: accounts.map(
        (account) => memberByAccount.get(account.key) ?? { account, window: null },
      ),
      usedPercent: Math.round(clampedUsed),
      remainingPercent: Math.round(100 - clampedUsed),
      pace: meanElapsed === null ? null : paceOfShares(timedUsed, meanElapsed),
      paceRemainingPercent: meanElapsed === null ? null : Math.round((1 - meanElapsed) * 100),
      resets,
    };
  });
  const driver = accounts[0]?.driver;
  return pools.sort((left, right) => compareUsageWindows(driver, left, right));
}

const DEFAULT_LIMIT_NOTICE_COPY = {
  needsUsageAccess: () => "Allow usage access to show this agent's limits.",
  unsupported: () => "This account has no subscription limits.",
  probeFailed: () => "Could not read limits.",
  noLimitsReported: () => "No limits reported.",
  unreadProviders: (source: string, providers: string) =>
    `${source}: No Codex, Claude, or Grok accounts. Skipped ${providers}.`,
  noAccountsReported: (source: string) => `${source}: No accounts reported.`,
};

type LimitNoticeCopy = typeof DEFAULT_LIMIT_NOTICE_COPY;

export function limitsNotice(
  limits: ServerProviderUsageLimits,
  copy: LimitNoticeCopy = DEFAULT_LIMIT_NOTICE_COPY,
): string | null {
  if (limits.needsUsageAccess) {
    return copy.needsUsageAccess();
  }
  if (limits.unavailable?.reason === "unsupported") {
    return limits.unavailable.message ?? copy.unsupported();
  }
  if (limits.unavailable?.reason === "probeFailed") {
    return limits.unavailable.message ?? copy.probeFailed();
  }
  return limits.windows.length === 0 ? copy.noLimitsReported() : null;
}

export function collectLimitNotices(
  presentations: LimitPresentations,
  copy: LimitNoticeCopy = DEFAULT_LIMIT_NOTICE_COPY,
): readonly string[] {
  const label = (environmentLabel: string, subject: string) =>
    presentations.size > 1 ? `${environmentLabel} · ${subject}` : subject;
  const notices = new Set<string>();
  // A failed hub read needs no notice when another report already shows the account's row.
  const failedAccounts = unshownFailedHubAccounts(presentations);
  for (const presentation of presentations.values()) {
    const environmentLabel = presentation.entry.target.label;
    for (const provider of providersWithLimits(presentation.serverConfig?.providers ?? [])) {
      const limits = provider.usageLimits;
      if (limits?.usageAccessDenied) continue;
      // A bare unsupported means the account has no limits; an external usage link shows its message.
      if (
        limits?.unavailable?.reason === "unsupported" &&
        (!limits.unavailable.message ||
          (limits.externalUsage && provider.auth.status !== "unauthenticated"))
      ) {
        continue;
      }
      const notice = limits ? limitsNotice(limits, copy) : null;
      const name = provider.displayName?.trim() || String(provider.driver);
      if (notice) notices.add(`${label(environmentLabel, name)}: ${notice}`);
    }
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      if (source.error) {
        notices.add(`${label(environmentLabel, source.label)}: ${source.error}`);
      } else if (source.accounts.length === 0 && source.unreadProviders?.length) {
        notices.add(
          copy.unreadProviders(
            label(environmentLabel, source.label),
            source.unreadProviders.join(", "),
          ),
        );
      } else if (
        (source.kind === "http" ? (source.quotaAccounts?.length ?? 0) : source.accounts.length) ===
        0
      ) {
        notices.add(copy.noAccountsReported(label(environmentLabel, source.label)));
      }
      for (const account of source.accounts) {
        const name = failedAccounts.get(account);
        if (name === undefined) continue;
        const notice = limitsNotice(account.usageLimits, copy);
        notices.add(`${label(environmentLabel, source.label)} · ${name}: ${notice}`);
      }
    }
  }
  return [...notices];
}

/** When an unchanged provider snapshot can next change model availability. */
export function nextUsageChange(catalog: ReadonlyArray<ServerProvider>, quotaTime: number): number {
  let nextChange = Infinity;
  for (const { usageLimits } of catalog) {
    if (!usageLimits) continue;
    const staleAt = Date.parse(usageLimits.checkedAt) + SEAT_READINGS_FRESH_MS + 1;
    if (!(staleAt > quotaTime)) continue;
    nextChange = Math.min(nextChange, staleAt);
    for (const window of usageLimits.windows) {
      if (!window.resetsAt) continue;
      const reset = Date.parse(window.resetsAt);
      if (reset > quotaTime) nextChange = Math.min(nextChange, reset);
    }
  }
  return nextChange;
}

export function usageReadingsShowFull(
  provider: ServerProvider | undefined,
  model: string,
  now: number,
): boolean {
  return provider !== undefined && seatModelRoom(provider, model, now)._tag === "full";
}

/**
 * The model a seat move to `provider` would run for `model`: the same model or one it names as
 * an alias, else the instance's default (the server's seat rule).
 */
export function seatModelSlug(
  provider: Pick<ServerProvider, "models">,
  model: string,
): string | undefined {
  const same = provider.models.find(
    (candidate) => candidate.slug === model || candidate.aliases?.includes(model),
  );
  return (same ?? provider.models.find((candidate) => candidate.isDefault) ?? provider.models[0])
    ?.slug;
}

export function remainingPercent(window: ServerProviderUsageWindow): number {
  return Math.round(100 - Math.max(0, Math.min(100, window.usedPercent)));
}

export function usageLimitDisplayPercent(remaining: number, showUsed: boolean): number {
  return showUsed ? 100 - remaining : remaining;
}

function resetMillis(window: ServerProviderUsageWindow): number | null {
  if (window.resetsAt === undefined) return null;
  const at = Date.parse(window.resetsAt);
  return Number.isFinite(at) ? at : null;
}

export function elapsedShare(window: ServerProviderUsageWindow, now: number): number | null {
  const resetsAt = resetMillis(window);
  if (resetsAt === null || window.windowDurationMins === undefined) return null;
  const length = window.windowDurationMins * MINUTE;
  if (length <= 0) return null;
  return Math.max(0, Math.min(1, (length - (resetsAt - now)) / length));
}

// The remaining view places even pace at time remaining.
export function paceRemainingPercent(
  window: ServerProviderUsageWindow,
  now: number,
): number | null {
  const elapsed = elapsedShare(window, now);
  return elapsed === null ? null : Math.round((1 - elapsed) * 100);
}

export type LimitPace = "ahead" | "on" | "under";

export function paceOf(window: ServerProviderUsageWindow, now: number): LimitPace | null {
  const elapsed = elapsedShare(window, now);
  return elapsed === null ? null : paceOfShares(window.usedPercent, elapsed);
}

function paceOfShares(usedPercent: number, elapsed: number): LimitPace {
  const gap = usedPercent - elapsed * 100;
  if (gap > 5) return "ahead";
  if (gap < -5) return "under";
  return "on";
}

/** One redeemable reset as clients offer it; `input` already names the chosen credit. */
export interface ResetCreditChoice {
  readonly key: string;
  readonly summary: string;
  readonly actionLabel: string;
  readonly confirmDescription: string;
  readonly availableCount: number;
  readonly input: ProviderConsumeResetCreditInput;
}

export type ResetCountdown =
  | { readonly kind: "now" }
  | { readonly kind: "momentarily" }
  | { readonly kind: "in"; readonly ms: number };

export function resetCountdown(
  window: ServerProviderUsageWindow,
  now: number,
): ResetCountdown | null {
  const resetsAt = resetMillis(window);
  if (resetsAt === null) return null;
  if (resetsAt <= now) return { kind: "now" };
  if (resetsAt - now < MINUTE) return { kind: "momentarily" };
  return { kind: "in", ms: resetsAt - now };
}

export const USAGE_LIMITS_COMMAND = {
  name: "usage-limits",
  description: "Show this provider's usage limits",
} satisfies ServerProviderSlashCommand;

export function isUsageLimitsCommand(prompt: string): boolean {
  return prompt.trim().toLowerCase() === "/usage-limits";
}

// A hub that could not be read may route any driver. An HTTP quota source never lists accounts
// here, so its failure says nothing about which providers have limits.
const unreadableHub = (source: UsageLimitSourceSnapshots[number]) =>
  source.kind === "cliproxy" && source.error !== undefined && source.accounts.length === 0;

export function hasProviderUsageLimits(
  driver: ServerProvider["driver"],
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
): boolean {
  return (
    providersWithLimits(providers).some((provider) => provider.driver === driver) ||
    sources.some(
      (source) =>
        source.accounts.some((account) => account.driver === driver) || unreadableHub(source),
    )
  );
}

export function sameUsageLimitCommandCoverage(
  previous: UsageLimitSourceSnapshots,
  next: UsageLimitSourceSnapshots,
): boolean {
  const coverage = (sources: UsageLimitSourceSnapshots) =>
    new Set(
      sources.flatMap((source) =>
        unreadableHub(source) ? ["*"] : source.accounts.map((account) => String(account.driver)),
      ),
    );
  const before = coverage(previous);
  const after = coverage(next);
  return before.size === after.size && [...before].every((driver) => after.has(driver));
}

/** Advertise on workspace catalogs too, which replace the global command list. */
export function withUsageLimitsCommands(
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
): ServerProvider[] {
  const supportedDrivers = new Set([
    ...providersWithLimits(providers).map((provider) => provider.driver),
    ...sources.flatMap((source) => source.accounts.map((account) => account.driver)),
  ]);
  const unreadableSource = sources.some(unreadableHub);
  return providers.map((provider) => {
    if (!unreadableSource && !supportedDrivers.has(provider.driver)) return provider;
    const commands = (items: readonly ServerProviderSlashCommand[]) => [
      ...items.filter((command) => command.name !== USAGE_LIMITS_COMMAND.name),
      USAGE_LIMITS_COMMAND,
    ];
    return {
      ...provider,
      slashCommands: commands(provider.slashCommands),
      ...(provider.workspaceSnapshots
        ? {
            workspaceSnapshots: provider.workspaceSnapshots.map((snapshot) => ({
              ...snapshot,
              slashCommands: commands(snapshot.slashCommands),
            })),
          }
        : {}),
    };
  });
}

/** The hubs an instance sends its requests through: those whose address is its endpoint. */
export function instanceHubs(
  provider: ServerProvider,
  sources: UsageLimitSourceSnapshots,
): UsageLimitSourceSnapshots {
  const endpoint = provider.auth.endpoint;
  return endpoint === undefined ? [] : sources.filter((source) => source.origin === endpoint);
}

/** The hub accounts that serve a model: those that list it, else every account of the driver. */
export function hubRoutes(
  sources: UsageLimitSourceSnapshots,
  driver: ServerProvider["driver"],
  model: string | null,
): (account: UsageLimitSourceAccount) => boolean {
  // Claude Code's 1M-context suffix is not part of the model id a hub routes.
  const full = model?.replace(/\[1m\]$/i, "");
  // The hub routes a thinking suffix such as "gpt-5.2(high)" by its base model when one lists it.
  const base = full?.replace(/\([^)]*\)$/, "");
  const lists = (id: string | undefined) =>
    sources.some((source) => source.accounts.some((account) => account.models?.includes(id ?? "")));
  const slug = lists(base) ? base : full;
  const listed = (account: UsageLimitSourceAccount) =>
    slug !== undefined && account.models?.includes(slug) === true;
  const serving = new Set(
    sources.flatMap((source) => source.accounts.filter(listed).map((account) => account.driver)),
  );
  // Model ids such as "opus" are aliases no hub lists, so no listing falls back to the driver.
  if (serving.size === 0)
    return (account) => account.driver === driver && account.models?.length !== 0;
  // An account whose model list was unreadable may serve the model too.
  return (account) =>
    account.models ? listed(account) : serving.has(account.driver) || account.driver === driver;
}

export function collectProviderUsageLimits(
  instanceId: ProviderInstanceId,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
  model: string | null = null,
): UsageLimitsReport | null {
  const selected = providers.find((provider) => provider.instanceId === instanceId);
  if (!selected) return null;
  // Only an instance sent to a hub is known to reach the accounts that hub routes its model to.
  const hubs = instanceHubs(selected, sources);
  const routes =
    hubs.length > 0
      ? hubRoutes(hubs, selected.driver, model)
      : (account: UsageLimitSourceAccount) => account.driver === selected.driver;
  const shownHubs = hubs.length > 0 ? hubs : sources;
  const drivers = new Set(
    shownHubs.flatMap((source) => source.accounts.filter(routes).map((account) => account.driver)),
  );
  if (drivers.size === 0) drivers.add(selected.driver);
  if (![...drivers].some((driver) => hasProviderUsageLimits(driver, providers, sources))) {
    return null;
  }
  const resolveKey = accountKeyResolver([
    ...providers.filter((provider) => provider.enabled).map(nativeReport),
    ...sources.flatMap((source) => source.accounts),
  ]);
  // Behind a hub, a local login counts only when it is one of the accounts the hub routes to.
  const routedKeys =
    hubs.length > 0
      ? new Set(hubs.flatMap((source) => source.accounts.filter(routes).map(resolveKey)))
      : null;
  type NativeSnapshot = { provider: ServerProvider; limits: ServerProviderUsageLimits };
  const nativeByAccount = new Map<
    string,
    { usage: NativeSnapshot; credits: NativeSnapshot | null }
  >();
  for (const provider of providersWithLimits(providers)) {
    if (!drivers.has(provider.driver) || !provider.usageLimits) continue;
    const accountKey = resolveKey(nativeReport(provider));
    if (routedKeys && (accountKey === null || !routedKeys.has(accountKey))) continue;
    const snapshot = { provider, limits: provider.usageLimits };
    const key = accountKey ?? `instance:${provider.instanceId}`;
    const previous = nativeByAccount.get(key);
    const previousUsable = previous ? limitsNotice(previous.usage.limits) === null : false;
    const usable = limitsNotice(snapshot.limits) === null;
    const providerWins =
      !previous ||
      (usable && !previousUsable) ||
      (usable === previousUsable &&
        Date.parse(snapshot.limits.checkedAt) > Date.parse(previous.usage.limits.checkedAt));
    const previousCredit = previous?.credits;
    const credits =
      snapshot.limits.resetCredits &&
      (!previousCredit ||
        Date.parse(snapshot.limits.checkedAt) > Date.parse(previousCredit.limits.checkedAt))
        ? snapshot
        : (previousCredit ?? null);
    nativeByAccount.set(key, {
      usage: providerWins ? snapshot : previous.usage,
      credits,
    });
  }
  const native = [...nativeByAccount.values()];
  const nativeAccountKeys = new Set(
    native.flatMap(({ usage: { provider, limits } }) => {
      const key = resolveKey(nativeReport(provider));
      return key && limits.windows.length && !limits.unavailable ? [key] : [];
    }),
  );
  const accounts: Array<UsageLimitsReport["accounts"][number]> = [];
  const notices: string[] = [];
  for (const {
    usage: { provider, limits },
    credits,
  } of native) {
    const key = resolveKey(nativeReport(provider));
    // Only a hub this instance reaches may redeem a credit for its thread.
    const hubCredits = shownHubs
      .flatMap((source) => source.accounts.map((account) => ({ source, account })))
      .filter(
        ({ account }) =>
          key !== null &&
          resolveKey(account) === key &&
          account.usageLimits.resetCredits &&
          !limitsNotice(account.usageLimits),
      )
      .sort(
        (a, b) =>
          Date.parse(b.account.usageLimits.checkedAt) - Date.parse(a.account.usageLimits.checkedAt),
      )[0];
    const hubCreditId = hubCredits?.account.usageLimits.resetCredits?.nextCreditId;
    const showHubCredits =
      hubCredits &&
      (!credits ||
        Date.parse(hubCredits.account.usageLimits.checkedAt) >
          Date.parse(credits.limits.checkedAt));
    const shownCredits = showHubCredits
      ? hubCredits.account.usageLimits.resetCredits
      : credits?.limits.resetCredits;
    const orderedLimits = withOrderedWindows(provider.driver, limits);
    accounts.push({
      id: provider.instanceId,
      driver: provider.driver,
      label: `${provider.displayName?.trim() || String(provider.driver)} [${provider.instanceId}]`,
      ...(provider.auth.label ? { plan: provider.auth.label } : {}),
      instanceId: provider.instanceId,
      resetCreditInput:
        hubCreditId && hubCredits
          ? {
              sourceId: hubCredits.source.id,
              accountId: hubCredits.account.id,
              creditId: hubCreditId,
            }
          : { instanceId: credits?.provider.instanceId ?? provider.instanceId },
      ...(provider.displayName ? { displayName: provider.displayName } : {}),
      ...(provider.accentColor ? { accentColor: provider.accentColor } : {}),
      ...(provider.auth.email ? { email: provider.auth.email } : {}),
      limits: shownCredits ? { ...orderedLimits, resetCredits: shownCredits } : orderedLimits,
    });
  }
  for (const source of shownHubs) {
    const matching = source.accounts.filter(routes);
    for (const account of matching) {
      const key = resolveKey(account);
      if (key && nativeAccountKeys.has(key)) continue;
      accounts.push({
        id: `${source.id}:${account.id}`,
        driver: account.driver,
        label: `${source.label} · ${hubAccountName(account)}`,
        sourceLabel: "CLI Proxy",
        ...(account.usageLimits.resetCredits?.nextCreditId
          ? {
              resetCreditInput: {
                sourceId: source.id,
                accountId: account.id,
                creditId: account.usageLimits.resetCredits.nextCreditId,
              },
            }
          : {}),
        ...(account.plan ? { plan: account.plan } : {}),
        ...(account.email ? { email: account.email } : {}),
        limits: withOrderedWindows(account.driver, account.usageLimits),
      });
    }
    if (source.error && (matching.length > 0 || source.accounts.length === 0)) {
      notices.push(`${source.label}: ${source.error}`);
    }
  }
  return { createdAt: DateTime.formatIso(DateTime.makeUnsafe(now)), accounts, notices };
}
