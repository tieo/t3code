import { T, useGT, useLocale, useMessages, Var, plural, part } from "gt-react";
import { formatPercent, formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import { isModelCostUnknown, type ModelTotals } from "@t3tools/shared/usageMerge";

import {
  mergeAnsweredUsage,
  type EnvironmentUsageStatus,
} from "@t3tools/client-runtime/state/usage-selection";
import { buildUsageChart, type UsageMeasure } from "@t3tools/client-runtime/state/usage-chart";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { UsageChart, type UsageChartColumn } from "./UsageChart";
import { UsageShareBar } from "./UsageShareBar";
import {
  cacheHitRate,
  costPerMillionTokens,
  costTypeSegments,
  speedCostSegments,
  tokenTypeSegments,
} from "./usageBreakdown";
import { PROVIDER_PRESENTATION } from "./usageProviders";
import type { RequestTimingStat } from "@t3tools/contracts/usage";

export interface UsageChartWindow {
  readonly columns: readonly UsageChartColumn[];
  readonly hourly: boolean;
}

export function UsageModelDialog({
  model,
  environments,
  metric,
  chartWindow,
  formatCost,
  onSetPrice,
  onClose,
}: {
  readonly model: ModelTotals;
  readonly environments: readonly EnvironmentUsageStatus[];
  readonly metric: UsageMeasure;
  readonly chartWindow: UsageChartWindow;
  /** API prices in dollars, or the paid share in euros. */
  readonly formatCost: (value: number) => string;
  readonly onSetPrice: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const usage = mergeAnsweredUsage(
    environments,
    (bucket) => bucket.provider === model.provider && bucket.model === model.model,
  );
  const presentation = PROVIDER_PRESENTATION[model.provider];
  const costUnknown = isModelCostUnknown(model);
  const measure = costUnknown ? "tokens" : metric;
  const chart = buildUsageChart({
    merged: usage,
    periods: chartWindow.columns.map(({ key }) => key),
    hourly: chartWindow.hourly,
    groupBy: "model",
    measure,
    slots: {},
  });
  const hitRate = cacheHitRate(model);
  const perMillion = costPerMillionTokens(model);
  const stats = [
    { label: gt`Cost`, value: costUnknown ? gt`Unpriced` : formatCost(model.costUsd) },
    { label: gt`Tokens`, value: formatTokens(model.totalTokens, locale) },
    model.tokens.reasoningTokens > 0
      ? {
          label: gt`Reasoning`,
          value: formatTokens(model.tokens.reasoningTokens, locale),
        }
      : null,
    perMillion === null ? null : { label: gt`Per 1M tokens`, value: formatCost(perMillion) },
    hitRate === null
      ? null
      : { label: gt`Cache hit`, value: formatPercent(hitRate, undefined, locale) },
    model.sessions > 0
      ? {
          label: gt`Records / sessions`,
          value: `${Math.round(model.records).toLocaleString(locale)} / ${Math.round(model.sessions).toLocaleString(locale)}`,
        }
      : { label: gt`Records`, value: Math.round(model.records).toLocaleString(locale) },
  ].filter((stat) => stat !== null);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-3xl">
        <DialogHeader>
          <div className="flex items-center gap-2">
            <ProviderInstanceIcon
              driverKind={presentation.driverKind}
              displayName={presentation.label}
              iconClassName="size-5"
            />
            <DialogTitle>{model.model}</DialogTitle>
          </div>
          <DialogDescription>
            {presentation.label}
            {costUnknown
              ? ""
              : ` · ${gt`${{ share: formatPercent(model.costShare, undefined, locale) }} of cost`}`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-8">
            <dl className="grid grid-cols-2 gap-x-6 gap-y-4 sm:grid-cols-4">
              {stats.map((stat) => (
                <div key={stat.label} className="flex min-w-0 flex-col gap-0.5">
                  <dt className="text-xs text-muted-foreground">{stat.label}</dt>
                  <dd className="text-2xl font-semibold text-foreground">{stat.value}</dd>
                </div>
              ))}
            </dl>

            <ModelRequestTimingStats model={model} environments={environments} />

            {/* Unpriced cost is unknown, not zero, so its trend shows tokens. */}
            <UsageChart
              columns={chartWindow.columns}
              series={chart.series}
              format={(value) =>
                measure === "tokens" ? formatTokens(value, locale) : formatCost(value)
              }
              minStep={measure === "tokens" ? 1 : 0.01}
            />

            <div className="grid gap-x-10 gap-y-8 sm:grid-cols-2">
              {costUnknown ? null : (
                <UsageShareBar
                  label={gt`Cost by type`}
                  segments={costTypeSegments(usage.categoryCost)}
                  format={formatCost}
                />
              )}
              <UsageShareBar
                label={gt`Tokens by type`}
                segments={tokenTypeSegments(model.tokens)}
                format={(value) => formatTokens(value, locale)}
              />
              {usage.speedCost.fast + usage.speedCost.ultrafast > 0 ? (
                <UsageShareBar
                  label={gt`Cost by speed`}
                  segments={speedCostSegments(usage.speedCost)}
                  format={formatCost}
                  aside={<SpeedPremium premiumUsd={usage.speedCost.premium} />}
                />
              ) : null}
            </div>
          </div>
        </DialogPanel>
        {model.unpricedTokens > 0 ? (
          <DialogFooter variant="bare" className="items-center sm:justify-between">
            <span className="text-xs text-muted-foreground sm:flex-1">
              {gt`${plural(
                { n: Math.round(model.unpricedTokens) },
                {
                  one: part`${{ tokens: formatTokens(model.unpricedTokens, locale) }} token has no known price`,
                  other: part`${{ tokens: formatTokens(model.unpricedTokens, locale) }} tokens have no known price`,
                },
              )}`}
            </span>
            <Button onClick={onSetPrice}>
              <T>Set price</T>
            </Button>
          </DialogFooter>
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

export function SpeedPremium({ premiumUsd }: { readonly premiumUsd: number }) {
  const locale = useLocale();
  return (
    <span className="text-xs text-muted-foreground">
      <T>
        Premium{" "}
        <span className="text-foreground tabular-nums">
          <Var>{formatUsd(premiumUsd, locale)}</Var>
        </span>
      </T>
    </span>
  );
}

const TIMING_FRACTION_DIGITS = { maximumFractionDigits: 1 } as const;

function formatStartup(ms: number, locale: string): string {
  return ms < 1000
    ? `${Math.round(ms).toLocaleString(locale)} ms`
    : `${(ms / 1000).toLocaleString(locale, TIMING_FRACTION_DIGITS)} s`;
}

/** Startup time and tokens per second over the model's latest completed turns, from one environment. */
function ModelRequestTimingStats({
  model,
  environments,
}: {
  readonly model: ModelTotals;
  readonly environments: readonly EnvironmentUsageStatus[];
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const source = environments.find((env) => env.isConnected && env.canReadDiagnostics);
  const { data } = useEnvironmentQuery(
    source === undefined
      ? null
      : serverEnvironment.requestTiming({ environmentId: source.environmentId, input: {} }),
    m,
  );
  const driver = PROVIDER_PRESENTATION[model.provider].driverKind;
  const timing = data?.models.find(
    (entry) => entry.driver === driver && entry.model === model.model,
  );
  if (timing === undefined || timing.turns === 0) return null;

  const row = (stat: RequestTimingStat | null, format: (value: number) => string) =>
    stat === null
      ? { value: gt`Unknown`, detail: null }
      : {
          value: format(stat.median),
          detail: gt`90% under ${{ value: format(stat.p90) }}`,
        };
  const startup = row(timing.startupMs, (value) => formatStartup(value, locale));
  const speed = row(
    timing.tokensPerSecond,
    (value) => gt`${{ rate: Math.round(value).toLocaleString(locale) }} tokens/s`,
  );
  const stats = [
    { label: gt`Startup time`, ...startup },
    { label: gt`Speed`, ...speed },
  ];

  return (
    <dl className="grid grid-cols-2 gap-x-6 gap-y-4 sm:grid-cols-4" data-model-request-timing>
      {stats.map((stat) => (
        <div key={stat.label} className="flex min-w-0 flex-col gap-0.5">
          <dt className="text-xs text-muted-foreground">{stat.label}</dt>
          <dd className="text-2xl font-semibold text-foreground">{stat.value}</dd>
          {stat.detail === null ? null : (
            <dd className="text-xs text-muted-foreground">{stat.detail}</dd>
          )}
        </div>
      ))}
    </dl>
  );
}
