import { Combobox as ComboboxPrimitive } from "@base-ui/react/combobox";
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import {
  hostFilterShowsProject,
  isHostReachable,
  showOnlyValue,
  shownValues,
  toggleAllHidden,
  toggleHiddenValue,
  type HostFilterOption,
} from "@t3tools/client-runtime/state/host-filter";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  CheckIcon,
  CloudOffIcon,
  EyeOffIcon,
  FolderIcon,
  ListFilterIcon,
  MinusIcon,
  RefreshCwIcon,
  ServerIcon,
  XIcon,
} from "lucide-react";
import { useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { create } from "zustand";

import { contextMenuSourceOf } from "~/contextMenuSource";
import { cn } from "~/lib/utils";
import { readLocalApi } from "~/localApi";
import { useAtomCommand } from "~/state/use-atom-command";
import { textDirection } from "~/textDirection";
import { environmentCatalog } from "../../connection/catalog";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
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
      readonly key: string;
      readonly label: string;
      readonly host: HostFilterOption;
    }
  | {
      readonly kind: "project";
      readonly value: string;
      readonly key: string;
      readonly label: string;
      readonly project: SidebarProjectSnapshot;
      /** Every member is on a host the filter hides, so showing it shows nothing. */
      readonly onHiddenHosts: boolean;
    };

export interface SidebarFilterProps {
  readonly hosts: ReadonlyArray<HostFilterOption>;
  /** Hosts the thread list hides; a host added later shows. */
  readonly hiddenHostIds: ReadonlyArray<string>;
  readonly onHiddenHostsChange: (environmentIds: ReadonlyArray<string>) => void;
  readonly projects: ReadonlyArray<SidebarProjectSnapshot>;
  /** Projects the thread list hides; a project added later shows. */
  readonly hiddenProjectKeys: ReadonlyArray<string>;
  readonly onHiddenProjectsChange: (projectKeys: ReadonlyArray<string>) => void;
  /** Where a project lives, named only when projects span hosts. */
  readonly projectHostsLabel: (project: SidebarProjectSnapshot) => string | null;
  readonly onProjectSettings: (project: SidebarProjectSnapshot) => void;
}

const hostValue = (environmentId: EnvironmentId) => `host:${environmentId}`;

/** A few names whole, a long list as its first names and a count. */
function nameList(names: ReadonlyArray<string>): string {
  return names.length <= 3
    ? names.join(", ")
    : `${names.slice(0, 2).join(", ")} +${names.length - 2}`;
}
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

/**
 * One filter for the thread list over hosts and projects. Every value starts shown and a row
 * toggles it, like a spreadsheet column filter; Only shows one value of its group.
 */
