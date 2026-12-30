import { makeWindow } from "@t3tools/shared/usageFormat";
import { mergeUsage } from "@t3tools/shared/usageMerge";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  USAGE_CONTRACT_VERSION,
  UsageDay,
  type UsageBucket,
  type UsageProviderKind,
} from "@t3tools/contracts/usage";
import type { EnvironmentUsageStatus } from "@t3tools/client-runtime/state/usage-selection";
import { describe, expect, it } from "vite-plus/test";

import {
  buildUsageOverview,
  selectUsageOverview,
  usageOverviewWindow,
  usagePaidAmount,
} from "./usageChartData";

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
  environmentId: EnvironmentId.make("test"),
  label: "Test",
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
      title: `Session ${index}`,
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

const date = "2026-12-01";
const window = makeWindow(7, new Date("2026-12-02T00:00:00Z"));
const reports = [
  status([
    ...Array.from({ length: 10 }, (_, index) => ({
      ...bucket(index % 2 === 0 ? "codex" : "claude", date, `p${index}`, 100 - index, 1),
      model: `model-${index}`,
    })),
    bucket("muse", date, undefined, 2, 1),
  ]),
];
const options = {
  environments: reports,
  environmentIds: null,
  hiddenProviders: new Set<UsageProviderKind>(),
  project: null,
  accounts: [],
  window,
  paid: false,
};
const selection = () => selectUsageOverview(options);
const overview = (groupBy: "project" | "model", merged = selection().merged) =>
  buildUsageOverview({ merged, groupBy, window, measure: "tokens" });

describe("usage overview", () => {
  it("ranks projects and models across providers", () => {
    for (const groupBy of ["project", "model"] as const) {
      const { chart } = overview(groupBy);
      expect(chart.series).toHaveLength(9);
      expect(chart.series.slice(0, 8).map(({ total }) => total)).toEqual([
        100, 99, 98, 97, 96, 95, 94, 93,
      ]);
      expect(chart.series[8]?.key).toBeNull();
      expect(chart.columnTotals.reduce((sum, total) => sum + total, 0)).toBe(957);
    }
    expect(
      new Set(
        overview("model")
          .chart.series.slice(0, 8)
          .map(({ provider }) => provider),
      ),
    ).toEqual(new Set(["codex", "claude"]));
  });

  it("expands Other into its members", () => {
    const { chart } = overview("project");
    expect(chart.rest.map(({ label }) => label)).toEqual(["Project p8", "Project p9", ""]);
    expect(chart.series[8]?.total).toBe(185);
    expect(overview("model").chart.rest.map(({ label }) => label)).toEqual([
      "model-8",
      "model-9",
      "muse-model",
    ]);
  });

  it("filters chart totals models and sessions by project", () => {
    const filtered = selectUsageOverview({ ...options, project: "project p0" });
    const data = overview("project", filtered.merged);
    expect(filtered.merged.totalTokens).toBe(100);
    expect(filtered.merged.costUsd).toBe(1);
    expect(filtered.merged.models.map(({ model }) => model)).toEqual(["model-0"]);
    expect(data.chart.series.map(({ total }) => total)).toEqual([100]);
    expect(data.sessions.map(({ session }) => session.title)).toEqual(["Session 0"]);
    expect(filtered.merged.projects).toEqual(selection().merged.projects);
  });

  it("lists No project with cost and tokens", () => {
    expect(selection().merged.projects.find(({ key }) => key === "")).toMatchObject({
      title: "",
      costUsd: 1,
      totalTokens: 2,
    });
    expect(selectUsageOverview({ ...options, project: "" }).merged.totalTokens).toBe(2);
  });

  it("keeps usage when session details are absent", () => {
    const report = reports[0]!;
    const { sessions: _sessions, ...summary } = report.summary!;
    const without = selectUsageOverview({ ...options, environments: [{ ...report, summary }] });
    const data = overview("project", without.merged);
    expect(data.sessions).toEqual([]);
    expect(data.chart.series).toEqual(overview("project").chart.series);
    expect(without.merged.sessions).toBe(selection().merged.sessions);
  });

  it("builds thirty ten-minute slots and selects the sessions in one slot", () => {
    const recent = usageOverviewWindow(0, new Date("2026-12-01T10:13:00Z"));
    expect(recent).toMatchObject({ slotMinutes: 10, resolution: "hour", includeSessions: true });
    const hourStart = "2026-12-01T10:10:00.000Z";
    const original = status([{ ...bucket("codex", date, "a", 9, 1), hourStart }]);
    const report = {
      ...original,
      summary: {
        ...original.summary!,
        sessions: [{ ...original.summary!.sessions![0]!, periods: [[hourStart, 9, 1] as const] }],
      },
    };
    const { merged } = selectUsageOverview({ ...options, window: recent, environments: [report] });
    const data = buildUsageOverview({
      merged,
      groupBy: "model",
      window: recent,
      measure: "tokens",
      period: hourStart,
    });
    expect(data.days).toHaveLength(30);
    expect(data.days[0]?.day).toBe("2026-12-01T05:20:00.000Z");
    expect(data.days[29]).toMatchObject({ day: hourStart, total: 9 });
    expect(data.sessions.map(({ tokens }) => tokens)).toEqual([9]);
  });

  it("allocates Paid before filtering and preserves unknown fees", () => {
    const environments = [
      status([
        bucket("codex", date, "a", 100, 75),
        bucket("codex", date, "b", 100, 25),
        bucket("muse", date, "b", 100, 10),
      ]),
    ];
    const paid = selectUsageOverview({
      ...options,
      environments,
      paid: true,
      project: "project a",
      now: Date.parse("2026-12-02"),
      accounts: [
        {
          driver: ProviderDriverKind.make("codex"),
          account: "test",
          periods: [{ currency: "EUR", amount: 40, from: date, until: "2026-12-02" }],
        },
        { driver: ProviderDriverKind.make("muse"), account: "test", periods: [] },
      ],
    });
    expect(usagePaidAmount(paid.merged.costUsd, ["codex"], paid.fees)).toBe(30);
    expect(usagePaidAmount(0, ["muse"], paid.fees)).toBeNull();
  });

  const legacyReport = status([bucket("codex", date, undefined, 125, 3)]);
  const { projects: _projects, sessions: _sessions, ...legacySummary } = legacyReport.summary!;
  const legacy = {
    ...legacyReport,
    summary: { ...legacySummary, contractVersion: USAGE_CONTRACT_VERSION - 1 },
  };

  it("preserves legacy summary totals", () => {
    const { merged } = selectUsageOverview({ ...options, environments: [legacy] });
    expect(merged).toMatchObject({ costUsd: 3, totalTokens: 125, sessionRows: [] });
    expect(overview("model", merged).chart.columnTotals).toContain(125);
  });

  it("keeps the previous chart totals for a legacy summary", () => {
    const merged = mergeUsage([legacy], USAGE_CONTRACT_VERSION);
    expect(merged).toMatchObject({ costUsd: 3, totalTokens: 125 });
    expect(merged.daily[0]).toMatchObject({ day: date, costUsd: 3, totalTokens: 125 });
  });
});
