import { Combobox as ComboboxPrimitive } from "@base-ui/react/combobox";
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import {
  hostFilterShowsProject,
  isHostReachable,
  type HostFilterOption,
} from "@t3tools/client-runtime/state/host-filter";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  CheckIcon,
  CloudOffIcon,
  FolderIcon,
  ListFilterIcon,
  RefreshCwIcon,
  ServerIcon,
  XIcon,
} from "lucide-react";
import { useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { create } from "zustand";

import { cn } from "~/lib/utils";
import { useAtomCommand } from "~/state/use-atom-command";
import { environmentCatalog } from "../../connection/catalog";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { textDirection } from "../../textDirection";
import { useVirtualizedCombobox, VirtualizedComboboxList } from "../VirtualizedComboboxList";
import { ProjectFavicon } from "../ProjectFavicon";
import { Button } from "../ui/button";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxItem,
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
  const [query, setQuery] = useState("");
  const filter = ComboboxPrimitive.useFilter();
  const controller = useVirtualizedCombobox();
  const normalized = query.trim().normalize("NFC");
  const filtered = !normalized
    ? allItems
    : allItems.filter((item) => filter.contains(item.label.normalize("NFC"), normalized));
  const keys = filtered.map((item) => item.value);
  const hostNames = (project: SidebarProjectSnapshot) =>
    [
      ...new Set(
        project.memberProjectRefs.flatMap(
          (ref) =>
            props.hosts.find((host) => host.environmentId === ref.environmentId)?.label ?? [],
        ),
      ),
    ].join(", ");
  const chosenValues = new Set([
    ...props.chosenHostIds.map(hostValue),
    ...props.chosenProjects.map((project) => projectValue(project.projectKey)),
  ]);
  const selected = allItems.filter((item) => chosenValues.has(item.value));
  const apply = (items: ReadonlyArray<FilterItem>) => {
    const hosts = items.flatMap((item) => (item.kind === "host" ? [item.host.environmentId] : []));
    const projects = items.flatMap((item) =>
      item.kind === "project" ? [item.project.projectKey] : [],
    );
    if (
      hosts.length !== props.chosenHostIds.length ||
      hosts.some((id, index) => id !== props.chosenHostIds[index])
    ) {
      props.onHostsChange(hosts);
    }
    if (
      projects.length !== props.chosenProjects.length ||
      projects.some((key, index) => key !== props.chosenProjects[index]?.projectKey)
    ) {
      props.onProjectsChange(projects);
    }
  };
  // "Only" narrows the item's own facet to it and leaves the other facet as it is.
  const only = (item: FilterItem) =>
    apply([...selected.filter((candidate) => candidate.kind !== item.kind), item]);
  const activeCount = selected.length;
  const triggerLabel =
    activeCount === 0
      ? gt`Filter threads`
      : gt`Filtered by ${{ values: selected.map((item) => item.label).join(", ") }}`;

  return (
    <Combobox<FilterItem, true>
      multiple
      items={allItems}
      filteredItems={filtered}
      virtualized
      autoHighlight
      itemToStringLabel={(item) => item.label}
      isItemEqualToValue={(a, b) => a.value === b.value}
      value={selected}
      onValueChange={(items) => apply(items)}
      open={open}
      onOpenChange={(open, eventDetails) => {
        if (eventDetails.isCanceled) return;
        if (!open) {
          setQuery("");
          controller.clearHighlight();
          highlightedRef.current = null;
        }
        setSidebarFilterMenuOpen(open);
      }}
      onItemHighlighted={(item, details) => {
        controller.onItemHighlighted(open, item?.value, details);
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
          value={query}
          onChange={(event) => setQuery(event.target.value)}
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
        <VirtualizedComboboxList
          items={keys}
          controller={controller}
          searchQuery={query}
          initialSelectedIndex={filtered.findIndex((item) => chosenValues.has(item.value))}
          extraData={selected}
          aria-multiselectable
          renderItem={(_, index) => {
            const item = filtered[index]!;
            const heading =
              filtered[index - 1]?.kind !== item.kind
                ? groups.find((group) => group.items[0]?.kind === item.kind)?.label
                : undefined;
            return (
              <div>
                {heading && (
                  <div className="px-2 pt-2 pb-1 font-medium text-muted-foreground text-xs">
                    {heading}
                  </div>
                )}
                <SidebarFilterRow
                  index={index}
                  count={keys.length}
                  item={item}
                  isChosen={chosenValues.has(item.value)}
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
              </div>
            );
          }}
        />
        <div className="flex items-center gap-1.5 border-t border-border/70 px-3 py-1.5 text-xs text-muted-foreground">
          <Kbd>Enter</Kbd>
          <span>{gt({ context: "filter key hint" })`toggle`}</span>
          <Kbd>Shift+Enter</Kbd>
          <span>{gt({ context: "filter key hint" })`only`}</span>
          <span className="flex-1" />
          {activeCount > 0 ? (
            <Button size="xs" variant="ghost-muted" onClick={() => apply([])}>
              {gt`Clear`}
            </Button>
          ) : null}
        </div>
      </ComboboxPopup>
    </Combobox>
  );
}

function SidebarFilterRow(props: {
  index: number;
  count: number;
  item: FilterItem;
  isChosen: boolean;
  hostsLabel: string | null;
  onOnly: () => void;
  onContextMenu: (event: MouseEvent<HTMLElement>) => void;
}) {
  const gt = useGT();
  const { item } = props;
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
      index={props.index}
      aria-posinset={props.index + 1}
      aria-setsize={props.count}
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
          defer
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
        dir={item.kind === "project" ? textDirection(item.label) : undefined}
      >
        {item.label}
      </span>
      {meta ? (
        <span className="shrink-0 truncate text-xs text-muted-foreground group-data-highlighted/filter-row:hidden">
          {meta}
        </span>
      ) : null}
      <Button
        size="micro"
        variant="outline"
        tabIndex={-1}
        className="hidden shrink-0 group-data-highlighted/filter-row:inline-flex"
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          props.onOnly();
        }}
      >
        {gt({ context: "filter to only this value" })`Only`}
      </Button>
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

/** The active filter on the sidebar itself: one chip per facet, each removable. */
export function SidebarActiveFilters(props: {
  hosts: ReadonlyArray<HostFilterOption>;
  projects: ReadonlyArray<SidebarProjectSnapshot>;
  onClearHosts: () => void;
  onClearProjects: () => void;
  onClearAll: () => void;
  onOpen: () => void;
}) {
  const gt = useGT();
  if (props.hosts.length === 0 && props.projects.length === 0) return null;
  const anyUnreachable = props.hosts.some((host) => !isHostReachable(host.connectionState));
  return (
    <div className="flex flex-wrap items-center gap-1 pt-1.5" role="group" aria-label={gt`Filter`}>
      {props.hosts.length > 0 ? (
        <FilterChip
          icon={
            anyUnreachable ? (
              <CloudOffIcon className="size-3.5" />
            ) : (
              <ServerIcon className="size-3.5" />
            )
          }
          facet={props.hosts.length === 1 ? gt`Host` : gt`Hosts`}
          values={props.hosts.map((host) => host.label)}
          muted={anyUnreachable}
          removeLabel={gt`Show all hosts`}
          onOpen={props.onOpen}
          onRemove={props.onClearHosts}
        />
      ) : null}
      {props.projects.length > 0 ? (
        <FilterChip
          icon={
            props.projects.length === 1 ? (
              <ProjectFavicon
                project={props.projects[0]!}
                fallbackProjects={groupIconFallbacks(
                  props.projects[0]!.memberProjects,
                  props.projects[0]!,
                )}
                className="size-3.5"
              />
            ) : (
              <FolderIcon className="size-3.5" />
            )
          }
          facet={props.projects.length === 1 ? gt`Project` : gt`Projects`}
          values={props.projects.map((project) => project.displayName)}
          muted={false}
          removeLabel={gt`Show all projects`}
          onOpen={props.onOpen}
          onRemove={props.onClearProjects}
        />
      ) : null}
      {props.hosts.length > 0 && props.projects.length > 0 ? (
        <Button size="xs" variant="ghost-muted" onClick={props.onClearAll}>
          {gt`Clear`}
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
