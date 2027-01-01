import { attentionDeckFilter } from "@t3tools/client-runtime/state/attention-deck";
import { useAtomValue } from "@effect/atom-react";
import { uuidv4 } from "../../lib/uuid";
import { use, useEffect } from "react";
import { NativePrimaryColumnContext } from "../../native/v5-workspace-context";
import { useIsFocused, useNavigation } from "@react-navigation/native";
import { useMemo, useState } from "react";
import { Platform } from "react-native";
import { useGT, useMessages } from "gt-react-native";

import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { pickableProjectGroups } from "@t3tools/client-runtime/state/project-grouping";
import {
  enterThreadSelection,
  exitThreadSelection,
  IDLE_THREAD_SELECTION,
  type ThreadSelectionState,
} from "@t3tools/client-runtime/state/thread-selection";
import { useRememberThreadSearch } from "./useThreadSearchHistory";

import { AppBar } from "../../components/ui/AppBar";
import { useProjects } from "../../state/entities";
import { readNewThreadProject } from "../../state/new-thread-project";
import { threadListEnvironmentsAtom } from "../../state/presentation";
import {
  searchThreadShellsAtom,
  steadyNavigationThreadShellsAtom,
  useThreadListOnScreen,
} from "../../state/threads";
import { useLaunchingThreads, usePendingNewTasks } from "../../state/use-pending-new-tasks";
import { useWorkspaceState } from "../../state/workspace";
import {
  useAdaptiveWorkspaceLayout,
  useWorkspacePaneState,
} from "../layout/AdaptiveWorkspaceLayout";
import { reviewPrompt } from "../app-store/reviewPrompt";
import { HomeScreen } from "./HomeScreen";
import { useHomeListOptions, useHomeProjectFilter } from "./home-list-options";
import {
  runWhenHomeCovered,
  useAtomValueWhileVisible,
  useHomeRouteVisible,
} from "./home-route-visibility";
import { buildHomeProjectScopes, sortHomeProjectScopes } from "./homeThreadList";
import { usePendingTaskListActions } from "./usePendingTaskListActions";
import { useThreadListActions } from "./useThreadListActions";
import {
  useWorkspaceTabControls,
  useWorkspaceTabsSelector,
} from "../layout/workspace/WorkspaceTabsContext";
import { openSettings } from "../settings/settings-navigation";
import { useSelectWorkspaceTab } from "../layout/workspace/useSelectWorkspaceTab";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { WorkspaceListEmptyDetail } from "../layout/workspace/WorkspaceListEmptyDetail";
import { WorkspaceListHeader } from "../layout/workspace/WorkspaceListHeader";
import { workspaceListFilterIcon } from "../layout/workspace/WorkspaceListHeader.types";
import { buildHomeListFilterMenuItems } from "./home-list-filter-menu";
import { homeListFilterEnvironments } from "./home-list-filter-environments";

export function HomeRouteScreen() {
  return <HomeThreadsScreen />;
}

