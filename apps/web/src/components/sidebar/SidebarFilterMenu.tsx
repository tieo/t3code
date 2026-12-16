import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import {
  hostFilterShowsProject,
  isHostReachable,
  type HostFilterOption,
} from "@t3tools/client-runtime/state/host-filter";
import type { EnvironmentId } from "@t3tools/contracts";
import { part, plural, useGT } from "gt-react";
import {
  CheckIcon,
  CloudOffIcon,
  EyeOffIcon,
  ListFilterIcon,
  RefreshCwIcon,
  ServerIcon,
  XIcon,
} from "lucide-react";
import { useRef, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { create } from "zustand";

import { cn } from "~/lib/utils";
import { useAtomCommand } from "~/state/use-atom-command";
import { environmentCatalog } from "../../connection/catalog";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { ProjectFavicon } from "../ProjectFavicon";
import { Button } from "../ui/button";
import {
  Combobox,
  ComboboxCollection,
  ComboboxEmpty,
  ComboboxGroup,
  ComboboxGroupLabel,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
} from "../ui/combobox";
import { Kbd } from "../ui/kbd";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarHeaderIconButton } from "./SidebarThreadHeader";

type FilterItem =
  | {
      readonly kind: "host";
      readonly value: string;
      readonly label: string;
      readonly host: HostFilterOption;
    }
  | {
      readonly kind: "project";
      readonly value: string;
      readonly label: string;
      readonly project: SidebarProjectSnapshot;
      /** Every member is on a host the filter hides, so choosing it shows nothing. */
      readonly onHiddenHosts: boolean;
    };

interface FilterGroup {
  readonly value: "hosts" | "projects";
  readonly label: string;
  readonly items: ReadonlyArray<FilterItem>;
}

export interface SidebarFilterProps {
  readonly hosts: ReadonlyArray<HostFilterOption>;
  readonly chosenHostIds: ReadonlyArray<EnvironmentId>;
  readonly onHostsChange: (environmentIds: ReadonlyArray<EnvironmentId>) => void;
  readonly projects: ReadonlyArray<SidebarProjectSnapshot>;
  readonly chosenProjects: ReadonlyArray<SidebarProjectSnapshot>;
  readonly onProjectsChange: (projectKeys: ReadonlyArray<string>) => void;
  /** Where a project lives, named only when projects span hosts. */
  readonly projectHostsLabel: (project: SidebarProjectSnapshot) => string | null;
  readonly onProjectContextMenu: (
    event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLInputElement>,
    project: SidebarProjectSnapshot,
  ) => void;
}

const hostValue = (environmentId: EnvironmentId) => `host:${environmentId}`;
const projectValue = (projectKey: string) => `project:${projectKey}`;

export function HostConnectionIcon(props: { host: HostFilterOption; className?: string }) {
  return isHostReachable(props.host.connectionState) ? (
    <ServerIcon className={props.className} />
  ) : (
    <CloudOffIcon className={props.className} />
  );
}

/**
 * Whether the filter menu is open. Kept out of the Sidebar's own state: opening the menu would
 * otherwise re-render every thread row.
 */
const useSidebarFilterMenuStore = create<{ readonly open: boolean }>(() => ({ open: false }));

export function setSidebarFilterMenuOpen(open: boolean) {
  useSidebarFilterMenuStore.setState({ open });
}

