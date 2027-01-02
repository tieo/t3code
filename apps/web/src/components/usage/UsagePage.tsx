import { ChatGptUsageButton } from "../settings/ChatGptUsageButton";
import { usesChatGptSharing } from "@t3tools/shared/usageLimits";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import { useAtomValue } from "@effect/atom-react";
import type { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import * as Atom from "effect/reactivity/Atom";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  USAGE_CONTRACT_VERSION,
  type UsageProviderKind,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";
import {
  CircleAlertIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  SlidersHorizontalIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import { T, useGT, useLocale, useMessages, plural, part } from "gt-react";
import { Fragment, useEffect, useEffectEvent, useRef, useState } from "react";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { squashCause } from "@t3tools/client-runtime/errors";
import { environmentIdsKey, refreshUsageLimits } from "@t3tools/client-runtime/state/usage";
import {
  updatingProvidersLabel,
  usageEnvironmentProgress,
  usageLoadingState,
} from "@t3tools/client-runtime/state/usage-progress";

import {
  isCompatibleUsageContractVersion,
  isModelCostUnknown,
  NO_PROJECT_KEY,
  type DailyTotals,
  type HourlyTotals,
  type MergedUsage,
  type ProjectTotals,
} from "@t3tools/shared/usageMerge";

import type { ProviderFee } from "@t3tools/client-runtime/state/usage-paid";
import {
  buildUsageChart,
  USAGE_SERIES_LIMIT,
  usageSessionsIn,
  type UsageColorSlots,
  type UsageGroup,
  type UsageGrouping,
  type UsageMeasure,
  type UsageSeries,
  type UsageSessionTotals,
} from "@t3tools/client-runtime/state/usage-chart";
import { cn } from "../../lib/utils";
import {
  handleHighlightedPinKeyDown,
  isPinnedSectionBoundary,
  useSetEnvironmentPinned,
} from "../../hooks/useEnvironmentPin";
import { useOrderWhileOpen } from "../../hooks/useOrderWhileOpen";
import { usePrimarySettings } from "../../hooks/useSettings";
import { resolveHour12 } from "../../timestampFormat";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentPresentations } from "../../state/presentation";
import { primaryServerKeybindingsAtom, serverEnvironment } from "../../state/server";
import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { isModelPickerOpen } from "../../modelPickerVisibility";
import { shortcutLabelForCommand } from "../../keybindings";
import type { EnvironmentUsageStatus } from "@t3tools/client-runtime/state/usage-selection";
import { useUsage } from "../../state/usage";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  enumerateDays,
  enumerateHourStarts,
  formatCount,
  formatDateTimeShort,
  formatDayShort,
  formatEur,
  formatSlotShort,
  formatHourShort,
  formatPercent,
  formatTokens,
  formatUsd,
  makeRecentWindow,
  makeWindow,
} from "@t3tools/shared/usageFormat";
import {
  formatUsageContractMismatch,
  formatCacheSavings,
  usageSourceMessages,
} from "@t3tools/shared/usageFormatCopy";
import { Button, InlineButton } from "../ui/button";
import { ProjectPinButton } from "../ProjectPinButton";
import {
  Menu,
  MenuCheckboxItem,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { AppRouteModal, AppRouteModalClose } from "../AppRouteModal";
import { Skeleton } from "../ui/skeleton";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import type { UsageAccessPrompt } from "@t3tools/client-runtime/state/usage-access";
import { UsageAccessQuestion } from "./UsageAccessDialog";
import { UsageLimitsSection } from "./UsageLimits";
import { UsagePriceOverrides } from "./UsagePriceOverrides";
import { ProviderMark } from "./ProviderMark";
import { UsageChart, usageSeriesColor, type UsageChartColumn } from "./UsageChart";
import { SessionTitle, UsageSessionList } from "./UsageSessions";
import { SpeedPremium, UsageModelDialog } from "./UsageModelDialog";
import { UsageShareBar } from "./UsageShareBar";
import {
  breakdownHourLabel,
  cacheHitRate,
  costTypeSegments,
  modelShare,
  sortModelsByTokens,
  speedCostSegments,
  tokenTypeSegments,
} from "./usageBreakdown";
import {
  METRIC_OPTIONS,
  RECENT_WINDOW_DAYS,
  WINDOW_OPTIONS,
  resolveUsageShortcut,
  type UsageMetric,
} from "./usageShortcuts";
import {
  PROVIDER_ORDER,
  PROVIDER_PRESENTATION,
  providersWithUsage,
  rankProvidersByMetric,
} from "./usageProviders";
import {
  readUsagePagePreferences,
  saveUsagePagePreferences,
  type UsagePagePreferences,
} from "./usagePagePreferences";

function isUsageMetric(value: string | null | undefined): value is UsageMetric {
  return METRIC_OPTIONS.some((option) => option.value === value);
}

function isUsageWindowDays(value: number): value is UsagePagePreferences["windowDays"] {
  return WINDOW_OPTIONS.some((option) => option.days === value);
}

const windowFor = (days: number): UsageSummaryInput => ({
  ...(days === RECENT_WINDOW_DAYS
    ? makeRecentWindow()
    : makeWindow(days, undefined, days === 1 ? "hour" : "day")),
  includeSessions: true,
});

const providerLabel = (provider: UsageProviderKind) => PROVIDER_PRESENTATION[provider].label;

function usageLoading(
  showingKept: boolean,
  selectedEnvironments: Parameters<typeof usageLoadingState>[0],
  refreshingUsage: boolean,
  hiddenProviders: ReadonlySet<UsageProviderKind>,
) {
  if (showingKept) {
    return { partial: true, everyProvider: true, providers: new Set<UsageProviderKind>() };
  }
  const state = usageLoadingState(selectedEnvironments, refreshingUsage);
  const providers = new Set([...state.providers].filter((p) => !hiddenProviders.has(p)));
  return {
    partial: state.everyProvider || providers.size > 0,
    everyProvider: state.everyProvider,
    providers,
  };
}

/** Keep dialog selection outside UsagePage so opening/closing rerenders only its host. */
const selectedUsageModelKeyAtom = Atom.make<string | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("usage:selected-model-key"),
);

function selectUsageModel(key: string | null): void {
  appAtomRegistry.set(selectedUsageModelKeyAtom, key);
}

function UsageModelDialogHost({
  models,
  onSetPrice,
  ...dialogProps
}: Omit<Parameters<typeof UsageModelDialog>[0], "model" | "onSetPrice" | "onClose"> & {
  readonly models: MergedUsage["models"];
  readonly onSetPrice: (model: string) => void;
}) {
  const selectedKey = useAtomValue(selectedUsageModelKeyAtom);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the shared selected-model atom on unmount
  useEffect(() => () => selectUsageModel(null), []);
  const model =
    selectedKey === null
      ? undefined
      : models.find((candidate) => `${candidate.provider}:${candidate.model}` === selectedKey);
  if (model === undefined) return null;
  return (
    <UsageModelDialog
      {...dialogProps}
      model={model}
      onSetPrice={() => {
        selectUsageModel(null);
        onSetPrice(model.model);
      }}
      onClose={() => selectUsageModel(null)}
    />
  );
}

