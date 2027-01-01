import { useAtomValue } from "@effect/atom-react";
import { AuthProvidersManageScope, AuthDiagnosticsReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { AccountFees } from "@t3tools/contracts/providerUsageLimits";
import type { UsageProviderKind, UsageSummaryInput } from "@t3tools/contracts/usage";
import { refreshUsage, usageSummaryInput } from "@t3tools/client-runtime/state/usage";
import {
  resolveUsageAccess,
  unansweredUsageAccessRequests,
} from "@t3tools/client-runtime/state/usage-access";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg, mSource, useLocale, useMessages } from "gt-react";
import { useState } from "react";

import type { MergedUsage } from "@t3tools/shared/usageMerge";
import {
  collectAccountFees,
  providerFees,
  usageProviderOfDriver,
  withPaidCosts,
  type ProviderFee,
} from "@t3tools/client-runtime/state/usage-paid";
import {
  mergeAnsweredUsage,
  selectEnvironmentUsage,
  type EnvironmentUsageStatus,
} from "@t3tools/client-runtime/state/usage-selection";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";
import { environmentSession, readEnvironmentScope, sessionHasScope } from "./session";

const usageByWindowAtom = Atom.family((windowKey: string) =>
  Atom.make((get): readonly EnvironmentUsageStatus[] => {
    const input = JSON.parse(windowKey) as UsageSummaryInput;
    const presentations = get(environmentPresentations.presentationsAtom);

    const statuses: EnvironmentUsageStatus[] = [];
    for (const [environmentId, presentation] of presentations) {
      const isConnected = presentation.connection.phase === "connected";
      const sessionResult = get(environmentSession.sessionStateAtom(environmentId));
      const access = resolveUsageAccess(
        {
          connectionPhase: presentation.connection.phase,
          session: AsyncResult.getOrElse(sessionResult, () => null),
          hasSessionError: sessionResult._tag === "Failure",
        },
        mSource,
      );
      if (!access.canReadDiagnostics) {
        statuses.push({
          environmentId,
          label: presentation.entry.target.label,
          pinned: presentation.entry.pinned === true,
          isConnected,
          ...access,
          accessRequests: [],
          summary: null,
        });
        continue;
      }
      const result = get(
        serverEnvironment.usageSummary({
          environmentId,
          input: usageSummaryInput(
            input,
            get(serverEnvironment.usageModelFilterAtom(environmentId)),
          ),
        }),
      );
      const summary = AsyncResult.getOrElse(result, () => null);
      statuses.push({
        environmentId,
        label: presentation.entry.target.label,
        pinned: presentation.entry.pinned === true,
        isPending: result.waiting,
        canReadDiagnostics: true,
        accessRequests:
          (summary?.accessRequests?.length ?? 0) === 0
            ? []
            : unansweredUsageAccessRequests({
                canAnswer: sessionHasScope(sessionResult, AuthProvidersManageScope),
                summary,
                config: get(serverEnvironment.configValueAtom(environmentId)),
              }),
        isConnected,
        error: result._tag === "Failure" ? msg("This environment could not report usage.") : null,
        summary,
      });
    }
    return statuses;
  }).pipe(Atom.withLabel(`web-usage:window:${windowKey}`)),
);

export interface UsageView {
  readonly merged: MergedUsage;
  readonly environments: readonly EnvironmentUsageStatus[];
  readonly selectedEnvironments: readonly EnvironmentUsageStatus[];
  readonly isPending: boolean;
  readonly shown: {
    readonly window: UsageSummaryInput;
    readonly merged: MergedUsage;
    readonly environments: readonly EnvironmentUsageStatus[];
  } | null;
  readonly isPartial: boolean;
  /** What each provider's plans cost in the window; null while costs are API prices. */
  readonly fees: ReadonlyMap<UsageProviderKind, ProviderFee> | null;
  readonly refresh: (input?: UsageSummaryInput) => Promise<void>;
}

const NO_HIDDEN_PROVIDERS: ReadonlySet<UsageProviderKind> = new Set();
const ALL_PROJECTS: ReadonlySet<string> = new Set();

const accountFeesAtom = Atom.make((get): readonly AccountFees[] =>
  collectAccountFees(
    [...get(environmentPresentations.presentationsAtom).values()].flatMap(
      ({ serverConfig }) => serverConfig?.usageLimitSources ?? [],
    ),
  ),
).pipe(Atom.withLabel("web-usage:account-fees"));

const windowBounds = (input: UsageSummaryInput) => ({
  startMs: Date.parse(input.sinceTime ?? `${input.sinceDay}T00:00:00Z`),
  // Today's fee counts up to now, as its usage does.
  endMs: Math.min(
    Date.now(),
    input.untilTime === undefined
      ? Date.parse(`${input.untilDay}T00:00:00Z`) + 24 * 60 * 60 * 1000
      : Date.parse(input.untilTime),
  ),
});

function sameSet<T>(a: ReadonlySet<T> | null, b: ReadonlySet<T> | null): boolean {
  if (a === b) return true;
  if (a === null || b === null || a.size !== b.size) return false;
  for (const value of a) {
    if (!b.has(value)) return false;
  }
  return true;
}