/** One filter for the thread list: hosts and projects, each any number or all. */
export function SidebarFilterMenu(props: SidebarFilterProps) {
  const gt = useGT();
  const open = useSidebarFilterMenuStore((store) => store.open);
  const highlightedRef = useRef<FilterItem | null>(null);
  const showHosts = props.hosts.length > 1 || props.chosenHostIds.length > 0;
  const groups: FilterGroup[] = [
    ...(showHosts
      ? [
          {
            value: "hosts" as const,
            label: gt`Hosts`,
            items: props.hosts.map((host): FilterItem => ({
              kind: "host",
              value: hostValue(host.environmentId),
              label: host.label,
              host,
            })),
          },
        ]
      : []),
    {
      value: "projects" as const,
      label: gt`Projects`,
      // Projects on shown hosts first; the rest stay pickable, greyed with their hosts.
      items: props.projects
        .map((project): FilterItem => ({
          kind: "project",
          value: projectValue(project.projectKey),
          label: project.displayName,
          project,
          onHiddenHosts: !hostFilterShowsProject(
            project.memberProjectRefs.map((ref) => ref.environmentId),
            props.chosenHostIds,
          ),
        }))
        .sort(
          (left, right) =>
            Number(left.kind === "project" && left.onHiddenHosts) -
            Number(right.kind === "project" && right.onHiddenHosts),
        ),
    },
  ];
  const allItems = groups.flatMap((group) => group.items);
  const hostNames = (project: SidebarProjectSnapshot) =>
    [
      ...new Set(
        project.memberProjectRefs.flatMap(
          (ref) =>
            props.hosts.find((host) => host.environmentId === ref.environmentId)?.label ?? [],
        ),
      ),
    ].join(", ");
  // Every row starts checked: a checked row is shown, so one click hides a host or project.
  const allHostIds = props.hosts.map((host) => host.environmentId);
  const allProjectKeys = props.projects.map((project) => project.projectKey);
  const shownHostIds = props.chosenHostIds.length === 0 ? allHostIds : props.chosenHostIds;
  const shownProjectKeys =
    props.chosenProjects.length === 0
      ? allProjectKeys
      : props.chosenProjects.map((project) => project.projectKey);
  const shownValues = new Set([
    ...shownHostIds.map(hostValue),
    ...shownProjectKeys.map(projectValue),
  ]);
  const selected = allItems.filter((item) => shownValues.has(item.value));
  // A facet showing every value is stored as no filter; one that would show nothing keeps its last value.
  const apply = (items: ReadonlyArray<FilterItem>) => {
    const hosts = items.flatMap((item) => (item.kind === "host" ? [item.host.environmentId] : []));
    const projects = items.flatMap((item) =>
      item.kind === "project" ? [item.project.projectKey] : [],
    );
    const nextHosts = hosts.length === allHostIds.length ? [] : hosts;
    const nextProjects = projects.length === allProjectKeys.length ? [] : projects;
    if (
      hosts.length > 0 &&
      (nextHosts.length !== props.chosenHostIds.length ||
        nextHosts.some((id, index) => id !== props.chosenHostIds[index]))
    ) {
      props.onHostsChange(nextHosts);
    }
    if (
      projects.length > 0 &&
      (nextProjects.length !== props.chosenProjects.length ||
        nextProjects.some((key, index) => key !== props.chosenProjects[index]?.projectKey))
    ) {
      props.onProjectsChange(nextProjects);
    }
  };
  const isSoleShown = (item: FilterItem) =>
    item.kind === "host"
      ? shownHostIds.length === 1 && shownHostIds[0] === item.host.environmentId
      : shownProjectKeys.length === 1 && shownProjectKeys[0] === item.project.projectKey;
  // "Only" narrows the item's own facet to it; on the one value left shown it brings back the facet's
  // every value. The other facet stays as it is.
  const only = (item: FilterItem) => {
    if (isSoleShown(item)) {
      if (item.kind === "host") props.onHostsChange([]);
      else props.onProjectsChange([]);
      return;
    }
    apply([...selected.filter((candidate) => candidate.kind !== item.kind), item]);
  };
  const hiddenHostCount = props.hosts.length - shownHostIds.length;
  const hiddenProjectCount = props.projects.length - shownProjectKeys.length;
  const activeCount = hiddenHostCount + hiddenProjectCount;
  const hosts = hiddenHostCount;
  const projects = hiddenProjectCount;
  const triggerLabel =
    activeCount === 0
      ? gt`Filter threads`
      : projects === 0
        ? gt`Hiding ${plural({ hosts }, { one: part`${{ hosts }} host`, other: part`${{ hosts }} hosts` })}`
        : hosts === 0
          ? gt`Hiding ${plural({ projects }, { one: part`${{ projects }} project`, other: part`${{ projects }} projects` })}`
          : gt`Hiding ${plural({ hosts }, { one: part`${{ hosts }} host`, other: part`${{ hosts }} hosts` })} and ${plural({ projects }, { one: part`${{ projects }} project`, other: part`${{ projects }} projects` })}`;

  return (
    <Combobox<FilterItem, true>
      multiple
      items={groups}
      autoHighlight
      itemToStringLabel={(item) => item.label}
      isItemEqualToValue={(a, b) => a.value === b.value}
      value={selected}
      onValueChange={(items) => apply(items)}
      open={open}
      onOpenChange={(open, eventDetails) => {
        if (eventDetails.isCanceled) return;
        setSidebarFilterMenuOpen(open);
      }}
      onItemHighlighted={(item) => {
        highlightedRef.current = item ?? null;
      }}
    >
      <ComboboxTrigger render={<SidebarHeaderIconButton label={triggerLabel} />}>
        <ListFilterIcon className="size-4" />
        {activeCount > 0 ? (
          <span className="pointer-events-none absolute -top-0.5 -right-0.5 grid h-3.5 min-w-3.5 place-items-center rounded-full bg-primary px-0.5 text-4xs leading-none font-semibold text-primary-foreground tabular-nums">
            {activeCount}
          </span>
        ) : null}
      </ComboboxTrigger>
      <ComboboxPopup
        align="end"
        collisionAvoidance={{ side: "flip", align: "shift" }}
        className="w-[min(20rem,var(--available-width))] overflow-hidden"
        finalFocus={(closeType) => closeType === "keyboard"}
      >
        <ComboboxSearchInput
          aria-label={gt`Filter hosts and projects`}
          placeholder={gt`Filter hosts and projects...`}
          onKeyDown={(event) => {
            if (event.defaultPrevented || event.nativeEvent.isComposing) return;
            const item = highlightedRef.current;
            if (!item) return;
            if (event.key === "Enter" && event.shiftKey) {
              event.preventDefault();
              event.stopPropagation();
              only(item);
              return;
            }
            if (
              item.kind === "project" &&
              (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10"))
            ) {
              props.onProjectContextMenu(event, item.project);
            }
          }}
        />
        <ComboboxEmpty>{gt`No matching hosts or projects.`}</ComboboxEmpty>
        <ComboboxList aria-multiselectable scrollAreaClassName="max-h-[min(22rem,60vh)]">
          {(group: FilterGroup) => (
            <ComboboxGroup key={group.value} items={group.items}>
              <ComboboxGroupLabel>{group.label}</ComboboxGroupLabel>
              <ComboboxCollection>
                {(item: FilterItem) => (
                  <SidebarFilterRow
                    key={item.value}
                    item={item}
                    isChosen={shownValues.has(item.value)}
                    isSoleShown={isSoleShown(item)}
                    hostsLabel={
                      item.kind !== "project"
                        ? null
                        : item.onHiddenHosts
                          ? hostNames(item.project)
                          : props.projectHostsLabel(item.project)
                    }
                    onOnly={() => only(item)}
                    onContextMenu={(event) => {
                      if (item.kind === "project") props.onProjectContextMenu(event, item.project);
                    }}
                  />
                )}
              </ComboboxCollection>
            </ComboboxGroup>
          )}
        </ComboboxList>
        <div className="flex items-center gap-1.5 border-t border-border/70 px-3 py-1.5 text-xs text-muted-foreground">
          <Kbd>Enter</Kbd>
          <span>{gt({ context: "filter key hint" })`toggle`}</span>
          <Kbd>Shift+Enter</Kbd>
          <span>{gt({ context: "filter key hint" })`only`}</span>
          <span className="flex-1" />
          {activeCount > 0 ? (
            <Button
              size="xs"
              variant="ghost-muted"
              onClick={() => {
                props.onHostsChange([]);
                props.onProjectsChange([]);
              }}
            >
              {gt`Show all`}
            </Button>
          ) : null}
        </div>
      </ComboboxPopup>
    </Combobox>
  );
}

function SidebarFilterRow(props: {
  item: FilterItem;
  isChosen: boolean;
  isSoleShown: boolean;
  hostsLabel: string | null;
  onOnly: () => void;
  onContextMenu: (event: MouseEvent<HTMLElement>) => void;
}) {
  const gt = useGT();
  const { item } = props;
  // What a click does comes first; the wording is a placeholder the user words.
  const onlyLabel = props.isSoleShown
    ? item.kind === "host"
      ? gt`Show all hosts`
      : gt`Show all projects`
    : gt`Show only ${{ value: item.label }}`;
  const meta =
    item.kind === "host" ? (
      isHostReachable(item.host.connectionState) ? null : (
        <HostStateLabel host={item.host} />
      )
    ) : (
      props.hostsLabel
    );
  return (
    <ComboboxItem
      value={item}
      selectedFill={false}
      className="group/filter-row"
      onContextMenu={props.onContextMenu}
    >
      <span
        aria-hidden
        className={cn(
          "grid size-4 shrink-0 place-items-center rounded-sm border border-input",
          props.isChosen && "border-primary bg-primary text-primary-foreground",
        )}
      >
        {props.isChosen ? <CheckIcon className="size-3 text-current" strokeWidth={3} /> : null}
      </span>
      {item.kind === "host" ? (
        <HostConnectionIcon host={item.host} className="size-4" />
      ) : (
        <ProjectFavicon
          project={item.project}
          fallbackProjects={groupIconFallbacks(item.project.memberProjects, item.project)}
          className="size-4 shrink-0"
        />
      )}
      <span
        className={cn(
          "min-w-0 flex-1 truncate text-sm",
          props.isChosen && "font-medium text-foreground",
          item.kind === "project" &&
            item.onHiddenHosts &&
            !props.isChosen &&
            "text-muted-foreground",
        )}
      >
        {item.label}
      </span>
      {meta ? (
        <span className="shrink-0 truncate text-xs text-muted-foreground group-data-highlighted/filter-row:hidden">
          {meta}
        </span>
      ) : null}
      <SharedTooltipTrigger
        label={onlyLabel}
        render={
          <Button
            size="micro"
            variant="outline"
            tabIndex={-1}
            aria-label={onlyLabel}
            className="hidden shrink-0 group-data-highlighted/filter-row:inline-flex"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              props.onOnly();
            }}
          />
        }
      >
        {props.isSoleShown
          ? gt({ context: "filter: show every value again" })`All`
          : gt({ context: "filter to only this value" })`Only`}
      </SharedTooltipTrigger>
    </ComboboxItem>
  );
}