export function HomeThreadsScreen({
  destinationPicker,
}: {
  readonly destinationPicker?: {
    readonly onBack: () => void;
    readonly onNew: () => void;
    readonly onSelectThread: (thread: EnvironmentThreadShell) => void;
  };
}) {
  const gt = useGT();
  const m = useMessages();
  const nativePrimaryColumn = use(NativePrimaryColumnContext);
  const { layout, setPrimarySidebarSearchQuery, startNewTask } = useAdaptiveWorkspaceLayout();
  const { primarySidebarSearchQuery } = useWorkspacePaneState();
  const selectDetail = useSelectWorkspaceDetail();
  const projects = useProjects();
  // Stop rebuilding the streaming thread list while Thread covers Home.
  const homeVisible = useHomeRouteVisible();
  const focused = useIsFocused();
  const visible = destinationPicker ? focused : homeVisible;
  // Split views keep the thread open beside the list, so nothing marks the end of reading it.
  const listAlone = visible && !destinationPicker && !layout.usesSplitView;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the store for its rating sheet when a finished thread closes, and drops the ask if the list is covered first
  useEffect(() => (listAlone ? reviewPrompt.threadListShown() : undefined), [listAlone]);
  const threadsTab = useWorkspaceTabsSelector((state) => state.tabs.threads);
  const [localSearchQuery, setLocalSearchQuery] = useState("");
  const [androidSearchActive, setAndroidSearchActive] = useState(false);
  const searchQuery = destinationPicker
    ? localSearchQuery
    : Platform.OS === "android"
      ? primarySidebarSearchQuery
      : (threadsTab?.query ?? localSearchQuery);
  const searchActive =
    Platform.OS === "android" ? androidSearchActive : threadsTab?.searchMode === "active";
  // From the query, not its setters, which the native search bar and recents bypass. Results
  // read live rows, so the held list is off screen and catches up meanwhile.
  const searching = searchQuery.trim().length > 0;
  useThreadListOnScreen(
    visible && !searching && (!layout.usesSplitView || Boolean(nativePrimaryColumn)),
  );
  const threads = useLaunchingThreads(
    useAtomValueWhileVisible(
      searching ? searchThreadShellsAtom : steadyNavigationThreadShellsAtom,
      visible,
    ),
  );
  const { environments: workspaceEnvironments, state: catalogState } = useWorkspaceState();
  const navigation = useNavigation();
  const selectTab = useSelectWorkspaceTab();
  const workspace = useWorkspaceTabControls();
  const [selection, setSelection] = useState<ThreadSelectionState>(IDLE_THREAD_SELECTION);
  const [hasSelectableThreads, setHasSelectableThreads] = useState(false);
  const setSearchQuery = (query: string) => {
    if (destinationPicker) setLocalSearchQuery(query);
    else if (Platform.OS === "android") setPrimarySidebarSearchQuery(query);
    else if (workspace) workspace.dispatch({ type: "query", query, tab: "threads" });
    else setLocalSearchQuery(query);
  };
  const rememberQuery = useRememberThreadSearch();
  // Split layouts keep the query; only the stacked layout opens the thread over the list.
  // Android's search field keeps its own open state, which a cleared query would leave open.
  const clearsSearchOnOpen = Platform.OS !== "android" && !layout.usesSplitView;
  const selectThreadRoute = (params: ReactNavigation.RootParamList["Thread"]) => {
    rememberQuery(searchQuery);
    if (searchQuery !== "" && clearsSearchOnOpen && workspace)
      runWhenHomeCovered(() => workspace.cancelSearch("threads"));
    selectDetail({ name: "Thread", params });
  };
  const handleSelectThread = (thread: EnvironmentThreadShell) =>
    selectThreadRoute({ environmentId: String(thread.environmentId), threadId: String(thread.id) });
  const handleNewThreadOnBranch = (thread: EnvironmentThreadShell) => {
    selectThreadRoute({
      draft: {
        requestId: uuidv4(),
        environmentId: String(thread.environmentId),
        projectId: String(thread.projectId),
        branch: thread.branch,
        worktreePath: thread.worktreePath,
      },
    });
  };

  const threadListActions = useThreadListActions();
  const {
    archiveThread,
    confirmDeleteThread,
    settleThread,
    snoozeThread,
    unsnoozeThread,
    pinThread,
    unpinThread,
    setThreadAutoSettle,
    moveThread,
    renameThread,
    regenerateThreadTitle,
    unsettleThread,
  } = threadListActions;
  const pendingTasks = usePendingNewTasks();
  const { openPendingTask, confirmDeletePendingTask } =
    usePendingTaskListActions(selectThreadRoute);
  const machines = useAtomValue(
    threadListEnvironmentsAtom,
    (state) => state.machineByEnvironmentId,
  );
  const environments = useMemo(
    () => homeListFilterEnvironments(workspaceEnvironments, machines),
    [workspaceEnvironments, machines],
  );
  const listApi = useHomeListOptions(environments);
  const {
    options: listOptions,
    setHiddenEnvironmentIds,
    setHiddenProjectKeys,
    clearFilters,
  } = listApi;
  const { shownEnvironmentIds } = listOptions;
  const projectScopes = useMemo(
    () =>
      buildHomeProjectScopes(
        {
          projects,
          environmentId: null,
          environmentIds: shownEnvironmentIds,
          projectGroupingMode: listOptions.projectGroupingMode,
        },
        m,
      ),
    [listOptions.projectGroupingMode, projects, shownEnvironmentIds, m],
  );
  const projectFilterOptions = useMemo(
    () =>
      pickableProjectGroups(
        sortHomeProjectScopes({
          scopes: projectScopes,
          threads,
          pendingTasks: [],
          projectSortOrder: "updated_at",
        }),
      ).map((scope) => ({
        key: scope.key,
        label: scope.title,
      })),
    [projectScopes, threads],
  );
  const projectFilter = useHomeProjectFilter(listApi, projectScopes, projects);
  const filterActive = shownEnvironmentIds !== null || projectFilter.shownScopes !== null;
  const selectionResetKey = `${shownEnvironmentIds?.join(",") ?? "all"}:${projectFilter.shownScopes?.map((scope) => scope.key).join(",") ?? "all"}:${searchQuery.trim()}`;
  const [lastSelectionResetKey, setLastSelectionResetKey] = useState(selectionResetKey);
  const resetSelection = lastSelectionResetKey !== selectionResetKey;
  if (resetSelection) {
    setLastSelectionResetKey(selectionResetKey);
  }
  const effectiveSelection =
    (resetSelection || !visible) && selection.active ? exitThreadSelection() : selection;
  if (effectiveSelection !== selection) {
    setSelection(effectiveSelection);
  }

  if (!destinationPicker && layout.usesSplitView && !nativePrimaryColumn) {
    return (
      <WorkspaceListEmptyDetail
        hasConnections={catalogState.hasConnections}
        onAddConnection={() => openSettings(navigation, "SettingsEnvironmentNew")}
        onStartNewTask={startNewTask}
      />
    );
  }

  const search = {
    value: searchQuery,
    onChangeText: setSearchQuery,
    onActiveChange: setAndroidSearchActive,
    placeholder: gt({ context: "search field placeholder" })`Search`,
    accessibilityLabel: gt`Search threads`,
  };
  const filter = {
    customized: filterActive,
    items: buildHomeListFilterMenuItems(
      {
        environments,
        projects: projectFilterOptions,
        hiddenEnvironmentIds: listOptions.hiddenEnvironmentIds,
        hiddenProjectKeys: projectFilter.hiddenKeys,
        onHiddenEnvironmentsChange: setHiddenEnvironmentIds,
        onHiddenProjectsChange: setHiddenProjectKeys,
        ...(!destinationPicker && hasSelectableThreads && !effectiveSelection.active
          ? { onSelectThreads: () => setSelection(enterThreadSelection()) }
          : {}),
      },
      m,
    ),
  };
  return (
    <>
      {destinationPicker ? (
        <AppBar
          title={gt`Destination`}
          onBack={destinationPicker.onBack}
          search={search}
          menus={[
            {
              title: gt`Thread list options`,
              icon: workspaceListFilterIcon(filter.customized),
              items: filter.items,
            },
          ]}
          actions={[
            { accessibilityLabel: gt`New thread`, icon: "plus", onPress: destinationPicker.onNew },
          ]}
        />
      ) : (
        <WorkspaceListHeader
          cardsFilter={attentionDeckFilter(shownEnvironmentIds, projectFilter.projectRefs)}
          accessibilityLabel={gt`T3 Code, Threads`}
          onOpenEnvironments={() => openSettings(navigation, "SettingsEnvironments")}
          search={search}
          filter={filter}
        />
      )}

      <HomeScreen
        bulkActions={threadListActions}
        pickingDestination={destinationPicker !== undefined}
        catalogState={catalogState}
        environments={environments}
        onAddConnection={() => openSettings(navigation, "SettingsEnvironmentNew")}
        onArchiveThread={archiveThread}
        onDeleteThread={confirmDeleteThread}
        onSettleThread={settleThread}
        onSnoozeThread={snoozeThread}
        onUnsnoozeThread={unsnoozeThread}
        onUnsettleThread={unsettleThread}
        onPinThread={pinThread}
        onUnpinThread={unpinThread}
        onSetThreadAutoSettle={setThreadAutoSettle}
        onMoveThread={moveThread}
        onRenameThread={renameThread}
        onRegenerateThreadTitle={regenerateThreadTitle}
        onHiddenEnvironmentsChange={setHiddenEnvironmentIds}
        onHiddenProjectsChange={setHiddenProjectKeys}
        onResetFilters={clearFilters}
        onOpenSettings={() => selectTab("settings")}
        onOpenThread={selectThreadRoute}
        onSearchQueryChange={setSearchQuery}
        onSelectThread={destinationPicker?.onSelectThread ?? handleSelectThread}
        onSelectPendingTask={openPendingTask}
        onDeletePendingTask={confirmDeletePendingTask}
        onNewThreadOnBranch={handleNewThreadOnBranch}
        onNewThreadInGroup={(group, projectRef) =>
          selectThreadRoute({
            draft: {
              requestId: uuidv4(),
              environmentId: String(projectRef.environmentId),
              projectId: String(projectRef.projectId),
              group,
            },
          })
        }
        onNewThreadInProject={(folderProject) => {
          if (destinationPicker) {
            destinationPicker.onNew();
            return;
          }
          const project = readNewThreadProject(folderProject);
          selectThreadRoute({
            draft: {
              requestId: uuidv4(),
              environmentId: String(project.environmentId),
              projectId: String(project.id),
              title: project.title,
            },
          });
        }}
        onSelectionChange={setSelection}
        onHasSelectableThreadsChange={setHasSelectableThreads}
        onStartNewTask={destinationPicker?.onNew ?? startNewTask}
        pendingTasks={destinationPicker ? [] : pendingTasks}
        projectGroupingMode={listOptions.projectGroupingMode}
        projects={projects}
        projectSortOrder={listOptions.projectSortOrder}
        searchActive={searchActive}
        searchQuery={searchQuery}
        shownEnvironmentIds={shownEnvironmentIds}
        hiddenEnvironmentIds={listOptions.hiddenEnvironmentIds}
        hiddenProjectKeys={projectFilter.hiddenKeys}
        projectFilter={projectFilter}
        selection={effectiveSelection}
        threads={threads}
        visible={visible}
      />
    </>
  );
}
