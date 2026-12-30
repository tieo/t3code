import type { AccountFees, UsageLimitSourceSnapshot } from "@t3tools/contracts/providerUsageLimits";
import { UsageProviderKind, type UsageSummaryInput } from "@t3tools/contracts/usage";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { MergedUsage } from "@t3tools/shared/usageMerge";

import {
  mergeAnsweredUsage,
  selectEnvironmentUsage,
  type EnvironmentUsageStatus,
} from "./usageSelection.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
/** A running period without an end renews monthly. */
const OPEN_PERIOD_DAYS = 365 / 12;

/**
 * Every paid account once, from the most complete answer any server reports.
 * Partial ledgers make newest-wins drop complete periods; never merge periods
 * across snapshots, overlapping partitions would double-count in providerFees.
 */
export function collectAccountFees(
  sources: Iterable<Pick<UsageLimitSourceSnapshot, "checkedAt" | "fees">>,
): readonly AccountFees[] {
  const score = (account: AccountFees): readonly [number, number] => [
    account.periods.length,
    account.periods.reduce((sum, period) => sum + period.amount, 0),
  ];
  const best = new Map<
    string,
    {
      readonly checkedAt: number;
      readonly fees: AccountFees;
      readonly score: readonly [number, number];
    }
  >();
  for (const { checkedAt, fees } of sources) {
    const at = Date.parse(checkedAt) || 0;
    for (const account of fees ?? []) {
      const key = `${account.driver}\u0000${account.account}`;
      const held = best.get(key);
      const next = score(account);
      if (
        held === undefined ||
        next[0] > held.score[0] ||
        (next[0] === held.score[0] &&
          (next[1] > held.score[1] || (next[1] === held.score[1] && held.checkedAt < at)))
      )
        best.set(key, { checkedAt: at, fees: account, score: next });
    }
  }
  return [...best.values()].map(({ fees }) => fees);
}

/** Usage names Claude Code by its model family, drivers by the agent. */
export function usageProviderOfDriver(driver: string): UsageProviderKind | undefined {
  if (driver === "claudeAgent") return "claude";
  return UsageProviderKind.literals.find((provider) => provider === driver);
}

export interface ProviderFee {
  readonly amount: number;
  /** False when an account of the provider is paid but its fee is not known. */
  readonly complete: boolean;
}

/** The part of each provider's plan fees that falls into `[startMs, endMs)`, in one currency. */
export function providerFees(
  accounts: readonly AccountFees[],
  providerOf: (driver: string) => UsageProviderKind | undefined,
  window: { readonly startMs: number; readonly endMs: number },
  currency: string,
): ReadonlyMap<UsageProviderKind, ProviderFee> {
  const fees = new Map<UsageProviderKind, { amount: number; complete: boolean }>();
  for (const account of accounts) {
    const provider = providerOf(account.driver);
    if (provider === undefined) continue;
    const fee = fees.get(provider) ?? { amount: 0, complete: true };
    if (account.periods.length === 0) fee.complete = false;
    for (const period of account.periods) {
      const from = Date.parse(period.from);
      const until =
        period.until === undefined ? from + OPEN_PERIOD_DAYS * DAY_MS : Date.parse(period.until);
      if (!(until > from)) {
        fee.complete = false;
        continue;
      }
      // An open period goes on at the same daily price until it is closed.
      const end = period.until === undefined ? window.endMs : Math.min(until, window.endMs);
      const shown = end - Math.max(from, window.startMs);
      if (shown <= 0) continue;
      if (period.currency !== currency) {
        fee.complete = false;
        continue;
      }
      fee.amount += (period.amount * shown) / (until - from);
    }
    fees.set(provider, fee);
  }
  return fees;
}

/**
 * Replaces API value by the share of the plan fee: a provider's whole fee, split over everything it
 * did in the window. A provider without a known fee keeps its tokens and counts as unpriced.
 */