function HostStateLabel(props: { host: HostFilterOption }) {
  const gt = useGT();
  switch (props.host.connectionState) {
    case "connecting":
      return <>{gt`Connecting`}</>;
    case "reconnecting":
      return <>{gt`Reconnecting`}</>;
    case "error":
      return <>{gt`Connection failed`}</>;
    case "unsupported":
      return <>{gt`Unsupported`}</>;
    case "available":
      return <>{gt`Not connected`}</>;
    case "offline":
      return <>{gt`Offline`}</>;
    case "connected":
      return null;
  }
}

/** The active filter on the sidebar itself: one chip per facet naming what it hides, each removable. */
export function SidebarActiveFilters(props: {
  hiddenHosts: ReadonlyArray<HostFilterOption>;
  hiddenProjects: ReadonlyArray<SidebarProjectSnapshot>;
  onClearHosts: () => void;
  onClearProjects: () => void;
  onClearAll: () => void;
  onOpen: () => void;
}) {
  const gt = useGT();
  if (props.hiddenHosts.length === 0 && props.hiddenProjects.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-1 pt-1.5" role="group" aria-label={gt`Filter`}>
      {props.hiddenHosts.length > 0 ? (
        <FilterChip
          icon={<EyeOffIcon className="size-3.5" />}
          facet={props.hiddenHosts.length === 1 ? gt`Hidden host` : gt`Hidden hosts`}
          values={props.hiddenHosts.map((host) => host.label)}
          muted
          removeLabel={gt`Show all hosts`}
          onOpen={props.onOpen}
          onRemove={props.onClearHosts}
        />
      ) : null}
      {props.hiddenProjects.length > 0 ? (
        <FilterChip
          icon={<EyeOffIcon className="size-3.5" />}
          facet={props.hiddenProjects.length === 1 ? gt`Hidden project` : gt`Hidden projects`}
          values={props.hiddenProjects.map((project) => project.displayName)}
          muted
          removeLabel={gt`Show all projects`}
          onOpen={props.onOpen}
          onRemove={props.onClearProjects}
        />
      ) : null}
      {props.hiddenHosts.length > 0 && props.hiddenProjects.length > 0 ? (
        <Button size="xs" variant="ghost-muted" onClick={props.onClearAll}>
          {gt`Show all`}
        </Button>
      ) : null}
    </div>
  );
}