export function SidebarFilterMenu(props: SidebarFilterProps) {
  const gt = useGT();
  const open = useSidebarFilterMenuStore((store) => store.open);
  const highlightedRef = useRef<FilterItem | null>(null);
  const hostIds = props.hosts.map((host) => host.environmentId);
  const projectKeys = props.projects.map((project) => project.projectKey);
  const shownHosts = shownValues(hostIds, props.hiddenHostIds);
  const showHosts = props.hosts.length > 1 || shownHosts !== null;
  const hostItems = showHosts
    ? props.hosts.map((host): FilterItem => ({
        kind: "host",
        value: hostValue(host.environmentId),
        key: host.environmentId,
        label: host.label,
        host,
      }))
    : [];
  // Projects on shown hosts first; the rest stay listed, greyed with their hosts.
  const projectItems = props.projects
    .map((project): FilterItem => ({
      kind: "project",
      value: projectValue(project.projectKey),
      key: project.projectKey,
      label: project.displayName,
      project,
      onHiddenHosts: !hostFilterShowsProject(
        project.memberProjectRefs.map((ref) => ref.environmentId),
        shownHosts,
      ),
    }))
    .sort(
      (left, right) =>
        Number(left.kind === "project" && left.onHiddenHosts) -
        Number(right.kind === "project" && right.onHiddenHosts),
    );
  const allItems = [...hostItems, ...projectItems];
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
  const isHidden = (item: FilterItem) =>
    (item.kind === "host" ? props.hiddenHostIds : props.hiddenProjectKeys).includes(item.key);
  const shownItems = allItems.filter((item) => !isHidden(item));
  const hiddenItems = allItems.filter(isHidden);
  const facet = (kind: FilterItem["kind"]) =>
    kind === "host"
      ? { hidden: props.hiddenHostIds, listed: hostIds, change: props.onHiddenHostsChange }
      : {
          hidden: props.hiddenProjectKeys,
          listed: projectKeys,
          change: props.onHiddenProjectsChange,
        };
  const toggle = (item: FilterItem) => {
    const { hidden, change } = facet(item.kind);
    change(toggleHiddenValue(hidden, item.key));
  };
  const only = (item: FilterItem) => {
    const { hidden, listed, change } = facet(item.kind);
    change(showOnlyValue(hidden, listed, item.key));
  };
  const toggleGroup = (kind: FilterItem["kind"]) => {
    const { hidden, listed, change } = facet(kind);
    change(toggleAllHidden(hidden, listed));
  };
  const isOnlyShown = (item: FilterItem) => {
    const { hidden, listed } = facet(item.kind);
    const shown = shownValues(listed, hidden);
    return shown !== null && shown.length === 1 && shown[0] === item.key;
  };
  const onlyLabel = (item: FilterItem) =>
    isOnlyShown(item)
      ? item.kind === "host"
        ? gt`Show every host`
        : gt`Show every project`
      : gt`Show only ${{ value: item.label }}`;
  const openRowMenu = (
    event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLInputElement>,
    item: FilterItem,
    position: { x: number; y: number },
  ) => {
    event.preventDefault();
    event.stopPropagation();
    const api = readLocalApi();
    if (!api) return;
    const hidden = isHidden(item);
    void (async () => {
      const clicked = await settlePromise(() =>
        api.contextMenu.show(
          [
            {
              id: "only",
              label: onlyLabel(item),
              icon: item.kind === "host" ? "server" : "folder-tree",
            },
            hidden
              ? { id: "toggle", label: gt`Show ${{ value: item.label }}`, icon: "check" }
              : { id: "toggle", label: gt`Hide ${{ value: item.label }}`, icon: "eye-off" },
            ...(item.kind === "project"
              ? [{ id: "settings", label: gt`Project settings`, icon: "settings" }]
              : []),
          ],
          position,
          "nativeEvent" in event && event.type === "contextmenu"
            ? contextMenuSourceOf(event as MouseEvent<HTMLElement>)
            : "keyboard",
        ),
      );
      if (clicked._tag === "Failure") return;
      if (clicked.value === "only") only(item);
      if (clicked.value === "toggle") toggle(item);
      if (clicked.value === "settings" && item.kind === "project") {
        setSidebarFilterMenuOpen(false);
        props.onProjectSettings(item.project);
      }
    })();
  };
  const hiddenCount = hiddenItems.length;
  const triggerLabel =
    hiddenCount === 0
      ? gt`Filter threads`
      : gt`Filter threads: hiding ${{ values: nameList(hiddenItems.map((item) => item.label)) }}`;
  const groupLabel = (kind: FilterItem["kind"]) => (kind === "host" ? gt`Hosts` : gt`Projects`);

  return (
    <Combobox<FilterItem, true>
      multiple
      items={allItems}
      filteredItems={filtered}
      virtualized
      autoHighlight
      itemToStringLabel={(item) => item.label}
      isItemEqualToValue={(a, b) => a.value === b.value}
      value={shownItems}
      onValueChange={(items) => {
        const next = new Set(items.map((item) => item.value));
        const changed = allItems.find((item) => next.has(item.value) === isHidden(item));
        if (changed) toggle(changed);
      }}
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
        {hiddenCount > 0 ? (
          <span className="pointer-events-none absolute -top-0.5 -right-0.5 grid h-3.5 min-w-3.5 place-items-center rounded-full bg-primary px-0.5 text-4xs leading-none font-semibold text-primary-foreground tabular-nums">
            {hiddenCount}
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
            if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
              const row = document.getElementById(
                event.currentTarget.getAttribute("aria-activedescendant") ?? "",
              );
              const bounds = (row ?? event.currentTarget).getBoundingClientRect();
              openRowMenu(event, item, { x: bounds.left, y: bounds.bottom });
            }
          }}
        />
        <ComboboxEmpty>{gt`No matching hosts or projects.`}</ComboboxEmpty>
        <VirtualizedComboboxList
          items={keys}
          controller={controller}
          searchQuery={query}
          initialSelectedIndex={filtered.findIndex(isHidden)}
          extraData={hiddenItems}
          aria-multiselectable
          renderItem={(_, index) => {
            const item = filtered[index]!;
            const firstOfGroup = filtered[index - 1]?.kind !== item.kind;
            return (
              <div>
                {firstOfGroup ? (
                  <SidebarFilterGroupHeading
                    label={groupLabel(item.kind)}
                    toggleLabel={(all) =>
                      item.kind === "host"
                        ? all
                          ? gt`Hide all hosts`
                          : gt`Show all hosts`
                        : all
                          ? gt`Hide all projects`
                          : gt`Show all projects`
                    }
                    listed={item.kind === "host" ? hostIds : projectKeys}
                    hidden={item.kind === "host" ? props.hiddenHostIds : props.hiddenProjectKeys}
                    onToggle={() => toggleGroup(item.kind)}
                  />
                ) : null}
                <SidebarFilterRow
                  index={index}
                  count={keys.length}
                  item={item}
                  isHidden={isHidden(item)}
                  hostsLabel={
                    item.kind !== "project"
                      ? null
                      : item.onHiddenHosts
                        ? hostNames(item.project)
                        : props.projectHostsLabel(item.project)
                  }
                  onlyLabel={onlyLabel(item)}
                  onOnly={() => only(item)}
                  onContextMenu={(event) =>
                    openRowMenu(event, item, { x: event.clientX, y: event.clientY })
                  }
                />
              </div>
            );
          }}
        />
        <div className="flex items-center gap-1.5 border-t border-border/70 px-3 py-1.5 text-xs text-muted-foreground">
          <Kbd>Enter</Kbd>
          <span>{gt({ context: "filter key hint" })`hide or show`}</span>
          <Kbd>Shift+Enter</Kbd>
          <span>{gt({ context: "filter key hint" })`only`}</span>
          <span className="flex-1" />
          {hiddenCount > 0 ? (
            <Button
              size="xs"
              variant="ghost-muted"
              onClick={() => {
                props.onHiddenHostsChange([]);
                props.onHiddenProjectsChange([]);
              }}
            >
              {gt`Clear`}
            </Button>
          ) : null}
        </div>
      </ComboboxPopup>
    </Combobox>
  );
}