export function useUsage(
  input: UsageSummaryInput,
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null = null,
  hiddenProviders: ReadonlySet<UsageProviderKind> = NO_HIDDEN_PROVIDERS,
  selectedProjects: ReadonlySet<string> = ALL_PROJECTS,
  /** Costs are shares of what the plans cost instead of API prices. */
  paid = false,
): UsageView {
  const windowKey = JSON.stringify({
    sinceDay: input.sinceDay,
    untilDay: input.untilDay,
    timeZone: input.timeZone,
    resolution: input.resolution,
    sinceTime: input.sinceTime,
    untilTime: input.untilTime,
    slotMinutes: input.slotMinutes,
    includeSessions: input.includeSessions,
  });
  const atom = usageByWindowAtom(windowKey);
  const marked = useAtomValue(atom);
  const accountFees = useAtomValue(accountFeesAtom);
  const m = useMessages();
  const locale = useLocale();
  const derive = () => {
    let reported = marked.map((environment) =>
      environment.error === null ? environment : { ...environment, error: m(environment.error) },
    );
    const fees = paid
      ? providerFees(accountFees, usageProviderOfDriver, windowBounds(input), "EUR")
      : null;
    // A plan covers every host, so its fee is split before any host is filtered out.
    if (fees !== null) reported = [...withPaidCosts(reported, mergeAnsweredUsage(reported), fees)];
    const select = (projects?: ReadonlySet<string>) =>
      selectEnvironmentUsage(
        reported,
        selectedEnvironmentIds,
        hiddenProviders,
        projects === undefined ? {} : { projects },
      );
    let selection = select(selectedProjects.size === 0 ? undefined : selectedProjects);
    // A project without usage in this window is not listed, so its filter could not be undone.
    if (
      selectedProjects.size > 0 &&
      !selection.merged.projects.some(({ key }) => selectedProjects.has(key))
    ) {
      selection = select();
    }
    return { marked, locale, accountFees, paid, fees, selectedProjects, ...selection };
  };
  // Identity-based render sync needs a derivation retained by inputs across renders.
  const [derived, setDerived] = useState(derive);
  let current = derived;
  if (
    derived.marked !== marked ||
    derived.locale !== locale ||
    derived.accountFees !== accountFees ||
    derived.paid !== paid ||
    !sameSet(derived.selectedProjects, selectedProjects) ||
    !sameSet(derived.selectedEnvironmentIds, selectedEnvironmentIds) ||
    !sameSet(derived.hiddenProviders, hiddenProviders)
  ) {
    current = derive();
    setDerived(current);
  }
  const { environments, selectedEnvironments, merged, fees } = current;

  const refresh = (nextInput?: UsageSummaryInput) =>
    refreshUsage({
      registry: appAtomRegistry,
      server: serverEnvironment,
      presentations: environmentPresentations,
      environmentIds: selectedEnvironments
        .filter(
          (environment) =>
            environment.canReadDiagnostics &&
            readEnvironmentScope(environment.environmentId, AuthDiagnosticsReadScope),
        )
        .map(({ environmentId }) => environmentId),
      input: nextInput ?? (JSON.parse(windowKey) as UsageSummaryInput),
    });

  const answeredCount = selectedEnvironments.filter(
    (environment) => environment.summary !== null,
  ).length;
  const stillReporting = selectedEnvironments.filter(
    (environment) => environment.summary === null && environment.error === null,
  ).length;
  const isPending = answeredCount === 0 && stillReporting > 0;

  const [lastAnswered, setLastAnswered] = useState<
    | (NonNullable<UsageView["shown"]> & {
        readonly selection: typeof selectedEnvironmentIds;
        readonly hidden: typeof hiddenProviders;
        readonly projects: typeof selectedProjects;
        readonly paid: boolean;
      })
    | null
  >(null);
  if (
    answeredCount > 0 &&
    (lastAnswered?.merged !== merged ||
      lastAnswered.window !== input ||
      !sameSet(lastAnswered.selection, selectedEnvironmentIds) ||
      !sameSet(lastAnswered.hidden, hiddenProviders) ||
      !sameSet(lastAnswered.projects, selectedProjects) ||
      lastAnswered.paid !== paid)
  ) {
    setLastAnswered({
      window: input,
      merged,
      environments: selectedEnvironments,
      selection: selectedEnvironmentIds,
      hidden: hiddenProviders,
      projects: selectedProjects,
      paid,
    });
  }
  const kept =
    lastAnswered !== null &&
    sameSet(lastAnswered.selection, selectedEnvironmentIds) &&
    sameSet(lastAnswered.hidden, hiddenProviders) &&
    sameSet(lastAnswered.projects, selectedProjects) &&
    lastAnswered.paid === paid
      ? lastAnswered
      : null;
  const fresh = { window: input, merged, environments: selectedEnvironments };
  const shown = isPending ? kept : fresh;

  return {
    merged,
    environments,
    selectedEnvironments,
    isPending,
    shown,
    isPartial: answeredCount > 0 && stillReporting > 0,
    fees,
    refresh,
  };
}