export function UsagePage() {
  const [preferences, setPreferences] = useState(readUsagePagePreferences);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const hour12 = usePrimarySettings((settings) => resolveHour12(settings.timestampFormat));
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const shortcutTitle = (
    option: (typeof METRIC_OPTIONS)[number] | (typeof WINDOW_OPTIONS)[number],
  ) => {
    const shortcut = shortcutLabelForCommand(keybindings, option.command, {
      context: { usagePageOpen: true },
    });
    return shortcut ? gt`${{ label: m(option.label) }} (${{ shortcut }})` : m(option.label);
  };
  const [windowSelection, setWindowSelection] = useState(() => ({
    days: preferences.windowDays,
    window: windowFor(preferences.windowDays),
  }));
  const metric = preferences.metric;
  const showingLimits = metric === "limits";
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [limitsNow, setLimitsNow] = useState(() => Date.now());
  const refreshingRef = useRef(false);
  const modalActionsRef = useRef<DialogPrimitive.Root.Actions | null>(null);
  const [priceDialog, setPriceDialog] = useState<{ readonly model?: string } | null>(null);
  const [selectedEnvironmentIds, setSelectedEnvironmentIds] =
    useState<ReadonlySet<EnvironmentId> | null>(null);
  const hiddenProviders = new Set(preferences.hiddenProviders);
  const { days: windowDays, window } = windowSelection;
  const [selectedProjects, setSelectedProjects] = useState<ReadonlySet<string>>(new Set());
  const paid = metric === "paid";
  const {
    merged: answeredUsage,
    environments,
    selectedEnvironments,
    shown,
    isPartial,
    refresh,
    fees,
  } = useUsage(window, selectedEnvironmentIds, hiddenProviders, selectedProjects, paid);
  const formatCost = (value: number) =>
    paid ? formatEur(value, locale) : formatUsd(value, locale);
  const merged = shown?.merged ?? answeredUsage;
  const shownWindow = shown?.window ?? window;
  const shownHourly = shownWindow.resolution === "hour";
  const refreshingUsage = isRefreshing && !showingLimits;
  const showingKept = shown !== null && shown.window !== window;
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const presentationsWithProviders = useAtomValue(
    environmentPresentations.presentationsWithProvidersAtom,
  );
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });

  const accessPrompts: UsageAccessPrompt[] = selectedEnvironments.flatMap((environment) =>
    environment.accessRequests.map((request) => ({
      environmentId: environment.environmentId,
      environmentLabel: environment.label,
      instanceId: request.instanceId,
      driver: request.driver,
    })),
  );

  const canReadDiagnostics = selectedEnvironments.some(
    (environment) => environment.canReadDiagnostics,
  );

  const updatePreferences = (patch: Partial<UsagePagePreferences>) => {
    const nextPreferences = { ...preferences, ...patch };
    setPreferences(nextPreferences);
    saveUsagePagePreferences(nextPreferences);
  };
  const selectWindow = (days: number) => {
    if (!isUsageWindowDays(days)) return;
    updatePreferences({ windowDays: days });
    setWindowSelection({
      days,
      window: windowFor(days),
    });
  };
  const selectMetric = (nextMetric: UsageMetric) => {
    if (nextMetric === "limits") setLimitsNow(Date.now());
    updatePreferences({ metric: nextMetric });
  };
  const refreshLimits = (automatic = false) =>
    // Settled so the timestamp still advances when a refresh throws.
    settlePromise(() =>
      Promise.all(
        Array.from(presentations, ([environmentId, presentation]) => {
          if (selectedEnvironmentIds !== null && !selectedEnvironmentIds.has(environmentId)) return;
          if (presentation.connection.phase === "connected" && presentation.serverConfig !== null) {
            return refreshUsageLimits(
              environmentId,
              () =>
                refreshProviders({
                  environmentId,
                  input: { limitsOnly: true, fresh: !automatic },
                }),
              automatic,
            );
          }
        }),
      ),
    ).then((result) => {
      setLimitsNow(Date.now());
      if (!AsyncResult.isSuccess(result)) throw squashCause(result.cause);
    });
  const onUsageKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (
      event.defaultPrevented ||
      event.repeat ||
      event.isComposing ||
      isCommandPaletteOpen() ||
      isModelPickerOpen()
    )
      return;

    const command = resolveUsageShortcut(event, keybindings);
    if (command === "usage.open") {
      event.preventDefault();
      event.stopPropagation();
      modalActionsRef.current?.close();
      return;
    }
    const metricOption = METRIC_OPTIONS.find((option) => option.command === command);
    const periodOption = WINDOW_OPTIONS.find((option) => option.command === command);
    if (!metricOption && !periodOption) return;

    event.preventDefault();
    event.stopPropagation();
    if (metricOption) selectMetric(metricOption.value);
    if (periodOption && !showingLimits) selectWindow(periodOption.days);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window capture keydown listener for usage metric, period, and close shortcuts
  useEffect(() => {
    globalThis.window.addEventListener("keydown", onUsageKeyDown, true);
    return () => globalThis.window.removeEventListener("keydown", onUsageKeyDown, true);
  }, []);

  const refreshWindow = () => {
    if (refreshingRef.current) return;

    if (showingLimits) {
      refreshingRef.current = true;
      setIsRefreshing(true);
      void refreshLimits().finally(() => {
        refreshingRef.current = false;
        setIsRefreshing(false);
      });
      return;
    }
    const nextWindow = windowFor(windowDays);
    if (
      nextWindow.sinceDay !== window.sinceDay ||
      nextWindow.untilDay !== window.untilDay ||
      nextWindow.sinceTime !== window.sinceTime ||
      nextWindow.untilTime !== window.untilTime
    ) {
      setWindowSelection({ days: windowDays, window: nextWindow });
    }
    refreshingRef.current = true;
    setIsRefreshing(true);
    void refresh(nextWindow).finally(() => {
      refreshingRef.current = false;
      setIsRefreshing(false);
    });
  };
  const connectedLimitsEnvironments = environmentIdsKey(
    [...presentations]
      .filter(
        ([environmentId, presentation]) =>
          presentation.connection.phase === "connected" &&
          presentation.serverConfig !== null &&
          (selectedEnvironmentIds === null || selectedEnvironmentIds.has(environmentId)),
      )
      .map(([environmentId]) => environmentId),
  );
  const autoRefreshLimits = useEffectEvent(() => {
    void refreshLimits(true);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes provider limits from the server when the connected environment set changes
  useEffect(() => {
    if (showingLimits && connectedLimitsEnvironments) autoRefreshLimits();
  }, [showingLimits, connectedLimitsEnvironments]);

  const days = enumerateDays(shownWindow.sinceDay, shownWindow.untilDay);
  const hours =
    shownWindow.sinceTime === undefined || shownWindow.untilTime === undefined
      ? []
      : enumerateHourStarts(shownWindow.sinceTime, shownWindow.untilTime, shownWindow.slotMinutes);
  const slotted = shownWindow.slotMinutes !== undefined && shownWindow.slotMinutes < 60;
  const periodLabel = (period: string) =>
    slotted
      ? formatSlotShort(period, shownWindow.timeZone, hour12, locale)
      : shownHourly
        ? formatHourShort(period, shownWindow.timeZone, hour12, locale)
        : formatDayShort(period, locale);
  const columns: readonly UsageChartColumn[] = (shownHourly ? hours : days).map((period) => ({
    key: period,
    label: periodLabel(period),
    title:
      shownHourly && !slotted
        ? formatDateTimeShort(period, shownWindow.timeZone, hour12, locale)
        : periodLabel(period),
  }));
  const showChatGptSharing =
    !hiddenProviders.has("codex") &&
    [...presentationsWithProviders].some(
      ([id, presentation]) =>
        (selectedEnvironmentIds === null || selectedEnvironmentIds.has(id)) &&
        (presentation.serverConfig?.providers ?? []).some(usesChatGptSharing),
    );

  const windowLabel =
    shownHourly && shownWindow.sinceTime !== undefined && shownWindow.untilTime !== undefined
      ? gt`${{ start: formatDateTimeShort(shownWindow.sinceTime, shownWindow.timeZone, hour12, locale) }} to ${{ end: formatDateTimeShort(shownWindow.untilTime, shownWindow.timeZone, hour12, locale) }}`
      : gt`${{ start: formatDayShort(shownWindow.sinceDay, locale) }} to ${{ end: formatDayShort(shownWindow.untilDay, locale) }}`;
  const windowOptionLabel = WINDOW_OPTIONS.find((option) => option.days === windowDays)?.label;
  const metricOptionLabel = METRIC_OPTIONS.find((option) => option.value === metric)?.label;
  const topbarContent = (
    <div className="grid w-full min-w-0 items-center gap-x-3 gap-y-1 py-2 @2xl/usage-header:grid-cols-[minmax(0,1fr)_auto] @6xl/usage-header:flex">
      <WorkspaceBreadcrumb ariaLabel={gt`Usage breadcrumb`} className="min-w-0">
        <WorkspaceBreadcrumbItem className="@max-2xl/usage-header:sr-only">
          <h1>
            <T>Usage</T>
          </h1>
        </WorkspaceBreadcrumbItem>
        <WorkspaceBreadcrumbSeparator className="@max-2xl/usage-header:hidden" />
        <WorkspaceBreadcrumbItem className="min-w-10 shrink">
          <UsageEnvironmentFilter
            environments={environments}
            selectedEnvironments={selectedEnvironments}
            selectedEnvironmentIds={selectedEnvironmentIds}
            onSelectionChange={setSelectedEnvironmentIds}
            showUsageStatus={!showingLimits}
            refreshing={refreshingUsage}
            isPartial={isPartial}
            duplicateSources={merged.duplicateSources}
            contractMismatches={merged.contractMismatches}
            onOpenModelPrices={() => setPriceDialog({})}
          />
        </WorkspaceBreadcrumbItem>
        <WorkspaceBreadcrumbSeparator />
        <WorkspaceBreadcrumbItem
          {...(showingLimits ? { current: true } : {})}
          className="min-w-10 shrink"
        >
          <UsageProviderFilter
            hiddenProviders={hiddenProviders}
            onChange={(next) => updatePreferences({ hiddenProviders: next })}
          />
        </WorkspaceBreadcrumbItem>
        {showingLimits ? null : (
          <>
            <WorkspaceBreadcrumbSeparator />
            <WorkspaceBreadcrumbItem current className="min-w-10 shrink">
              <UsageProjectFilter
                projects={merged.projects}
                measure={metric === "tokens" ? "tokens" : "cost"}
                format={metric === "tokens" ? (value) => formatTokens(value, locale) : formatCost}
                slots={preferences.projectColors ?? {}}
                selected={selectedProjects}
                onChange={setSelectedProjects}
              />
            </WorkspaceBreadcrumbItem>
          </>
        )}
      </WorkspaceBreadcrumb>
      {!showingLimits ? (
        <span className="hidden min-w-0 truncate text-xs text-muted-foreground @7xl/usage-header:block">
          {windowLabel}
        </span>
      ) : null}
      <div className="ms-auto hidden shrink-0 items-center justify-end gap-2 @6xl/usage-header:flex">
        {/* Limits are always current, so they have no period. The period sits before the metric
            tabs so dropping it never moves them. */}
        {showingLimits ? null : (
          <ToggleGroup
            aria-label={gt`Usage period`}
            variant="segmented"
            value={[String(windowDays)]}
            onValueChange={(next) => {
              const value = next[0];
              if (value) selectWindow(Number(value));
            }}
          >
            {WINDOW_OPTIONS.map((option) => (
              <Toggle key={option.days} value={String(option.days)} title={shortcutTitle(option)}>
                {m(option.label)}
              </Toggle>
            ))}
          </ToggleGroup>
        )}
        <ToggleGroup
          aria-label={gt`Usage metric`}
          variant="segmented"
          value={[metric]}
          onValueChange={(next) => {
            const value = next[0];
            if (isUsageMetric(value)) selectMetric(value);
          }}
        >
          {METRIC_OPTIONS.map((option) => (
            <Toggle key={option.value} value={option.value} title={shortcutTitle(option)}>
              {m(option.label)}
            </Toggle>
          ))}
        </ToggleGroup>
        <Button
          onClick={refreshWindow}
          aria-label={showingLimits ? gt`Refresh limits` : gt`Refresh usage`}
          aria-busy={isRefreshing}
          disabled={isRefreshing || (!showingLimits && !canReadDiagnostics)}
          size="icon-sm"
          variant="ghost"
        >
          <RefreshIcon size="sm" refreshing={isRefreshing} />
        </Button>
      </div>
      <div className="flex shrink-0 items-center gap-1 @2xl/usage-header:ms-auto @6xl/usage-header:hidden">
        {showingLimits ? null : (
          <Select value={String(windowDays)} onValueChange={(value) => selectWindow(Number(value))}>
            <SelectTrigger
              aria-label={gt`Usage period`}
              size="compact"
              variant="ghost"
              className="w-auto min-w-0"
            >
              <SelectValue>{windowOptionLabel && m(windowOptionLabel)}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {WINDOW_OPTIONS.map((option) => (
                <SelectItem
                  key={option.days}
                  value={String(option.days)}
                  title={shortcutTitle(option)}
                >
                  {m(option.label)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        )}
        <Select
          value={metric}
          onValueChange={(value) => {
            if (isUsageMetric(value)) selectMetric(value);
          }}
        >
          <SelectTrigger
            aria-label={gt`Usage metric`}
            size="compact"
            variant="ghost"
            className="w-auto min-w-0"
          >
            <SelectValue>{metricOptionLabel && m(metricOptionLabel)}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {METRIC_OPTIONS.map((option) => (
              <SelectItem key={option.value} value={option.value} title={shortcutTitle(option)}>
                {m(option.label)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        <Button
          onClick={refreshWindow}
          aria-label={showingLimits ? gt`Refresh limits` : gt`Refresh usage`}
          aria-busy={isRefreshing}
          disabled={isRefreshing || (!showingLimits && !canReadDiagnostics)}
          size="icon-sm"
          variant="ghost"
          className="ms-auto"
        >
          <RefreshIcon size="sm" refreshing={isRefreshing} />
        </Button>
      </div>
    </div>
  );

  return (
    <AppRouteModal label={gt`Usage`} actionsRef={modalActionsRef}>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="@container/usage-header flex min-h-12 shrink-0 items-center gap-1 border-b ps-5 pe-2">
          {topbarContent}
          <AppRouteModalClose />
        </header>

        <ScrollArea className="min-h-0 flex-1" observeContent>
          <WorkspacePageContainer width="wide">
            {accessPrompts.length > 0 ? (
              <UsageAccessQuestion prompts={accessPrompts} />
            ) : selectedEnvironments.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                {environments.length === 0
                  ? showingLimits
                    ? gt`Connect an environment to see limits.`
                    : gt`Connect an environment to see usage.`
                  : showingLimits
                    ? gt`Select an environment to see limits.`
                    : gt`Select an environment to see usage.`}
              </p>
            ) : showingLimits ? (
              <UsageLimitsSection
                selectedEnvironmentIds={selectedEnvironmentIds}
                hiddenProviders={hiddenProviders}
                now={limitsNow}
              />
            ) : shown === null ? (
              <UsageSkeleton />
            ) : !canReadDiagnostics ? (
              <div className="space-y-2 py-12 text-center text-sm text-muted-foreground">
                {selectedEnvironments.map((environment) => (
                  <p key={environment.environmentId}>
                    {selectedEnvironments.length > 1
                      ? gt`${{ environment: environment.label }}: ${{ error: environment.error }}`
                      : environment.error}
                  </p>
                ))}
              </div>
            ) : (
              <UsageOverview
                key={`${shownWindow.resolution}:${windowDays}`}
                merged={merged}
                shownWindow={shownWindow}
                hour12={hour12}
                hours={hours}
                columns={columns}
                formatCost={formatCost}
                fees={fees}
                selectedProjects={selectedProjects}
                onSelectProjects={setSelectedProjects}
                groupBy={preferences.groupBy ?? "project"}
                colorSlots={{
                  project: preferences.projectColors ?? {},
                  model: preferences.modelColors ?? {},
                }}
                onPreferences={updatePreferences}
                showingKept={showingKept}
                metric={metric === "tokens" ? "tokens" : "cost"}
                selectedEnvironments={selectedEnvironments}
                hiddenProviders={hiddenProviders}
                refreshingUsage={refreshingUsage}
                showChatGptSharing={showChatGptSharing}
                onSelectModel={selectUsageModel}
              />
            )}
          </WorkspacePageContainer>
        </ScrollArea>
      </div>
      {showingLimits ? null : (
        <UsageModelDialogHost
          models={merged.models}
          environments={shown?.environments ?? selectedEnvironments}
          metric={metric === "tokens" ? "tokens" : "cost"}
          chartWindow={{ columns, hourly: shownHourly }}
          formatCost={formatCost}
          onSetPrice={(model) => setPriceDialog({ model })}
        />
      )}
      {priceDialog ? (
        <UsagePriceOverrides
          usage={environments}
          initialSelectedEnvironmentIds={selectedEnvironmentIds}
          initialModel={priceDialog.model}
          onOpenChange={(open) => {
            if (!open) setPriceDialog(null);
          }}
        />
      ) : null}
    </AppRouteModal>
  );
}

function UsageOverview({
  merged,
  shownWindow,
  hour12,
  hours,
  columns,
  formatCost,
  fees,
  selectedProjects,
  onSelectProjects,
  groupBy,
  colorSlots,
  onPreferences,
  showingKept,
  metric,
  selectedEnvironments,
  hiddenProviders,
  refreshingUsage,
  showChatGptSharing,
  onSelectModel,
}: {
  readonly merged: MergedUsage;
  readonly shownWindow: UsageSummaryInput;
  readonly hour12: boolean;
  readonly hours: readonly string[];
  readonly columns: readonly UsageChartColumn[];
  readonly formatCost: (value: number) => string;
  readonly fees: ReadonlyMap<UsageProviderKind, ProviderFee> | null;
  readonly selectedProjects: ReadonlySet<string>;
  readonly onSelectProjects: (projects: ReadonlySet<string>) => void;
  readonly groupBy: UsageGrouping;
  readonly colorSlots: Readonly<Record<UsageGrouping, UsageColorSlots>>;
  readonly onPreferences: (
    patch: Partial<Pick<UsagePagePreferences, "groupBy" | "projectColors" | "modelColors">>,
  ) => void;
  readonly showingKept: boolean;
  readonly metric: UsageMeasure;
  readonly selectedEnvironments: readonly EnvironmentUsageStatus[];
  readonly hiddenProviders: ReadonlySet<UsageProviderKind>;
  readonly refreshingUsage: boolean;
  readonly showChatGptSharing: boolean;
  readonly onSelectModel: (key: string) => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const [breakdown, setBreakdown] = useState<"project" | "model" | "time">("project");
  const [hoveredColumn, setHoveredColumn] = useState<number | null>(null);
  const [pickedColumn, setPickedColumn] = useState<number | null>(null);
  const shownHourly = shownWindow.resolution === "hour";
  const loading = usageLoading(showingKept, selectedEnvironments, refreshingUsage, hiddenProviders);
  // Copy the primitive; JSX reads of loading.partial would merge all derivations into one compiler cache
  // scope.
  const loadingPartial = loading.partial === true;
  const loadingProviders = new Set(
    PROVIDER_ORDER.filter((provider) => loading.everyProvider || loading.providers.has(provider)),
  );
  const providersWithData = new Set(providersWithUsage(merged.providers));
  // Only loading.providers excludes hidden providers without data. Filter a fresh array so the compiler can
  // cache independently.
  const activeProviders = [...PROVIDER_ORDER].filter(
    (provider) => providersWithData.has(provider) || loading.providers.has(provider),
  );
  const chartLoadingProviders = new Set(
    activeProviders.filter((provider) => loadingProviders.has(provider)),
  );
  const gaps = [
    ...selectedEnvironments.flatMap((environment) =>
      usageSourceMessages(
        environment.summary?.sources.filter(
          (source) => !hiddenProviders.has(source.fingerprint.provider),
        ) ?? [],
        m,
      ).map((message) => `${environment.label}: ${message}`),
    ),
    ...selectedEnvironments
      .filter(({ environmentId }) => merged.withoutProjects.includes(environmentId))
      .map(
        ({ label }) => gt`${{ environment: label }}: its version cannot tell projects apart yet.`,
      ),
    ...(fees === null
      ? merged.models
          .filter((model) => model.unpricedTokens > 0)
          .map(
            (model) =>
              gt`${{ model: model.model }} has no price: ${{ tokens: formatTokens(model.unpricedTokens, locale) }} tokens are not in the cost.`,
          )
      : activeProviders
          .filter((provider) => fees.get(provider)?.complete !== true)
          .map(
            (provider) =>
              gt`${{ provider: providerLabel(provider) }}: not every plan price is known.`,
          )),
  ];
  const formatValue = (value: number) =>
    metric === "tokens" ? formatTokens(value, locale) : formatCost(value);
  // What an agent without a known plan price cost is unknown, never zero.
  const isPriced = (provider: UsageProviderKind) => fees === null || fees.has(provider);
  const nothingPriced = activeProviders.length > 0 && !activeProviders.some(isPriced);
  const measured = (totals: { readonly costUsd: number; readonly totalTokens: number }) =>
    metric === "tokens" ? totals.totalTokens : totals.costUsd;
  const slots = colorSlots[groupBy];
  const chart = buildUsageChart({
    merged,
    periods: columns.map(({ key }) => key),
    hourly: shownHourly,
    groupBy,
    measure: metric,
    slots,
  });
  // Colours are remembered once drawn, so a later ranking cannot hand them to someone else.
  const newSlots = Object.entries(chart.slots).some(([key, slot]) => slots[key] !== slot)
    ? chart.slots
    : null;
  const rememberSlots = useEffectEvent((next: UsageColorSlots) =>
    onPreferences(groupBy === "project" ? { projectColors: next } : { modelColors: next }),
  );
  const newSlotsKey = newSlots === null ? null : JSON.stringify(newSlots);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- stores colours the chart just gave out in the page preferences
  useEffect(() => {
    if (newSlotsKey !== null) rememberSlots(JSON.parse(newSlotsKey) as UsageColorSlots);
  }, [newSlotsKey]);
  const slotByKey = new Map(chart.series.map(({ key, slot }) => [key ?? "", slot]));
  const projectTitles = new Map(merged.projects.map(({ key, title }) => [key, title]));
  const activeColumn = columns[hoveredColumn ?? pickedColumn ?? -1];
  const isFiltered = selectedProjects.size > 0;
  const periodSet = (column: UsageChartColumn | undefined) =>
    column === undefined ? undefined : new Set([column.key]);
  const pricedSessions = merged.sessionRows.filter(({ provider }) => isPriced(provider));
  const sessions = usageSessionsIn(pricedSessions, metric, periodSet(activeColumn));
  const pickedPeriod = columns[pickedColumn ?? -1];
  const pickedSessions = usageSessionsIn(pricedSessions, metric, periodSet(pickedPeriod));
  const toggleProject = (key: string) => {
    const next = new Set(selectedProjects);
    if (!next.delete(key)) next.add(key);
    onSelectProjects(next);
  };
  const breakdownPeriods: readonly (DailyTotals | HourlyTotals)[] = (
    shownHourly ? merged.hourly : merged.daily
  ).toReversed();
  const breakdownModels =
    breakdown === "model" && metric === "tokens"
      ? sortModelsByTokens(merged.models)
      : merged.models;
  const breakdownPeak = breakdownModels.reduce(
    (peak, model) => Math.max(peak, metric === "tokens" ? model.totalTokens : model.costUsd),
    0,
  );
  // Per-model and pooled speed/startup medians over the latest completed turns, from one environment.
  const timingSource = selectedEnvironments.find(
    (env) => env.isConnected && env.canReadDiagnostics,
  );
  const { data: timingData } = useEnvironmentQuery(
    timingSource === undefined
      ? null
      : serverEnvironment.requestTiming({ environmentId: timingSource.environmentId, input: {} }),
    m,
  );
  const timingByModel = new Map(
    (timingData?.models ?? []).map((entry) => [`${entry.driver}:${entry.model}`, entry] as const),
  );
  const timingAggregate = timingData?.aggregate;
  const rankedProviders = rankProvidersByMetric(activeProviders, merged.providers, metric);

  return (
    <div aria-busy={loadingPartial} className="flex flex-col gap-6">
      <section className="grid gap-6 lg:grid-cols-[minmax(0,18rem)_minmax(0,1fr)]">
        <div className="flex min-w-0 flex-col gap-5">
          <div className="flex flex-col gap-1">
            <p
              className={cn(
                "text-4xl font-semibold text-foreground tabular-nums",
                figureClass(loadingPartial),
              )}
            >
              {nothingPriced ? gt`Unknown` : formatValue(measured(merged))}
            </p>
            <p className="inline-flex items-center gap-1 text-xs text-muted-foreground">
              <span>
                <span className={figureClass(loadingPartial)}>
                  {gt`${plural(
                    { count: merged.sessions },
                    {
                      one: part`${{ formatted: formatCount(merged.sessions, locale) }} session`,
                      other: part`${{ formatted: formatCount(merged.sessions, locale) }} sessions`,
                    },
                  )}`}
                </span>
                {metric === "cost" && fees === null && ` · ${gt`API estimate`}`}
              </span>
              {isFiltered && measured(merged.unselected) > 0 ? (
                <span className="rounded-sm bg-muted px-1.5 text-foreground">
                  {gt`${{ share: formatPercent(measured(merged) / measured(merged.unselected), undefined, locale) }} of ${{ total: formatValue(measured(merged.unselected)) }}`}
                </span>
              ) : null}
              {gaps.length > 0 ? <UsageGaps gaps={gaps} /> : null}
            </p>
          </div>

          {showChatGptSharing ? (
            <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>
                <T>ChatGPT shared usage</T>
              </span>
              <ChatGptUsageButton size="xs" />
            </div>
          ) : null}

          {rankedProviders.map((provider) => {
            const totals = merged.providers.find((entry) => entry.provider === provider);
            const share = metric === "cost" ? (totals?.costShare ?? 0) : (totals?.tokenShare ?? 0);
            const providerSessions = totals?.sessions ?? 0;
            const formatted = formatCount(providerSessions, locale);
            const sessionLabel = gt`${plural(
              { count: providerSessions },
              { one: part`${{ formatted }} session`, other: part`${{ formatted }} sessions` },
            )}`;
            const providerLoading = loadingProviders.has(provider);
            const awaitingData = providerLoading && !providersWithData.has(provider);
            return (
              <div key={provider} className="flex flex-col gap-1">
                <dl className="flex items-baseline justify-between gap-4">
                  <dt className="flex min-w-0 items-center gap-2 text-sm text-foreground">
                    <span
                      aria-hidden
                      className="size-2 shrink-0 rounded-full"
                      style={{
                        backgroundColor: PROVIDER_PRESENTATION[provider].color,
                      }}
                    />
                    <ProviderMark provider={provider} className="size-4" />
                    <span className="flex min-w-0 items-baseline gap-1.5">
                      <span className="truncate">{PROVIDER_PRESENTATION[provider].label}</span>
                      <span
                        className={cn(
                          "shrink-0 whitespace-nowrap text-2xs text-muted-foreground tabular-nums",
                          figureClass(providerLoading),
                          awaitingData && "invisible",
                        )}
                      >
                        {sessionLabel}
                      </span>
                    </span>
                  </dt>
                  <dd
                    className={cn(
                      "shrink-0 text-sm font-medium text-foreground tabular-nums",
                      figureClass(providerLoading),
                    )}
                  >
                    {awaitingData
                      ? "-"
                      : !isPriced(provider)
                        ? gt`Unknown`
                        : formatValue(totals === undefined ? 0 : measured(totals))}
                  </dd>
                </dl>
                <p
                  className={cn(
                    "text-xs text-muted-foreground",
                    figureClass(providerLoading),
                    awaitingData && "invisible",
                  )}
                >
                  {!isPriced(provider)
                    ? gt`${{ used: formatTokens(totals?.totalTokens ?? 0, locale) }} tokens`
                    : metric === "cost"
                      ? gt`${{ share: formatPercent(share, undefined, locale) }} of cost · ${{ tokens: formatTokens(totals?.totalTokens ?? 0, locale) }} ${plural(
                          { n: Math.round(totals?.totalTokens ?? 0) },
                          {
                            one: "token",
                            other: "tokens",
                          },
                        )}`
                      : gt`${{ share: formatPercent(share, undefined, locale) }} of tokens · ${{ cost: formatCost(totals?.costUsd ?? 0) }}`}
                </p>
              </div>
            );
          })}
        </div>

        <div className="flex min-w-0 flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-sm font-medium text-foreground">
              {metric === "tokens"
                ? gt`Processed tokens`
                : fees === null
                  ? gt`Cost at API prices`
                  : gt`Paid, from plan prices`}
            </h2>
            <ToggleGroup
              aria-label={gt`Color by`}
              variant="segmented"
              value={[groupBy]}
              onValueChange={(next) => {
                const value = next[0];
                if (value === "project" || value === "model") onPreferences({ groupBy: value });
              }}
            >
              <Toggle value="project">{gt`Project`}</Toggle>
              <Toggle value="model">{gt`Model`}</Toggle>
            </ToggleGroup>
          </div>
          {nothingPriced ? (
            <p className="text-sm text-muted-foreground">{gt`No plan prices known.`}</p>
          ) : (
            <>
              <UsageLegend
                series={chart.series}
                rest={chart.rest}
                groupBy={groupBy}
                selected={selectedProjects}
                format={formatValue}
                onToggle={toggleProject}
                onClear={() => onSelectProjects(new Set())}
              />
              <UsageChart
                columns={columns}
                series={chart.series}
                format={formatValue}
                minStep={metric === "tokens" ? 1 : 0.01}
                isFaded={({ provider }) =>
                  provider === undefined ? loadingPartial : chartLoadingProviders.has(provider)
                }
                picked={pickedColumn}
                onPick={setPickedColumn}
                onHover={setHoveredColumn}
              />
              <UsageSessionList
                title={activeColumn?.title ?? gt`Whole period`}
                sessions={sessions}
                total={
                  activeColumn === undefined
                    ? measured(merged)
                    : (chart.columnTotals[hoveredColumn ?? pickedColumn ?? 0] ?? 0)
                }
                overall={
                  isFiltered && activeColumn === undefined ? measured(merged.unselected) : null
                }
                measure={metric}
                groupBy={groupBy}
                slots={slotByKey}
                projectTitles={projectTitles}
                format={formatValue}
              />
            </>
          )}
        </div>
      </section>

      <section className="flex flex-col gap-2">
        <h2 className="text-sm font-medium text-foreground">
          <T>Totals</T>
        </h2>
        <dl className="grid grid-cols-2 gap-x-6 gap-y-4 py-1 md:grid-cols-4 xl:grid-cols-8">
          <Metric
            loading={loadingPartial}
            label={gt`Processed tokens`}
            value={formatTokens(merged.totalTokens, locale)}
          />
          <Metric
            loading={loadingPartial}
            label={gt`Cached input`}
            value={formatTokens(merged.cachedInputTokens, locale)}
          />
          <Metric
            loading={loadingPartial}
            label={gt`Cache write`}
            value={formatTokens(merged.cacheCreationTokens, locale)}
          />
          <Metric
            loading={loadingPartial}
            label={gt`Uncached input`}
            value={formatTokens(merged.uncachedInputTokens, locale)}
          />
          <Metric
            loading={loadingPartial}
            label={gt({ context: "output tokens" })`Output`}
            value={formatTokens(merged.outputTokens, locale)}
          />
          {merged.reasoningTokens > 0 ? (
            <Metric
              loading={loadingPartial}
              label={gt`Reasoning`}
              value={formatTokens(merged.reasoningTokens, locale)}
              detail={
                merged.outputTokens > 0
                  ? gt`${{ share: formatPercent(merged.reasoningTokens / merged.outputTokens, undefined, locale) }} of output`
                  : undefined
              }
            />
          ) : null}
          {timingAggregate?.tokensPerSecond != null ? (
            <Metric
              loading={loadingPartial}
              label={gt`Speed`}
              value={gt`${{ rate: Math.round(timingAggregate.tokensPerSecond.median).toLocaleString(locale) }} tokens/s`}
              detail={gt`median, p90 ${{ rate: Math.round(timingAggregate.tokensPerSecond.p90).toLocaleString(locale) }} tokens/s`}
            />
          ) : null}
          {timingAggregate?.startupMs != null ? (
            <Metric
              loading={loadingPartial}
              label={gt`Startup`}
              value={formatStartupMs(timingAggregate.startupMs.median, locale)}
              detail={gt`median, p90 ${{ value: formatStartupMs(timingAggregate.startupMs.p90, locale) }}`}
            />
          ) : null}
          {fees === null ? (
            <Metric
              loading={loadingPartial}
              label={gt`Saved by caching`}
              value={formatCacheSavings(merged.costQuality, m, locale)}
            />
          ) : null}
        </dl>
      </section>

      {merged.totalTokens > 0 ? (
        <section
          className={cn("grid gap-x-12 gap-y-8 lg:grid-cols-2", figureClass(loadingPartial))}
        >
          {metric === "tokens" ? (
            <UsageShareBar
              label={gt`Tokens by type`}
              segments={tokenTypeSegments(merged)}
              format={(value) => formatTokens(value, locale)}
            />
          ) : fees !== null ? null : (
            <>
              <UsageShareBar
                label={gt`Cost by type`}
                segments={costTypeSegments(merged.categoryCost)}
                format={formatCost}
              />
              {merged.speedCost.fast + merged.speedCost.ultrafast > 0 ? (
                <UsageShareBar
                  label={gt`Cost by speed`}
                  segments={speedCostSegments(merged.speedCost)}
                  format={formatCost}
                  aside={<SpeedPremium premiumUsd={merged.speedCost.premium} />}
                />
              ) : null}
            </>
          )}
        </section>
      ) : null}

      <section className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-sm font-medium text-foreground">
            <T>Breakdown</T>
          </h2>
          <ToggleGroup
            aria-label={gt`Usage breakdown`}
            variant="segmented"
            value={[breakdown]}
            onValueChange={(next) => {
              const value = next[0];
              if (value === "project" || value === "model" || value === "time") {
                setBreakdown(value);
              }
            }}
          >
            {(
              [
                { value: "project", label: gt`Project` },
                { value: "model", label: gt`Model` },
                { value: "time", label: shownHourly ? gt`Hour` : gt`Day` },
              ] as const
            ).map((option) => (
              <Toggle key={option.value} value={option.value}>
                {option.label}
              </Toggle>
            ))}
          </ToggleGroup>
        </div>

        {breakdown === "project" ? (
          <UsageProjectTable
            period={pickedPeriod?.title}
            projects={merged.projects.filter(({ key }) => !isFiltered || selectedProjects.has(key))}
            sessions={pickedSessions}
            narrowed={pickedPeriod !== undefined}
            measure={metric}
            slots={groupBy === "project" ? slotByKey : new Map()}
            projectTitles={projectTitles}
            formatCost={formatCost}
          />
        ) : breakdown === "model" ? (
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border text-right text-xs text-muted-foreground">
                <th className="py-2 pr-3 pl-2 text-left font-normal">#</th>
                <th className="w-full py-2 text-left font-normal">
                  <T>Model</T>
                </th>
                <th className="py-2 pl-6 font-normal">
                  <T>Tokens</T>
                </th>
                <th className="hidden py-2 pl-6 font-normal md:table-cell">
                  <T>Reasoning</T>
                </th>
                <th className="hidden py-2 pl-6 font-normal md:table-cell">
                  <T>Cache hit</T>
                </th>
                <th className="hidden py-2 pl-6 font-normal xl:table-cell">
                  <T>Speed (median)</T>
                </th>
                <th className="hidden py-2 pl-6 font-normal xl:table-cell">
                  <T>Startup (median)</T>
                </th>
                <th className="py-2 pl-6 font-normal">
                  <T>Cost</T>
                </th>
                <th className="hidden py-2 pr-2 pl-6 font-normal sm:table-cell">
                  <T context="column heading, percentage share">Share</T>
                </th>
              </tr>
            </thead>
            <tbody>
              {breakdownModels.length === 0 ? (
                <tr>
                  <td colSpan={9} className="py-6 text-center text-muted-foreground">
                    <T>No activity in this window.</T>
                  </td>
                </tr>
              ) : (
                breakdownModels.map((model, index) => {
                  const key = `${model.provider}:${model.model}`;
                  const value = metric === "tokens" ? model.totalTokens : model.costUsd;
                  const hasBar = value > 0 && breakdownPeak > 0;
                  const share = modelShare(model, metric === "tokens" ? "tokens" : "cost");
                  const rowFigures = figureClass(loadingProviders.has(model.provider));
                  const timing = timingByModel.get(
                    `${PROVIDER_PRESENTATION[model.provider].driverKind}:${model.model}`,
                  );
                  const hitRate = cacheHitRate(model);
                  return (
                    <tr
                      key={key}
                      className="relative border-b border-border/50 text-right whitespace-nowrap text-muted-foreground tabular-nums transition-colors hover:bg-muted/50 has-focus-visible:bg-muted/50"
                    >
                      <td className="py-2.5 pr-3 pl-2 text-left text-xs">{index + 1}</td>
                      <td className="py-2.5 text-left whitespace-normal">
                        <button
                          type="button"
                          onClick={() => onSelectModel(key)}
                          className={cn(
                            "flex items-center gap-2 text-left text-foreground outline-none after:absolute after:inset-0",
                            !hasBar && "py-1",
                          )}
                        >
                          <ProviderMark provider={model.provider} className="size-3.5" />
                          {model.model}
                        </button>
                        {hasBar ? (
                          <div aria-hidden className={cn("mt-1.5 h-0.5 max-w-48", rowFigures)}>
                            <div
                              className="h-full rounded-full"
                              style={{
                                width: `max(0.5rem, ${(value / breakdownPeak) * 100}%)`,
                                backgroundColor: PROVIDER_PRESENTATION[model.provider].color,
                              }}
                            />
                          </div>
                        ) : null}
                      </td>
                      <td className={cn("py-2.5 pl-6", rowFigures)}>
                        {formatTokens(model.totalTokens, locale)}
                      </td>
                      <td className={cn("hidden py-2.5 pl-6 md:table-cell", rowFigures)}>
                        {model.tokens.reasoningTokens > 0
                          ? formatTokens(model.tokens.reasoningTokens, locale)
                          : ""}
                      </td>
                      <td className={cn("hidden py-2.5 pl-6 md:table-cell", rowFigures)}>
                        {hitRate === null ? "" : formatPercent(hitRate, undefined, locale)}
                      </td>
                      <td className={cn("hidden py-2.5 pl-6 xl:table-cell", rowFigures)}>
                        {timing?.tokensPerSecond == null
                          ? ""
                          : `${Math.round(timing.tokensPerSecond.median).toLocaleString(locale)} tok/s`}
                      </td>
                      <td className={cn("hidden py-2.5 pl-6 xl:table-cell", rowFigures)}>
                        {timing?.startupMs == null
                          ? ""
                          : formatStartupMs(timing.startupMs.median, locale)}
                      </td>
                      <td className={cn("py-2.5 pl-6 text-foreground", rowFigures)}>
                        {isModelCostUnknown(model) ? (
                          <span className="text-muted-foreground">
                            <T>Unpriced</T>
                          </span>
                        ) : (
                          formatCost(model.costUsd)
                        )}
                      </td>
                      <td className={cn("hidden py-2.5 pr-2 pl-6 sm:table-cell", rowFigures)}>
                        {share === null ? "" : formatPercent(share, undefined, locale)}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        ) : (
          <div
            className="overflow-x-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            role="region"
            aria-label={gt`Usage breakdown by time`}
            tabIndex={0}
          >
            <table className="w-full text-sm whitespace-nowrap">
              <colgroup>
                <col className="w-2/5" />
              </colgroup>
              <thead>
                <tr className="border-b border-border text-left text-xs text-muted-foreground">
                  <th className="py-2 pl-2 font-normal">{shownHourly ? gt`Hour` : gt`Day`}</th>
                  {activeProviders.map((provider) => (
                    <th key={provider} className="py-2 pl-4 text-right font-normal">
                      {PROVIDER_PRESENTATION[provider].label}
                    </th>
                  ))}
                  <th className="py-2 pl-4 text-right font-normal">
                    <T>Total</T>
                  </th>
                  <th className="py-2 pr-2 pl-4 text-right font-normal">
                    <T>Tokens</T>
                  </th>
                </tr>
              </thead>
              <tbody>
                {breakdownPeriods.length === 0 ? (
                  <tr>
                    <td
                      colSpan={activeProviders.length + 3}
                      className="py-6 text-center text-muted-foreground"
                    >
                      <T>No activity in this window.</T>
                    </td>
                  </tr>
                ) : (
                  breakdownPeriods.map((period) => (
                    <tr
                      key={"hourStart" in period ? period.hourStart : period.day}
                      className="border-b border-border/50 transition-colors hover:bg-muted/50"
                    >
                      <td className="py-2 pl-2 text-foreground">
                        {"hourStart" in period
                          ? breakdownHourLabel(
                              period.hourStart,
                              hours,
                              shownWindow.timeZone,
                              hour12,
                              locale,
                            )
                          : formatDayShort(period.day, locale)}
                      </td>
                      {activeProviders.map((provider) => (
                        <td
                          key={provider}
                          className={cn(
                            "py-2 pl-4 text-right text-muted-foreground tabular-nums",
                            figureClass(loadingProviders.has(provider)),
                          )}
                        >
                          {formatCost(period.byProvider.get(provider)?.costUsd ?? 0)}
                        </td>
                      ))}
                      <td
                        className={cn(
                          "py-2 pl-4 text-right text-foreground tabular-nums",
                          figureClass(loadingPartial),
                        )}
                      >
                        {formatCost(period.costUsd)}
                      </td>
                      <td
                        className={cn(
                          "py-2 pr-2 pl-4 text-right text-muted-foreground tabular-nums",
                          figureClass(loadingPartial),
                        )}
                      >
                        {formatTokens(period.totalTokens, locale)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

function figureClass(loading: boolean) {
  return cn("transition-opacity", loading && "opacity-40 delay-150");
}

function Metric({
  label,
  value,
  detail,
  loading,
}: {
  readonly label: string;
  readonly value: string;
  readonly detail?: string | undefined;
  readonly loading: boolean;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd
        className={cn("text-base font-medium text-foreground tabular-nums", figureClass(loading))}
      >
        {value}
      </dd>
      {detail === undefined ? null : <dd className="text-xs text-muted-foreground">{detail}</dd>}
    </div>
  );
}

const TIMING_FRACTION_DIGITS = { maximumFractionDigits: 1 } as const;

function formatStartupMs(ms: number, locale: string): string {
  return ms < 1000
    ? `${Math.round(ms).toLocaleString(locale)} ms`
    : `${(ms / 1000).toLocaleString(locale, TIMING_FRACTION_DIGITS)} s`;
}

function UsageCoverageNotice({
  environments,
  duplicateSources,
  contractMismatches,
}: {
  readonly environments: readonly EnvironmentUsageStatus[];
  readonly duplicateSources: readonly string[];
  readonly contractMismatches: MergedUsage["contractMismatches"];
}) {
  const gt = useGT();
  const m = useMessages();
  const failed = environments.filter((environment) => environment.error !== null);
  const mismatchByEnvironment = new Map(
    contractMismatches.map((mismatch) => [mismatch.environmentId, mismatch]),
  );
  const incompatible = environments.flatMap((environment) => {
    const mismatch = mismatchByEnvironment.get(environment.environmentId);
    return mismatch === undefined ? [] : [{ environment, mismatch }];
  });
  if (failed.length === 0 && incompatible.length === 0 && duplicateSources.length === 0) {
    return null;
  }

  return (
    <div className="flex flex-col gap-1 border-t border-border px-2 py-2 text-xs text-muted-foreground">
      {failed.map((environment) => (
        <span key={environment.label}>
          {gt`${{ environment: environment.label }}: ${{ error: environment.error }}`}
        </span>
      ))}
      {incompatible.map(({ environment, mismatch }) => (
        <span key={environment.environmentId}>
          {formatUsageContractMismatch(environment.label, mismatch, m)}
        </span>
      ))}
      {duplicateSources.length > 0 ? (
        <span>
          {gt`Counted once across environments sharing a transcript directory: ${{ sources: duplicateSources.join(", ") }}`}
        </span>
      ) : null}
    </div>
  );
}

function UsageEnvironmentFilter({
  environments,
  selectedEnvironments,
  selectedEnvironmentIds,
  onSelectionChange,
  showUsageStatus,
  refreshing,
  isPartial,
  duplicateSources,
  contractMismatches,
  onOpenModelPrices,
}: {
  readonly environments: readonly EnvironmentUsageStatus[];
  readonly selectedEnvironments: readonly EnvironmentUsageStatus[];
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  readonly onSelectionChange: (ids: ReadonlySet<EnvironmentId> | null) => void;
  readonly showUsageStatus: boolean;
  readonly refreshing: boolean;
  readonly isPartial: boolean;
  readonly duplicateSources: readonly string[];
  readonly contractMismatches: MergedUsage["contractMismatches"];
  readonly onOpenModelPrices: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [menuOpen, setMenuOpen] = useState(false);
  const setEnvironmentPinned = useSetEnvironmentPinned();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const pinShortcutLabel = shortcutLabelForCommand(keybindings, "thread.pin");
  const orderedEnvironments = useOrderWhileOpen(
    environments,
    (environment) => environment.environmentId,
    menuOpen,
  );
  const allSelected = selectedEnvironmentIds === null;
  const label = allSelected
    ? gt`All environments`
    : selectedEnvironments.length === 1
      ? selectedEnvironments[0]!.label
      : gt`${plural(
          { count: selectedEnvironments.length },
          {
            one: part`${{ count: selectedEnvironments.length }} environments`,
            other: part`${{ count: selectedEnvironments.length }} environments`,
          },
        )}`;
  const hasIssue =
    selectedEnvironments.some((environment) => environment.error !== null) ||
    contractMismatches.length > 0;

  return (
    <Menu open={menuOpen} onOpenChange={setMenuOpen}>
      <MenuTrigger render={<InlineButton />} className="group/usage-environment min-w-0 max-w-full">
        <WorkspaceBreadcrumbText>{label}</WorkspaceBreadcrumbText>
        <span className="flex size-3.5 shrink-0 items-center justify-center text-muted-foreground">
          {showUsageStatus && hasIssue ? (
            <CircleAlertIcon
              className="size-3.5 text-warning-foreground"
              aria-label={gt`Some environments could not report usage`}
            />
          ) : (
            <ChevronDownIcon
              className="size-3.5 opacity-60 transition-opacity group-hover/usage-environment:opacity-100 group-focus-visible/usage-environment:opacity-100 group-data-popup-open/usage-environment:opacity-100"
              aria-hidden
            />
          )}
        </span>
      </MenuTrigger>
      <MenuPopup
        align="start"
        onKeyDown={(event) =>
          handleHighlightedPinKeyDown(
            event,
            keybindings,
            orderedEnvironments,
            (environment) => environment.environmentId,
            (environment) => setEnvironmentPinned(environment.environmentId, !environment.pinned),
          )
        }
      >
        <MenuCheckboxItem
          checked={allSelected}
          closeOnClick={false}
          onCheckedChange={(checked) => onSelectionChange(checked ? null : new Set())}
        >
          <T>All environments</T>
        </MenuCheckboxItem>
        <MenuSeparator />
        {orderedEnvironments.map((environment, index) => {
          const checked =
            selectedEnvironmentIds === null ||
            selectedEnvironmentIds.has(environment.environmentId);
          const progress = usageEnvironmentProgress(environment, refreshing);
          const status =
            environment.error !== null
              ? gt`Unavailable`
              : environment.summary !== null &&
                  !isCompatibleUsageContractVersion(
                    environment.summary.contractVersion,
                    USAGE_CONTRACT_VERSION,
                  )
                ? gt`Update required`
                : !environment.isConnected
                  ? gt`Connecting…`
                  : progress.phase === "loading"
                    ? gt`Scanning…`
                    : progress.phase === "stale"
                      ? gt`Refreshing…`
                      : progress.phase === "partway"
                        ? updatingProvidersLabel(progress.providers, providerLabel, m)
                        : gt({ context: "environment usage status" })`Ready`;
          const showPinnedBreak = isPinnedSectionBoundary(
            orderedEnvironments,
            index,
            (candidate) => candidate.pinned,
          );
          return (
            <Fragment key={environment.environmentId}>
              {showPinnedBreak ? <MenuSeparator /> : null}
              <MenuCheckboxItem
                data-pin-item-id={environment.environmentId}
                checked={checked}
                closeOnClick={false}
                onCheckedChange={(nextChecked) => {
                  const next = new Set(selectedEnvironments.map((entry) => entry.environmentId));
                  if (nextChecked) next.add(environment.environmentId);
                  else next.delete(environment.environmentId);
                  onSelectionChange(next.size === environments.length ? null : next);
                }}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span dir="auto" className="min-w-0 flex-1 truncate">
                    {environment.label}
                  </span>
                  {showUsageStatus ? (
                    <span
                      className={cn(
                        "shrink-0 text-xs text-muted-foreground",
                        environment.error !== null && "text-destructive",
                      )}
                    >
                      {status}
                    </span>
                  ) : null}
                  <ProjectPinButton
                    name={environment.label}
                    pinned={environment.pinned}
                    shortcutLabel={pinShortcutLabel}
                    onToggle={() =>
                      setEnvironmentPinned(environment.environmentId, !environment.pinned)
                    }
                  />
                </span>
              </MenuCheckboxItem>
            </Fragment>
          );
        })}
        {environments.length === 0 ? (
          <p className="px-2 py-2 text-xs text-muted-foreground">
            <T>No environments connected.</T>
          </p>
        ) : null}
        {showUsageStatus && isPartial ? (
          <p className="px-2 py-2 text-xs text-muted-foreground">
            <T>Totals are partial while selected environments scan.</T>
          </p>
        ) : null}
        {showUsageStatus ? (
          <UsageCoverageNotice
            environments={selectedEnvironments}
            duplicateSources={duplicateSources}
            contractMismatches={contractMismatches}
          />
        ) : null}
        <MenuSeparator />
        <MenuItem onClick={onOpenModelPrices}>
          <SlidersHorizontalIcon aria-hidden />
          <T>Model prices</T>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

const LISTED_PROJECTS = 12;

function UsageProjectTable({
  period,
  projects,
  sessions,
  narrowed,
  measure,
  slots,
  projectTitles,
  formatCost,
}: {
  readonly period: string | undefined;
  readonly projects: readonly ProjectTotals[];
  readonly sessions: readonly UsageSessionTotals[];
  /** Only one column's time is shown, whose totals are the sum of its sessions. */
  readonly narrowed: boolean;
  readonly measure: UsageMeasure;
  readonly slots: ReadonlyMap<string, number | null>;
  readonly projectTitles: ReadonlyMap<string, string>;
  readonly formatCost: (value: number) => string;
}) {
  const gt = useGT();
  const locale = useLocale();
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [showAll, setShowAll] = useState(false);
  const byProject = new Map<string, UsageSessionTotals[]>();
  for (const entry of sessions) {
    const held = byProject.get(entry.session.project);
    if (held === undefined) byProject.set(entry.session.project, [entry]);
    else held.push(entry);
  }
  const rows = projects
    .map((project) => {
      const own = byProject.get(project.key) ?? [];
      return {
        key: project.key,
        providers: narrowed
          ? [...new Set(own.map(({ session }) => session.provider))].sort()
          : project.providers,
        tokens: narrowed ? own.reduce((sum, { tokens }) => sum + tokens, 0) : project.totalTokens,
        costUsd: narrowed ? own.reduce((sum, { costUsd }) => sum + costUsd, 0) : project.costUsd,
        unpriced: project.records > 0 && project.unpricedRecords >= project.records,
        sessions: own,
      };
    })
    .filter(({ tokens, costUsd }) => tokens > 0 || costUsd > 0)
    .sort((left, right) =>
      measure === "tokens" ? right.tokens - left.tokens : right.costUsd - left.costUsd,
    );
  const value = (row: { readonly tokens: number; readonly costUsd: number }) =>
    measure === "tokens" ? row.tokens : row.costUsd;
  const total = rows.reduce((sum, row) => sum + value(row), 0);
  const peak = Math.max(0, ...rows.map(value));
  const shown = showAll || rows.length <= LISTED_PROJECTS ? rows : rows.slice(0, LISTED_PROJECTS);
  const hidden = rows.slice(shown.length);
  const toggle = (key: string) => {
    const next = new Set(open);
    if (!next.delete(key)) next.add(key);
    setOpen(next);
  };

  return (
    <table className="w-full text-sm">
      <thead>
        <tr className="border-b border-border text-right text-xs text-muted-foreground">
          <th className="w-full py-2 pl-2 text-left font-normal">{period ?? <T>Project</T>}</th>
          <th className="py-2 pl-6 font-normal">
            <T>Cost</T>
          </th>
          <th className="hidden py-2 pl-6 font-normal sm:table-cell">
            <T context="column heading, percentage share">Share</T>
          </th>
          <th className="py-2 pr-2 pl-6 font-normal">
            <T>Tokens</T>
          </th>
        </tr>
      </thead>
      <tbody>
        {rows.length === 0 ? (
          <tr>
            <td colSpan={4} className="py-6 text-center text-muted-foreground">
              <T>No activity in this window.</T>
            </td>
          </tr>
        ) : null}
        {shown.map((row) => {
          const expanded = open.has(row.key);
          const color = usageSeriesColor(slots.get(row.key));
          return (
            <Fragment key={row.key}>
              <tr className="border-b border-border/50 text-right whitespace-nowrap text-muted-foreground tabular-nums transition-colors hover:bg-muted/50">
                <td className="w-full max-w-0 py-2 pl-2 text-left">
                  <button
                    type="button"
                    aria-expanded={expanded}
                    disabled={row.sessions.length === 0}
                    onClick={() => toggle(row.key)}
                    className="flex w-full min-w-0 items-center gap-2 rounded-sm text-left text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                  >
                    <ChevronRightIcon
                      aria-hidden
                      className={cn(
                        "size-3.5 shrink-0 text-muted-foreground transition-transform",
                        expanded && "rotate-90",
                        row.sessions.length === 0 && "invisible",
                      )}
                    />
                    <span
                      aria-hidden
                      className="size-2 shrink-0 rounded-full"
                      style={{ backgroundColor: color }}
                    />
                    <span className="truncate">{projectTitles.get(row.key) || gt`No project`}</span>
                    <span className="hidden shrink-0 items-center gap-1 sm:flex">
                      {row.providers.map((provider) => (
                        <ProviderMark key={provider} provider={provider} className="size-3.5" />
                      ))}
                    </span>
                  </button>
                  <div
                    aria-hidden
                    className="mt-1.5 h-0.5 rounded-full"
                    style={{
                      width: `${peak > 0 ? Math.max(0.5, (value(row) / peak) * 100) : 0}%`,
                      backgroundColor: color,
                    }}
                  />
                </td>
                <td className="py-2 pl-6 text-foreground">
                  {row.unpriced ? <T>Unpriced</T> : formatCost(row.costUsd)}
                </td>
                <td className="hidden py-2 pl-6 sm:table-cell">
                  {total > 0 ? formatPercent(value(row) / total, undefined, locale) : ""}
                </td>
                <td className="py-2 pr-2 pl-6">{formatTokens(row.tokens, locale)}</td>
              </tr>
              {expanded
                ? row.sessions.slice(0, LISTED_PROJECTS).map((entry, index) => (
                    <tr
                      key={`${entry.session.sessionId ?? index}:${entry.session.model}`}
                      className="border-b border-border/50 text-right text-xs whitespace-nowrap text-muted-foreground tabular-nums"
                    >
                      <td className="w-full max-w-0 py-1.5 pl-10 text-left">
                        <span className="flex min-w-0 items-center gap-2">
                          <ProviderMark
                            provider={entry.session.provider}
                            className="size-3.5 shrink-0"
                          />
                          <span className="truncate text-foreground">
                            <SessionTitle session={entry.session} />
                          </span>
                          <span className="hidden shrink-0 sm:inline">{entry.session.model}</span>
                        </span>
                      </td>
                      <td className="py-1.5 pl-6">{formatCost(entry.costUsd)}</td>
                      <td className="hidden py-1.5 pl-6 sm:table-cell">
                        {value(row) > 0
                          ? formatPercent(value(entry) / value(row), undefined, locale)
                          : ""}
                      </td>
                      <td className="py-1.5 pr-2 pl-6">{formatTokens(entry.tokens, locale)}</td>
                    </tr>
                  ))
                : null}
            </Fragment>
          );
        })}
        {hidden.length > 0 ? (
          <tr className="text-right whitespace-nowrap text-muted-foreground tabular-nums">
            <td className="py-2 pl-2 text-left">
              <button
                type="button"
                aria-expanded={false}
                onClick={() => setShowAll(true)}
                className="flex items-center gap-2 rounded-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
              >
                <ChevronRightIcon aria-hidden className="size-3.5 text-muted-foreground" />
                {gt`${plural(
                  { count: hidden.length },
                  {
                    one: part`${{ count: hidden.length }} more project`,
                    other: part`${{ count: hidden.length }} more projects`,
                  },
                )}`}
              </button>
            </td>
            <td className="py-2 pl-6">
              {formatCost(hidden.reduce((sum, row) => sum + row.costUsd, 0))}
            </td>
            <td className="hidden py-2 pl-6 sm:table-cell">
              {total > 0
                ? formatPercent(
                    hidden.reduce((sum, row) => sum + value(row), 0) / total,
                    undefined,
                    locale,
                  )
                : ""}
            </td>
            <td className="py-2 pr-2 pl-6">
              {formatTokens(
                hidden.reduce((sum, row) => sum + row.tokens, 0),
                locale,
              )}
            </td>
          </tr>
        ) : null}
      </tbody>
    </table>
  );
}

/** What the figures leave out, one line per host, model or plan. */
function UsageGaps({ gaps }: { readonly gaps: readonly string[] }) {
  const gt = useGT();
  return (
    <Popover>
      <PopoverTrigger render={<InlineButton tone="muted" />} aria-label={gt`What is missing`}>
        <TriangleAlertIcon className="size-3.5 text-warning" aria-hidden />
        <span className="tabular-nums">{gaps.length}</span>
      </PopoverTrigger>
      <PopoverPopup side="bottom" align="start" className="max-w-sm">
        <ul className="flex max-h-80 flex-col gap-1.5 overflow-auto text-xs text-muted-foreground">
          {gaps.map((gap) => (
            <li key={gap}>{gap}</li>
          ))}
        </ul>
      </PopoverPopup>
    </Popover>
  );
}

const legendChip = (on: boolean) =>
  cn(
    "flex min-h-6 items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs whitespace-nowrap outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
    on
      ? "border-primary bg-primary/10 text-foreground"
      : "border-border text-muted-foreground hover:text-foreground",
  );

/** The chart's colours. A project's chip filters by it, and Other opens into what it sums up. */
function UsageLegend({
  series,
  rest,
  groupBy,
  selected,
  format,
  onToggle,
  onClear,
}: {
  readonly series: readonly UsageSeries[];
  readonly rest: readonly UsageGroup[];
  readonly groupBy: UsageGrouping;
  readonly selected: ReadonlySet<string>;
  readonly format: (value: number) => string;
  readonly onToggle: (project: string) => void;
  readonly onClear: () => void;
}) {
  const gt = useGT();
  const isOn = (key: string) => groupBy === "project" && selected.has(key);
  return (
    <div className="flex flex-wrap gap-1.5">
      {series.map(({ key, label, slot }) => {
        const dot = (
          <span
            aria-hidden
            className="size-2.5 shrink-0 rounded-full"
            style={{ backgroundColor: usageSeriesColor(slot) }}
          />
        );
        if (key !== null) {
          return groupBy === "project" ? (
            <button
              key={key}
              type="button"
              aria-pressed={isOn(key)}
              onClick={() => onToggle(key)}
              className={legendChip(isOn(key))}
            >
              {dot}
              {label}
            </button>
          ) : (
            <span key={key} className={legendChip(false)}>
              {dot}
              {label}
            </span>
          );
        }
        return (
          <Menu key="rest">
            <MenuTrigger
              render={
                <button
                  type="button"
                  className={legendChip(rest.some((group) => isOn(group.key)))}
                />
              }
            >
              {dot}
              {gt`Other`} · {rest.length}
              <ChevronDownIcon aria-hidden className="size-3.5" />
            </MenuTrigger>
            <MenuPopup align="start" className="max-h-96">
              {rest.map((group) =>
                groupBy === "project" ? (
                  <MenuCheckboxItem
                    key={group.key}
                    checked={isOn(group.key)}
                    closeOnClick={false}
                    onCheckedChange={() => onToggle(group.key)}
                  >
                    <GroupRow label={group.label || gt`No project`} value={format(group.total)} />
                  </MenuCheckboxItem>
                ) : (
                  <MenuItem key={group.key} disabled>
                    <GroupRow label={group.label} value={format(group.total)} />
                  </MenuItem>
                ),
              )}
            </MenuPopup>
          </Menu>
        );
      })}
      {selected.size > 0 ? (
        <button type="button" onClick={onClear} className={legendChip(false)}>
          <XIcon aria-hidden className="size-3.5" />
          <T>Clear</T>
        </button>
      ) : null}
    </div>
  );
}

function GroupRow({ label, value }: { readonly label: string; readonly value: string }) {
  return (
    <span className="flex w-full min-w-52 items-center justify-between gap-6">
      <span className="max-w-60 truncate">{label}</span>
      <span className="text-xs text-muted-foreground tabular-nums">{value}</span>
    </span>
  );
}

function UsageProjectFilter({
  projects,
  measure,
  format,
  slots,
  selected,
  onChange,
}: {
  readonly projects: readonly ProjectTotals[];
  readonly measure: UsageMeasure;
  readonly format: (value: number) => string;
  readonly slots: UsageColorSlots;
  readonly selected: ReadonlySet<string>;
  readonly onChange: (selected: ReadonlySet<string>) => void;
}) {
  const gt = useGT();
  const titleOf = (project: ProjectTotals | undefined) =>
    project === undefined || project.key === NO_PROJECT_KEY ? gt`No project` : project.title;
  const chosen = projects.filter(({ key }) => selected.has(key));
  const label =
    chosen.length === 0
      ? gt`All projects`
      : chosen.length === 1
        ? titleOf(chosen[0])
        : gt`${plural(
            { count: chosen.length },
            {
              one: part`${{ count: chosen.length }} project`,
              other: part`${{ count: chosen.length }} projects`,
            },
          )}`;
  const value = (project: ProjectTotals) =>
    measure === "tokens" ? project.totalTokens : project.costUsd;
  const ranked = projects.toSorted((left, right) => value(right) - value(left));
  // Only projects the chart colours; an older colour may belong to another one by now.
  const colored = new Set(
    ranked
      .filter(({ key }) => key !== NO_PROJECT_KEY)
      .slice(0, USAGE_SERIES_LIMIT)
      .map(({ key }) => key),
  );
  return (
    <Menu>
      <MenuTrigger render={<InlineButton />} className="group/usage-project min-w-0 max-w-full">
        <span className="min-w-0 truncate">{label}</span>
        <ChevronDownIcon
          className="size-3.5 shrink-0 text-muted-foreground opacity-60 transition-opacity group-hover/usage-project:opacity-100 group-focus-visible/usage-project:opacity-100 group-data-popup-open/usage-project:opacity-100"
          aria-hidden
        />
      </MenuTrigger>
      <MenuPopup align="start" className="max-h-96">
        <MenuCheckboxItem
          checked={chosen.length === 0}
          closeOnClick={false}
          onCheckedChange={() => onChange(new Set())}
        >
          <T>All projects</T>
        </MenuCheckboxItem>
        <MenuSeparator />
        {ranked.map((project) => (
          <MenuCheckboxItem
            key={project.key}
            checked={selected.has(project.key)}
            closeOnClick={false}
            onCheckedChange={(checked) => {
              const next = new Set(selected);
              if (checked) next.add(project.key);
              else next.delete(project.key);
              onChange(next);
            }}
          >
            <span className="flex w-full min-w-0 items-center gap-2">
              <span
                aria-hidden
                className="size-2 shrink-0 rounded-full"
                style={{
                  backgroundColor: usageSeriesColor(
                    colored.has(project.key) ? slots[project.key] : null,
                  ),
                }}
              />
              <GroupRow label={titleOf(project)} value={format(value(project))} />
            </span>
          </MenuCheckboxItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}

function UsageProviderFilter({
  hiddenProviders,
  onChange,
}: {
  readonly hiddenProviders: ReadonlySet<UsageProviderKind>;
  readonly onChange: (hiddenProviders: readonly UsageProviderKind[]) => void;
}) {
  const gt = useGT();
  const visible = PROVIDER_ORDER.filter((provider) => !hiddenProviders.has(provider));
  const label =
    visible.length === PROVIDER_ORDER.length
      ? gt`All providers`
      : visible.length === 0
        ? gt`No providers`
        : visible.length === 1
          ? PROVIDER_PRESENTATION[visible[0]!].label
          : gt`${plural(
              { count: visible.length },
              {
                one: part`${{ count: visible.length }} providers`,
                other: part`${{ count: visible.length }} providers`,
              },
            )}`;

  return (
    <Menu>
      <MenuTrigger render={<InlineButton />} className="group/usage-provider min-w-0 max-w-full">
        <span className="min-w-0 truncate">{label}</span>
        <ChevronDownIcon
          className="size-3.5 shrink-0 text-muted-foreground opacity-60 transition-opacity group-hover/usage-provider:opacity-100 group-focus-visible/usage-provider:opacity-100 group-data-popup-open/usage-provider:opacity-100"
          aria-hidden
        />
      </MenuTrigger>
      <MenuPopup align="start">
        <MenuCheckboxItem
          checked={hiddenProviders.size === 0}
          closeOnClick={false}
          onCheckedChange={(checked) => onChange(checked ? [] : PROVIDER_ORDER)}
        >
          <T>All providers</T>
        </MenuCheckboxItem>
        <MenuSeparator />
        {PROVIDER_ORDER.map((provider) => (
          <MenuCheckboxItem
            key={provider}
            checked={!hiddenProviders.has(provider)}
            closeOnClick={false}
            onCheckedChange={(checked) =>
              onChange(
                PROVIDER_ORDER.filter((entry) =>
                  entry === provider ? !checked : hiddenProviders.has(entry),
                ),
              )
            }
          >
            <span className="flex min-w-0 items-center gap-2">
              <ProviderMark provider={provider} className="size-3.5" />
              <span className="truncate">{PROVIDER_PRESENTATION[provider].label}</span>
            </span>
          </MenuCheckboxItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}

function UsageSkeleton() {
  const gt = useGT();
  return (
    <>
      <section className="grid gap-6 lg:grid-cols-[minmax(0,18rem)_minmax(0,1fr)]">
        <div className="flex flex-col gap-5">
          <div className="flex flex-col gap-1">
            <Skeleton className="h-10 w-36" />
            <Skeleton className="h-4 w-32" />
          </div>
          {PROVIDER_ORDER.map((provider) => (
            <div key={provider} className="flex flex-col gap-1">
              <div className="flex min-h-5 items-center justify-between gap-4">
                <span className="flex items-center gap-2">
                  <Skeleton shape="pill" className="size-2 shrink-0" />
                  <Skeleton shape="pill" className="size-4 shrink-0" />
                  <Skeleton className="h-3.5 w-20" />
                </span>
                <Skeleton className="h-3.5 w-14" />
              </div>
              <Skeleton className="h-4 w-36" />
            </div>
          ))}
        </div>

        <div className="flex flex-col gap-3">
          <Skeleton className="h-5 w-24" />
          <div className="flex flex-col gap-1">
            <Skeleton className="ml-16 h-56" />
            <Skeleton className="ml-16 h-4" />
          </div>
        </div>
      </section>

      <section className="flex flex-col gap-2">
        <h2 className="text-sm font-medium text-foreground">
          <T>Totals</T>
        </h2>
        <MetricSkeletons
          labels={[
            gt`Processed tokens`,
            gt`Cached input`,
            gt`Uncached input`,
            gt({ context: "output tokens" })`Output`,
            gt`Reasoning`,
            gt`Speed`,
            gt`Startup`,
            gt`Cache savings`,
          ]}
        />
      </section>

      <section className="grid gap-x-12 gap-y-8 lg:grid-cols-2">
        <div className="flex flex-col gap-2.5">
          <Skeleton className="h-5 w-28" />
          <Skeleton className="h-2" />
          <Skeleton className="h-4 w-72" />
        </div>
      </section>

      <section className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-sm font-medium text-foreground">
            <T>Breakdown</T>
          </h2>
          <Skeleton shape="card" className="h-7 w-28" />
        </div>
        <Skeleton className="h-44" />
      </section>
    </>
  );
}

function MetricSkeletons({ labels }: { readonly labels: readonly string[] }) {
  return (
    <div className="grid grid-cols-2 gap-x-6 gap-y-4 py-1 md:grid-cols-4 xl:grid-cols-8">
      {labels.map((label) => (
        <div key={label} className="flex flex-col gap-0.5">
          <span className="text-xs text-muted-foreground">{label}</span>
          <Skeleton className="h-6 w-16" />
        </div>
      ))}
    </div>
  );
}
