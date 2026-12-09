import {
  hideHostsBut,
  savedHostFilter,
  type HostFilterOption,
} from "@t3tools/client-runtime/state/host-filter";
import type { EnvironmentId, SidebarProjectGroupingMode } from "@t3tools/contracts";
import { DEFAULT_SIDEBAR_PROJECT_SORT_ORDER } from "@t3tools/contracts";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import {
  createContext,
  createElement,
  useContext,
  useEffect,
  useMemo,
  useState,
  type PropsWithChildren,
} from "react";

import type { ThreadListFilters } from "../../persistence/mobile-preferences";
import { saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import type { HomeProjectSortOrder } from "./homeThreadList";

interface HomeListOptions {
  /** Hosts the user hid; a host added later shows on its own. */
  readonly hiddenEnvironmentIds: ReadonlyArray<string>;
  /** One host to show, saved before hidden hosts; turned into hidden hosts once hosts load. */
  readonly environmentIdToMigrate: EnvironmentId | null;
  readonly selectedProjectKey: string | null;
  readonly projectSortOrder: HomeProjectSortOrder;
}

export interface ResolvedHomeListOptions {
  /** The hosts the list shows; empty shows every host. */
  readonly shownEnvironmentIds: ReadonlyArray<EnvironmentId>;
  /** The one host shown, for labels and new projects; null when several or all show. */
  readonly selectedEnvironmentId: EnvironmentId | null;
  readonly selectedProjectKey: string | null;
  readonly projectSortOrder: HomeProjectSortOrder;
  readonly projectGroupingMode: SidebarProjectGroupingMode;
}

function defaultHomeListOptions(filters?: ThreadListFilters): HomeListOptions {
  return {
    hiddenEnvironmentIds: filters?.hiddenEnvironmentIds ?? [],
    environmentIdToMigrate:
      filters?.hiddenEnvironmentIds === undefined ? (filters?.environmentId ?? null) : null,
    selectedProjectKey: filters?.projectKey ?? null,
    projectSortOrder:
      DEFAULT_SIDEBAR_PROJECT_SORT_ORDER === "manual"
        ? "updated_at"
        : DEFAULT_SIDEBAR_PROJECT_SORT_ORDER,
  };
}

interface HomeListOptionsContextValue {
  readonly options: HomeListOptions;
  readonly updateOptions: (patch: Partial<HomeListOptions>) => void;
  readonly projectGroupingMode: SidebarProjectGroupingMode;
}

const HomeListOptionsContext = createContext<HomeListOptionsContextValue | null>(null);

export function HomeListOptionsProvider({
  children,
  projectGroupingMode,
  savedFilters,
}: PropsWithChildren<{
  readonly projectGroupingMode: SidebarProjectGroupingMode;
  readonly savedFilters?: ThreadListFilters | undefined;
}>) {
  const registry = useContext(RegistryContext);
  const [optionsAtom] = useState(() => Atom.make(defaultHomeListOptions(savedFilters)));
  const options = useAtomValue(optionsAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  // Only the scope persists; the sort order is per session. Updates read the
  // registry, so several in one event each build on the last and save it.
  const updateOptions = (patch: Partial<HomeListOptions>) => {
    const current = registry.get(optionsAtom);
    const next = { ...current, ...patch };
    registry.set(optionsAtom, next);
    if (
      next.hiddenEnvironmentIds !== current.hiddenEnvironmentIds ||
      next.environmentIdToMigrate !== current.environmentIdToMigrate ||
      next.selectedProjectKey !== current.selectedProjectKey
    ) {
      void savePreferences({
        threadListFilters: {
          environmentId: next.environmentIdToMigrate,
          projectKey: next.selectedProjectKey,
          ...(next.environmentIdToMigrate === null
            ? { hiddenEnvironmentIds: [...next.hiddenEnvironmentIds] }
            : {}),
        },
      });
    }
  };
  const value = { options, updateOptions, projectGroupingMode };
  return createElement(HomeListOptionsContext, { value }, children);
}

export function useHomeListOptions(environments: ReadonlyArray<HostFilterOption>) {
  const shared = useContext(HomeListOptionsContext);
  const [localOptions, setLocalOptions] = useState<HomeListOptions>(defaultHomeListOptions);
  const options = shared?.options ?? localOptions;
  const updateOptions =
    shared?.updateOptions ??
    ((patch: Partial<HomeListOptions>) => setLocalOptions((current) => ({ ...current, ...patch })));
  const toMigrate = options.environmentIdToMigrate;
  const hidden = options.hiddenEnvironmentIds;
  const { shown: shownEnvironmentIds, migrated } = useMemo(
    () =>
      savedHostFilter({ hidden, toMigrate: toMigrate === null ? [] : [toMigrate] }, environments),
    [environments, hidden, toMigrate],
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a saved host becomes hidden hosts only against the hosts known once they load
  useEffect(() => {
    if (migrated !== null) {
      updateOptions({ hiddenEnvironmentIds: migrated, environmentIdToMigrate: null });
    }
  }, [migrated, updateOptions]);
  const resolvedOptions: ResolvedHomeListOptions = {
    shownEnvironmentIds,
    selectedEnvironmentId: shownEnvironmentIds.length === 1 ? shownEnvironmentIds[0]! : null,
    selectedProjectKey: options.selectedProjectKey,
    projectSortOrder: options.projectSortOrder,
    projectGroupingMode: shared?.projectGroupingMode ?? "repository",
  };

  // Picking a host shows only it; null shows every host.
  const setSelectedEnvironmentId = (value: EnvironmentId | null) => {
    updateOptions({
      hiddenEnvironmentIds:
        value === null ? [] : hideHostsBut([value], options.hiddenEnvironmentIds, environments),
      environmentIdToMigrate: null,
    });
  };
  const setSelectedProjectKey = (value: string | null) => {
    updateOptions({ selectedProjectKey: value });
  };
  const setProjectSortOrder = (value: HomeProjectSortOrder) => {
    updateOptions({ projectSortOrder: value });
  };
  return {
    options: resolvedOptions,
    setSelectedEnvironmentId,
    setSelectedProjectKey,
    setProjectSortOrder,
  } as const;
}