/** A group's heading with its own check box: all shown, some (a dash), or none. */
function SidebarFilterGroupHeading(props: {
  label: string;
  /** What a click on the check box does, given whether every value shows now. */
  toggleLabel: (all: boolean) => string;
  listed: ReadonlyArray<string>;
  hidden: ReadonlyArray<string>;
  onToggle: () => void;
}) {
  const gt = useGT();
  const shown = shownValues(props.listed, props.hidden);
  const shownCount = shown === null ? props.listed.length : shown.length;
  const all = shown === null;
  const none = shownCount === 0;
  return (
    <div className="flex items-center gap-2 px-2 pt-2 pb-1 text-xs font-medium text-muted-foreground">
      <button
        type="button"
        role="checkbox"
        aria-checked={all ? true : none ? false : "mixed"}
        aria-label={props.toggleLabel(all)}
        tabIndex={-1}
        className={cn(
          "grid size-4 shrink-0 cursor-pointer place-items-center rounded-sm border border-input outline-none",
          !none && "border-primary bg-primary text-primary-foreground",
        )}
        // Keeps focus and the highlight in the search field.
        onMouseDown={(event) => event.preventDefault()}
        onClick={props.onToggle}
      >
        {all ? (
          <CheckIcon className="size-3 text-current" strokeWidth={3} />
        ) : none ? null : (
          <MinusIcon className="size-3 text-current" strokeWidth={3} />
        )}
      </button>
      <span className="flex-1">{props.label}</span>
      <span className="font-normal tabular-nums">
        {gt`${{ shown: shownCount }} of ${{ total: props.listed.length }}`}
      </span>
    </div>
  );
}

