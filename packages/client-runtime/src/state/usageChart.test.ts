import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  USAGE_CONTRACT_VERSION,
  UsageDay,
  type UsageBucket,
  type UsageProviderKind,
} from "@t3tools/contracts/usage";
import { mergeUsage } from "@t3tools/shared/usageMerge";
import { describe, expect, it } from "vite-plus/test";

import { assignUsageColors, buildUsageChart, usageSessionsIn } from "./usageChart.ts";
import { collectAccountFees, providerFees, withPaidCosts } from "./usagePaid.ts";
import type { EnvironmentUsageStatus } from "./usageSelection.ts";

const bucket = (
  provider: UsageProviderKind,
  day: string,
  project: string | undefined,
  tokens: number,
  costUsd: number,
): UsageBucket => ({
  day: UsageDay.make(day),
  provider,
  model: `${provider}-model`,
  ...(project === undefined ? {} : { project }),
  totals: {
    uncachedInputTokens: tokens,
    cachedInputTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
  },
  costUsd,
  cacheSavingsUsd: 0,
  costSource: costUsd === 0 ? "unpriced" : "modelPriced",
  records: 1,
  unpricedRecords: costUsd === 0 ? 1 : 0,
  unpricedTokens: costUsd === 0 ? tokens : 0,
  sessions: 1,
});

const status = (buckets: readonly UsageBucket[]): EnvironmentUsageStatus => ({
  environmentId: EnvironmentId.make("home"),
  label: "home",
  pinned: false,
  isPending: false,
  canReadDiagnostics: true,
  accessRequests: [],
  isConnected: true,
  error: null,
  summary: {
    contractVersion: USAGE_CONTRACT_VERSION,
    readAt: "2026-12-10T00:00:00Z",
    timeZone: "UTC",
    sinceDay: UsageDay.make("2026-12-01"),
    untilDay: UsageDay.make("2026-12-10"),
    buckets,
    projects: [...new Set(buckets.flatMap(({ project }) => project ?? []))].map((key) => ({
      key,
      title: `Project ${key}`,
    })),
    sessions: buckets.map((entry, index) => ({
      provider: entry.provider,
      model: entry.model,
      ...(entry.project === undefined ? {} : { project: entry.project }),
      sessionId: `s${index}`,
      sessions: 1,
      periods: [[entry.day, entry.totals.uncachedInputTokens, entry.costUsd] as const],
    })),
    sources: [...new Set(buckets.map(({ provider }) => provider))].map((provider) => ({
      fingerprint: { hostId: "h", provider, resolvedHomePath: `/${provider}`, volumeId: "1" },
      status: "ok" as const,
      scannedFiles: 1,
      skippedFiles: 0,
      malformedRecords: 0,
      distinctSessions: 1,
      message: null,
    })),
    pricing: { status: "fresh", source: "test", fetchedAt: null, knownModels: 1 },
    scanDurationMs: 0,
  },
});

const merge = (statuses: readonly EnvironmentUsageStatus[]) =>
  mergeUsage(
    statuses.map(({ environmentId, label, summary }) => ({
      environmentId,
      label,
      summary: summary!,
    })),
    USAGE_CONTRACT_VERSION,
  );

describe("buildUsageChart", () => {
  const merged = merge([
    status([
      ...Array.from({ length: 11 }, (_, index) =>
        bucket("claude", "2026-12-01", `p${index}`, 100 - index, 1),
      ),
      bucket("codex", "2026-12-02", undefined, 5_000, 1),
    ]),
  ]);
  const chart = (groupBy: "project" | "model", slots = {}) =>
    buildUsageChart({
      merged,
      periods: ["2026-12-01", "2026-12-02"],
      hourly: false,
      groupBy,
      measure: "tokens",
      slots,
    });

  it("colours eight projects and puts the rest, with work outside projects, in one block", () => {
    const { series, rest, columnTotals } = chart("project");
    expect(series.map(({ key }) => key)).toEqual([
      ...Array.from({ length: 8 }, (_, index) => `project p${index}`),
      null,
    ]);
    expect(rest.map(({ key }) => key)).toEqual(["", "project p8", "project p9", "project p10"]);
    expect(columnTotals.reduce((sum, value) => sum + value, 0)).toBe(merged.totalTokens);
  });

  it("stacks models the same way", () => {
    expect(chart("model").series.map(({ label, total }) => [label, total])).toEqual([
      ["codex-model", 5_000],
      ["claude-model", 1_045],
    ]);
  });

  it("keeps a colour when the ranking changes and never gives one to two", () => {
    const first = assignUsageColors({}, ["a", "b", "c"]);
    const second = assignUsageColors(first, ["d", "c", "b"]);
    expect(second.b).toBe(first.b);
    expect(second.c).toBe(first.c);
    expect(new Set(["d", "c", "b"].map((key) => second[key])).size).toBe(3);
    const back = assignUsageColors(second, ["a", "d", "b"]);
    expect(new Set(["a", "d", "b"].map((key) => back[key])).size).toBe(3);
  });

  it("lists the sessions of one column", () => {
    const [largest] = usageSessionsIn(merged.sessionRows, "tokens", new Set(["2026-12-01"]));
    expect(largest?.tokens).toBe(100);
    expect(usageSessionsIn(merged.sessionRows, "tokens")[0]?.tokens).toBe(5_000);
  });
});