export function withPaidCosts(
  environments: readonly EnvironmentUsageStatus[],
  /** All usage in the window, before any project or provider is filtered out. */
  everything: Pick<MergedUsage, "providers" | "models">,
  fees: ReadonlyMap<UsageProviderKind, ProviderFee>,
): readonly EnvironmentUsageStatus[] {
  const unpricedTokens = new Map<UsageProviderKind, number>();
  for (const model of everything.models) {
    unpricedTokens.set(
      model.provider,
      (unpricedTokens.get(model.provider) ?? 0) + model.unpricedTokens,
    );
  }
  const rates = new Map(
    everything.providers.flatMap(({ provider, costUsd, totalTokens }) => {
      const fee = fees.get(provider);
      if (fee === undefined || totalTokens === 0) return [];
      const unpriced = unpricedTokens.get(provider) ?? 0;
      // Tokens of a model without a price weigh as much as the provider's average token.
      const perToken =
        costUsd > 0 && totalTokens > unpriced ? costUsd / (totalTokens - unpriced) : 1;
      const weight = costUsd + unpriced * perToken;
      return [[provider, { perCost: weight > 0 ? fee.amount / weight : 0, perToken }] as const];
    }),
  );
  return environments.map((environment) => {
    const { summary } = environment;
    if (summary === null) return environment;
    return {
      ...environment,
      summary: {
        ...summary,
        buckets: summary.buckets.map(({ categoryCostUsd: _categories, ...bucket }) => {
          const rate = rates.get(bucket.provider);
          const { totals } = bucket;
          const tokens =
            totals.uncachedInputTokens +
            totals.cachedInputTokens +
            totals.cacheCreationTokens +
            totals.outputTokens;
          const unpriced =
            bucket.unpricedTokens ??
            (bucket.records > 0 ? (tokens * bucket.unpricedRecords) / bucket.records : 0);
          return {
            ...bucket,
            costUsd:
              rate === undefined ? 0 : (bucket.costUsd + unpriced * rate.perToken) * rate.perCost,
            cacheSavingsUsd: 0,
            fastCostUsd: 0,
            ultrafastCostUsd: 0,
            speedPremiumUsd: 0,
            unpricedRecords: rate === undefined ? bucket.records : 0,
            unpricedTokens: rate === undefined ? tokens : 0,
          };
        }),
        ...(summary.sessions === undefined
          ? {}
          : {
              sessions: summary.sessions.map((session) => {
                const rate = rates.get(session.provider);
                return {
                  ...session,
                  periods: session.periods.map(([period, tokens, costUsd]) => {
                    if (rate === undefined) return [period, tokens, 0] as const;
                    // A session row is one model's, so without any cost the model has no price.
                    const value = costUsd > 0 ? costUsd : tokens * rate.perToken;
                    return [period, tokens, value * rate.perCost] as const;
                  }),
                };
              }),
            }),
      },
    };
  });
}

export function selectUsageOverview(input: {
  readonly environments: readonly EnvironmentUsageStatus[];
  readonly environmentIds: ReadonlySet<EnvironmentId> | null;
  readonly hiddenProviders: ReadonlySet<UsageProviderKind>;
  readonly project: string | null;
  readonly paid: boolean;
  readonly accounts: readonly AccountFees[];
  readonly window: UsageSummaryInput | null;
  readonly now?: number;
}) {
  const { window } = input;
  const fees =
    input.paid && window !== null
      ? providerFees(
          input.accounts,
          usageProviderOfDriver,
          {
            startMs: Date.parse(window.sinceTime ?? `${window.sinceDay}T00:00:00Z`),
            endMs: Math.min(
              // oxlint-disable-next-line effecttsgo/global-date -- Fees run up to the viewer's present; no Effect runtime here.
              input.now ?? Date.now(),
              window.untilTime === undefined
                ? Date.parse(`${window.untilDay}T00:00:00Z`) + DAY_MS
                : Date.parse(window.untilTime),
            ),
          },
          "EUR",
        )
      : null;
  const environments =
    fees === null
      ? input.environments
      : withPaidCosts(input.environments, mergeAnsweredUsage(input.environments), fees);
  const selection = selectEnvironmentUsage(
    environments,
    input.environmentIds,
    input.hiddenProviders,
    input.project === null ? undefined : { projects: new Set([input.project]) },
  );
  return { ...selection, fees };
}

export function usagePaidAmount(
  value: number,
  providers: readonly UsageProviderKind[],
  fees: ReadonlyMap<UsageProviderKind, ProviderFee> | null,
): number | null {
  return fees !== null && providers.some((provider) => fees.get(provider)?.complete !== true)
    ? null
    : value;
}