function SidebarFilterRow(props: {
  index: number;
  count: number;
  item: FilterItem;
  isHidden: boolean;
  hostsLabel: string | null;
  onlyLabel: string;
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
          !props.isHidden && "border-primary bg-primary text-primary-foreground",
        )}
      >
        {props.isHidden ? null : <CheckIcon className="size-3 text-current" strokeWidth={3} />}
      </span>
      <span className={cn("flex shrink-0", props.isHidden && "opacity-50")}>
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
      </span>
      <span
        className={cn(
          "min-w-0 flex-1 truncate text-sm",
          props.isHidden && "text-muted-foreground line-through decoration-muted-foreground/60",
          item.kind === "project" &&
            item.onHiddenHosts &&
            !props.isHidden &&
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
      <SharedTooltipTrigger
        label={props.onlyLabel}
        side="right"
        render={
          <Button
            size="micro"
            variant="outline"
            tabIndex={-1}
            aria-label={props.onlyLabel}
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
        {gt({ context: "filter to only this value" })`Only`}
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

/** What the filter hides, on the sidebar itself: one chip per group, each removable. */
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
  return (
    <div className="flex flex-wrap items-center gap-1 pt-1.5" role="group" aria-label={gt`Filter`}>
      {props.hosts.length > 0 ? (
        <FilterChip
          icon={<ServerIcon className="size-3.5" />}
          facet={gt`Hidden hosts`}
          values={props.hosts.map((host) => host.label)}
          removeLabel={gt`Show all hosts`}
          onOpen={props.onOpen}
          onRemove={props.onClearHosts}
        />
      ) : null}
      {props.projects.length > 0 ? (
        <FilterChip
          icon={<FolderIcon className="size-3.5" />}
          facet={gt`Hidden projects`}
          values={props.projects.map((project) => project.displayName)}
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
    <span className="inline-flex h-6 max-w-full min-w-0 items-center rounded-md border border-sidebar-border bg-sidebar-row-hover text-xs text-sidebar-foreground">
      <SharedTooltipTrigger
        label={gt`Change filter: ${{ facet: props.facet }} ${{ values: nameList(props.values) }}`}
        render={
          <button
            type="button"
            aria-label={gt`${{ facet: props.facet }}: ${{ values: nameList(props.values) }}`}
            className="flex h-full min-w-0 cursor-pointer items-center gap-1.5 rounded-l-md pr-1 pl-1.5 outline-none hover:bg-sidebar-row-hover focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset"
            onClick={props.onOpen}
          />
        }
      >
        <span className="flex shrink-0 text-(--sidebar-icon-color)">{props.icon}</span>
        <EyeOffIcon className="size-3 shrink-0 text-sidebar-muted-foreground" />
        <span className="min-w-0 truncate text-sidebar-muted-foreground line-through decoration-sidebar-muted-foreground/60">
          {shown}
        </span>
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

/** A shown host this client cannot reach: its threads are not known, and it can be retried. */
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