describe("paid costs", () => {
  const window = { startMs: Date.parse("2026-12-01"), endMs: Date.parse("2026-12-11") };
  const fees = (periods: Parameters<typeof collectAccountFees>[0]) =>
    providerFees(
      collectAccountFees(periods),
      (driver) => (driver === "claudeAgent" ? "claude" : (driver as UsageProviderKind)),
      window,
      "EUR",
    );
  const account = (id: string, amount: number, from: string, until?: string) => ({
    account: id,
    driver: ProviderDriverKind.make("codex"),
    periods: [{ amount, currency: "EUR", from, ...(until === undefined ? {} : { until }) }],
  });

  it("counts an account two servers report once and only the days shown", () => {
    const codex = account("a", 300, "2026-12-06", "2027-01-05");
    const paid = fees([
      { checkedAt: "2026-12-10T00:00:00Z", fees: [codex] },
      { checkedAt: "2026-12-09T00:00:00Z", fees: [codex] },
    ]);
    // Five of thirty days fall into the window.
    expect(paid.get("codex")).toEqual({ amount: 50, complete: true });
  });

  // state:svc.host=same-host,other-host
  it("keeps the complete ledger when a newer server reports partial periods", () => {
    const complete = {
      account: "a",
      driver: ProviderDriverKind.make("codex"),
      periods: [
        { amount: 150, currency: "EUR", from: "2026-12-01", until: "2026-12-16" },
        { amount: 150, currency: "EUR", from: "2026-12-16", until: "2027-01-01" },
      ],
    };
    const partial = {
      account: "a",
      driver: ProviderDriverKind.make("codex"),
      periods: [{ amount: 150, currency: "EUR", from: "2026-12-01", until: "2026-12-16" }],
    };
    const wide = { startMs: Date.parse("2026-12-01"), endMs: Date.parse("2027-01-01") };
    const total = (sources: Parameters<typeof collectAccountFees>[0]) =>
      providerFees(
        collectAccountFees(sources),
        (driver) => driver as UsageProviderKind,
        wide,
        "EUR",
      );
    // Partial-ledger host answered newest; its single period must not replace the complete one.
    expect(
      total([
        { checkedAt: "2026-12-09T00:00:00Z", fees: [complete] },
        { checkedAt: "2026-12-10T00:00:00Z", fees: [partial] },
      ]).get("codex"),
    ).toEqual({ amount: 300, complete: true });
    expect(
      total([
        { checkedAt: "2026-12-10T00:00:00Z", fees: [partial] },
        { checkedAt: "2026-12-09T00:00:00Z", fees: [complete] },
      ]).get("codex"),
    ).toEqual({ amount: 300, complete: true });
  });

  it("splits the whole fee over the usage, models without a price included", () => {
    const usage = [
      status([
        bucket("codex", "2026-12-01", "a", 100, 30),
        bucket("codex", "2026-12-02", "b", 100, 0),
        bucket("muse", "2026-12-02", "b", 100, 9),
      ]),
    ];
    const paid = withPaidCosts(
      usage,
      merge(usage),
      fees([{ checkedAt: "2026-12-10T00:00:00Z", fees: [account("a", 365, "2026-12-01")] }]),
    );
    const merged = merge(paid);
    expect(merged.costUsd).toBeCloseTo((365 * 10) / (365 / 12), 6);
    const cost = (rows: readonly { readonly costUsd: number }[]) =>
      rows.reduce((sum, row) => sum + row.costUsd, 0);
    expect(cost(usageSessionsIn(merged.sessionRows, "cost"))).toBeCloseTo(merged.costUsd, 6);
    expect(merged.projects.find(({ key }) => key === "project a")?.costUsd).toBeCloseTo(
      merged.costUsd / 2,
      6,
    );
    // Muse has no known fee, so its usage shows as unpriced rather than free.
    expect(merged.models.find(({ provider }) => provider === "muse")?.unpricedRecords).toBe(1);
  });

  it("says when a provider's fee is incomplete", () => {
    const unknown = { account: "b", driver: ProviderDriverKind.make("codex"), periods: [] };
    expect(
      fees([{ checkedAt: "2026-12-10T00:00:00Z", fees: [unknown] }]).get("codex")?.complete,
    ).toBe(false);
  });
});
