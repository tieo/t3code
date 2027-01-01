import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type SidebarProjectGroupingMode,
  DEFAULT_SIDEBAR_PROJECT_SORT_ORDER,
} from "@t3tools/contracts/settings";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import { createContext, createElement, useContext, useState, type PropsWithChildren } from "react";

import type { ThreadListFilters } from "../../persistence/mobile-preferences";
import { saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import type { HomeProjectSortOrder } from "./homeThreadList";
import {
  savedHostFilter,
  type HostFilterOption,
  type ShownValues,
} from "@t3tools/client-runtime/state/host-filter";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { useEffect, useMemo } from "react";
import type { HomeProjectScope } from "./homeThreadList";
import { resolveHomeProjectFilter } from "./home-project-filter";

interface HomeListOptions {
  /** Hosts the user hid; a host added later shows on its own. */
  readonly hiddenEnvironmentIds: ReadonlyArray<string>;
  /** One host to show, saved before hidden hosts; turned into hidden hosts once hosts load. */
  readonly environmentIdToMigrate: EnvironmentId | null;
  /** Projects the user hid; a project added later shows on its own. */
  readonly hiddenProjectKeys: ReadonlyArray<string>;
  /** One project to show, saved before hidden projects; turned into hidden projects once projects load. */
  readonly projectKeyToMigrate: string | null;
  readonly projectSortOrder: HomeProjectSortOrder;
}

export interface ResolvedHomeListOptions {
  /** The hosts the list shows; null shows every host, an empty list none. */
  readonly shownEnvironmentIds: ShownValues<EnvironmentId>;
  readonly hiddenEnvironmentIds: ReadonlyArray<string>;
  readonly hiddenProjectKeys: ReadonlyArray<string>;
  readonly projectKeyToMigrate: string | null;
  /** The one host shown, for labels and new projects; null when several, none or all show. */
  readonly selectedEnvironmentId: EnvironmentId | null;
  readonly projectSortOrder: HomeProjectSortOrder;
  readonly projectGroupingMode: SidebarProjectGroupingMode;
}

function defaultHomeListOptions(filters?: ThreadListFilters): HomeListOptions {
  return {
    hiddenEnvironmentIds: filters?.hiddenEnvironmentIds ?? [],
    environmentIdToMigrate:
      filters?.hiddenEnvironmentIds === undefined ? (filters?.environmentId ?? null) : null,
    hiddenProjectKeys: filters?.hiddenProjectKeys ?? [],
    projectKeyToMigrate:
      filters?.hiddenProjectKeys === undefined ? (filters?.projectKey ?? null) : null,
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
      next.hiddenProjectKeys !== current.hiddenProjectKeys ||
      next.projectKeyToMigrate !== current.projectKeyToMigrate
    ) {
      void savePreferences({
        threadListFilters: {
          environmentId: next.environmentIdToMigrate,
          projectKey: next.projectKeyToMigrate,
          ...(next.environmentIdToMigrate === null
            ? { hiddenEnvironmentIds: [...next.hiddenEnvironmentIds] }
            : {}),
          ...(next.projectKeyToMigrate === null
            ? { hiddenProjectKeys: [...next.hiddenProjectKeys] }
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
    hiddenEnvironmentIds: options.hiddenEnvironmentIds,
    hiddenProjectKeys: options.hiddenProjectKeys,
    projectKeyToMigrate: options.projectKeyToMigrate,
    selectedEnvironmentId: shownEnvironmentIds?.length === 1 ? shownEnvironmentIds[0]! : null,
    projectSortOrder: options.projectSortOrder,
    projectGroupingMode: shared?.projectGroupingMode ?? "repository",
  };

  const setHiddenEnvironmentIds = (next: ReadonlyArray<string>) => {
    updateOptions({ hiddenEnvironmentIds: next, environmentIdToMigrate: null });
  };
  const setHiddenProjectKeys = (next: ReadonlyArray<string>) => {
    updateOptions({ hiddenProjectKeys: next, projectKeyToMigrate: null });
  };
  const clearFilters = () => {
    updateOptions({
      hiddenEnvironmentIds: [],
      environmentIdToMigrate: null,
      hiddenProjectKeys: [],
      projectKeyToMigrate: null,
    });
  };
  const setProjectSortOrder = (value: HomeProjectSortOrder) => {
    updateOptions({ projectSortOrder: value });
  };
  return {
    options: resolvedOptions,
    setHiddenEnvironmentIds,
    setHiddenProjectKeys,
    clearFilters,
    setProjectSortOrder,
  } as const;
}

/**
 * The project filter against the projects listed now. A single project saved before hidden
 * projects were kept becomes hidden projects here, once projects have loaded.
 */
export function useHomeProjectFilter(
  list: Pick<ReturnType<typeof useHomeListOptions>, "options" | "setHiddenProjectKeys">,
  scopes: ReadonlyArray<HomeProjectScope>,
  projects: ReadonlyArray<EnvironmentProject>,
) {
  const { options, setHiddenProjectKeys } = list;
  const { projectGroupingMode, hiddenProjectKeys, projectKeyToMigrate } = options;
  const filter = useMemo(
    () =>
      resolveHomeProjectFilter({
        scopes,
        projects,
        projectGroupingMode,
        hidden: hiddenProjectKeys,
        toMigrate: projectKeyToMigrate,
      }),
    [scopes, projects, projectGroupingMode, hiddenProjectKeys, projectKeyToMigrate],
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a saved project becomes hidden projects only against the projects known once they load
  useEffect(() => {
    if (filter.migrated !== null) setHiddenProjectKeys(filter.migrated);
  }, [filter.migrated, setHiddenProjectKeys]);
  return filter;
}