function FilterChip(props: {
  icon: ReactNode;
  facet: string;
  values: ReadonlyArray<string>;
  muted: boolean;
  removeLabel: string;
  onOpen: () => void;
  onRemove: () => void;
}) {
  const gt = useGT();
  const [first, ...rest] = props.values;
  const shown =
    rest.length === 0
      ? first
      : props.values.length === 2
        ? props.values.join(", ")
        : `${first} +${rest.length}`;
  return (
    <span
      className={cn(
        "inline-flex h-6 max-w-full min-w-0 items-center rounded-md border border-sidebar-border text-xs",
        props.muted
          ? "text-sidebar-muted-foreground"
          : "bg-sidebar-row-hover text-sidebar-foreground",
      )}
    >
      <SharedTooltipTrigger
        label={gt`Change filter: ${{ facet: props.facet }} ${{ values: props.values.join(", ") }}`}
        render={
          <button
            type="button"
            aria-label={gt`${{ facet: props.facet }}: ${{ values: props.values.join(", ") }}`}
            className="flex h-full min-w-0 cursor-pointer items-center gap-1.5 rounded-l-md pr-1 pl-1.5 outline-none hover:bg-sidebar-row-hover focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset"
            onClick={props.onOpen}
          />
        }
      >
        <span className="flex shrink-0 text-(--sidebar-icon-color)">{props.icon}</span>
        <span className="min-w-0 truncate">{shown}</span>
      </SharedTooltipTrigger>
      <SharedTooltipTrigger
        label={props.removeLabel}
        render={
          <button
            type="button"
            aria-label={props.removeLabel}
            className="grid h-full w-5 shrink-0 cursor-pointer place-items-center rounded-r-md text-sidebar-muted-foreground outline-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset"
            onClick={props.onRemove}
          />
        }
      >
        <XIcon className="size-3" />
      </SharedTooltipTrigger>
    </span>
  );
}

