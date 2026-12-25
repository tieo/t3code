import type { ServerProviderUsageLimits } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { clampPercent } from "@t3tools/provider-core/server/usageLimits";
import type { ProviderUsageLimitsReport } from "@t3tools/provider-core/server/snapshot";

import { LATEST_DATE_MS, type MuseSubscriptionUsage } from "./protocol.ts";

const isoMillis = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const MuseUsageWindow = Schema.Struct({
  usedPercent: Schema.Number,
  resetsAtMs: Schema.Number,
});
const MuseUsageJson = Schema.Struct({
  allowance: Schema.Struct({
    tier: Schema.optional(Schema.String),
    window: MuseUsageWindow,
    weekly: MuseUsageWindow,
  }),
});
const decodeMuseUsageJson = Schema.decodeUnknownOption(MuseUsageJson);

/**
 * `muse usage --json` (the signed-in account's own answer) as Limits windows,
 * for instances no running CLI reports usage for. Meta exposes only the
 * session and weekly windows here — no per-model percent — so the probe
 * carries exactly those two; null where the answer holds neither.
 */
export function museUsageJsonToLimits(
  out: string,
  checkedAt: string,
): ServerProviderUsageLimits | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(out) as unknown;
  } catch {
    return null;
  }
  const decoded = decodeMuseUsageJson(parsed);
  if (decoded._tag !== "Some") return null;
  const { allowance } = decoded.value;
  const window = (id: "session" | "weekly", w: { usedPercent: number; resetsAtMs: number }) => ({
    id,
    kind: id,
    label: id === "session" ? "Session" : "Weekly",
    usedPercent: clampPercent(w.usedPercent),
    resetsAt: isoMillis(w.resetsAtMs),
    windowDurationMins: id === "session" ? 300 : 7 * 24 * 60,
  });
  return {
    checkedAt,
    windows: [window("session", allowance.window), window("weekly", allowance.weekly)],
  };
}

/**
 * Muse's account-wide report as Limits windows, with its tier as the plan. The fingerprint
 * names the Muse home the login lives in, since Meta reports no email or account id.
 */
export function museUsageToLimits(
  usage: MuseSubscriptionUsage,
  credentialFingerprint?: string,
): ProviderUsageLimitsReport {
  const tier = usage.tier.trim();
  return {
    checkedAt: isoMillis(usage.observedAtMs),
    ...(credentialFingerprint ? { credentialFingerprint } : {}),
    windows: [
      {
        id: "session",
        kind: "session",
        label: "Session",
        usedPercent: clampPercent(usage.window.usedPercent),
        resetsAt: isoMillis(usage.window.resetsAtMs),
        windowDurationMins: usage.window.windowDurationMins,
      },
      {
        id: "weekly",
        kind: "weekly",
        label: "Weekly",
        usedPercent: clampPercent(usage.weekly.usedPercent),
        resetsAt: isoMillis(usage.weekly.resetsAtMs),
        windowDurationMins: 7 * 24 * 60,
      },
    ],
    ...(tier ? { authLabel: tier } : {}),
  };
}

/** Credential proxies may omit error.quota from 429 refusals; inspect text too. */
export function isMuseUsageLimitFailure(message: string | undefined): boolean {
  return message !== undefined && /\b429\b/.test(message) && /quota|usage limit/i.test(message);
}

const NAMED_RESET =
  /\bresets at (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))/i;

/** Resume only after all exhausted windows reset; use the latest future reset from quota, refusal, or usage. */
export function museUsageLimitResetAt(
  usage: MuseSubscriptionUsage | undefined,
  nowMs: number,
  refusal?: {
    readonly quota?: { readonly resetsAtMs: number } | undefined;
    readonly message?: string | undefined;
  },
): string | null {
  const named = refusal?.message?.match(NAMED_RESET)?.[1];
  const resets = [
    ...[usage?.window, usage?.weekly].map((window) =>
      window && window.usedPercent >= 100 ? window.resetsAtMs : undefined,
    ),
    refusal?.quota?.resetsAtMs,
    named === undefined ? undefined : Date.parse(named),
  ].filter(
    (ms): ms is number =>
      ms !== undefined && Number.isFinite(ms) && ms > nowMs && ms <= LATEST_DATE_MS,
  );
  return resets.length > 0 ? isoMillis(Math.max(...resets)) : null;
}