/** A chosen host this client cannot reach: its threads are not known, and it can be retried. */
export function SidebarUnreachableHost(props: {
  host: HostFilterOption;
  hasKnownThreads: boolean;
}) {
  const gt = useGT();
  const retry = useAtomCommand(environmentCatalog.retryNow);
  const reconnecting = props.host.connectionState === "reconnecting";
  const retryLabel = reconnecting
    ? gt`Retry ${{ host: props.host.label }} now`
    : gt`Reconnect ${{ host: props.host.label }}`;
  return (
    <div
      role="status"
      className="mx-1 mb-1 flex flex-col gap-0.5 rounded-md border border-sidebar-border py-1 ps-2 pe-1 text-xs"
    >
      <div className="flex min-w-0 items-center gap-2">
        <CloudOffIcon className="size-3.5 shrink-0 text-(--sidebar-icon-color)" />
        <span className="min-w-0 flex-1 truncate font-medium text-sidebar-foreground">
          {props.host.label}
        </span>
        <SidebarHeaderIconButton
          label={retryLabel}
          disabled={props.host.connectionState === "connecting"}
          onClick={() => void retry(props.host.environmentId)}
        >
          <RefreshCwIcon className="size-4" />
        </SidebarHeaderIconButton>
      </div>
      <span className="ps-5.5 text-sidebar-muted-foreground">
        <HostStateLabel host={props.host} />
        {" · "}
        {props.hasKnownThreads ? gt`last known threads` : gt`threads unknown`}
      </span>
    </div>
  );
}
