import {
  entryHasNewResult,
  requestsView,
  type RequestsEntry,
} from "@t3tools/client-runtime/state/info-items";
import type { ZenOpenItem } from "@t3tools/client-runtime/state/zen-queue";
import { T, useGT, Var } from "gt-react";
import {
  CheckCheckIcon,
  CircleHelpIcon,
  FlagIcon,
  InboxIcon,
  LoaderCircleIcon,
  SignpostIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "~/components/WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "~/components/WorkspacePageContainer";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { isElectron } from "~/env";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { useEnvironments } from "~/state/environments";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { SidebarInset, useSidebar } from "../ui/sidebar";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { useOpenRequests } from "../zen/useZenQueue";
import { LoneInfoCard, RequestCard, SeenInfoRow } from "./RequestCard";
import { StatusStrip } from "./StatusStrip";
import { useInfoItems } from "./useInfoItems";

type Filter = "all" | "needs" | "new";

function EntryCard({ entry }: { entry: RequestsEntry<ZenOpenItem> }) {
  return entry.kind === "request" ? (
    <RequestCard request={entry.request} info={entry.info} />
  ) : (
    <LoneInfoCard item={entry.item} />
  );
}

function Section({
  icon,
  title,
  count,
  children,
}: {
  icon: ReactNode;
  title: ReactNode;
  count: number;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-2">
      <h2 className="m-0 flex items-center gap-2 px-1 text-xs font-medium text-muted-foreground [&_svg]:size-3.5">
        {icon}
        {title}
        <span className="text-muted-foreground/70 tabular-nums">{count}</span>
      </h2>
      {children}
    </section>
  );
}

/** Every request of the user's with what came of it, what needs the user, and new results. */
export function RequestsPage() {
  const gt = useGT();
  const info = useInfoItems();
  const open = useOpenRequests();
  const { environments } = useEnvironments();
  const { isMobile, open: sidebarOpen } = useSidebar();
  const [filter, setFilter] = useState<Filter>("all");
  // A result seen while this page is open stays among the new ones, so nothing jumps away.
  const [openedAt] = useState(() => new Date().toISOString());

  const view = requestsView({ openItems: open.items, items: info.items, turnEnds: info.turnEnds });
  const isNew = (entry: RequestsEntry<ZenOpenItem>) => {
    if (entryHasNewResult(entry)) return true;
    const result = entry.kind === "request" ? entry.info.result : entry.item;
    return (result?.seenAt ?? "") >= openedAt;
  };
  const onlyNew = filter === "new";
  const needs = view.needs;
  const openEntries = onlyNew ? view.open.filter(isNew) : view.open;
  const newResults = view.results.filter(isNew);
  const earlier = view.results.filter((entry) => !isNew(entry));
  // Decisions and actions count under Needs you, so New results counts results only.
  const newCount = [...view.open, ...view.results].filter(isNew).length;
  const allCount = view.needs.length + view.open.length + view.results.length;

  const unknownNames = [...new Set([...info.unknown, ...open.unknown])].map(
    (id) => environments.find((environment) => environment.environmentId === id)?.label ?? id,
  );
  const showNeeds = filter !== "new" && needs.length > 0;
  const showOpen = filter !== "needs" && openEntries.length > 0;
  const showNew = filter !== "needs" && newResults.length > 0;
  const showEarlier = filter === "all" && earlier.length > 0;
  const nothing = !showNeeds && !showOpen && !showNew && !showEarlier;

  return (
    <SidebarInset
      {...workspaceAreaProps("requests", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <WorkspacePageHeader electron={isElectron} className="relative bg-background">
        <WorkspaceBreadcrumb ariaLabel={gt`Requests breadcrumb`}>
          <WorkspaceBreadcrumbItem current>
            <h1 className="truncate">
              <T context="page title, the user's requests to agents">Requests</T>
            </h1>
          </WorkspaceBreadcrumbItem>
        </WorkspaceBreadcrumb>
      </WorkspacePageHeader>
      {/* On a wide window the sidebar carries the strip. */}
      {isMobile || !sidebarOpen ? (
        <StatusStrip className="shrink-0 border-b border-border/60 px-4 pt-1 pb-2.5" />
      ) : null}
      <div className="topbar-scroll-fade scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
        <WorkspacePageContainer className="min-h-full gap-5 pt-3">
          <ToggleGroup
            aria-label={gt`Show`}
            value={[filter]}
            onValueChange={(next) => {
              const value = next[0];
              if (value === "all" || value === "needs" || value === "new") setFilter(value);
            }}
          >
            <ToggleGroupItem value="all">
              <T context="filter, every request and result">
                All <Var>{allCount}</Var>
              </T>
            </ToggleGroupItem>
            <ToggleGroupItem value="needs">
              <SignpostIcon />
              <T>
                Needs you <Var>{view.needs.length}</Var>
              </T>
            </ToggleGroupItem>
            <ToggleGroupItem value="new">
              <FlagIcon />
              <T>
                New results <Var>{newCount}</Var>
              </T>
            </ToggleGroupItem>
          </ToggleGroup>
          {unknownNames.length > 0 ? (
            <p className="m-0 flex items-center gap-2 text-xs text-muted-foreground">
              <CircleHelpIcon className="size-3.5 shrink-0" aria-hidden />
              <T>
                Not known now: <Var>{unknownNames.join(", ")}</Var>
              </T>
            </p>
          ) : null}
          {showNeeds ? (
            <Section icon={<SignpostIcon />} title={<T>Needs you</T>} count={needs.length}>
              {needs.map((entry) => (
                <EntryCard key={entry.key} entry={entry} />
              ))}
            </Section>
          ) : null}
          {showOpen ? (
            <Section
              icon={<LoaderCircleIcon />}
              title={<T context="section of requests still being worked on">Open</T>}
              count={openEntries.length}
            >
              {openEntries.map((entry) => (
                <EntryCard key={entry.key} entry={entry} />
              ))}
            </Section>
          ) : null}
          {showNew ? (
            <Section
              icon={<FlagIcon />}
              title={<T context="section of results about no request">Other results</T>}
              count={newResults.length}
            >
              {newResults.map((entry) => (
                <EntryCard key={entry.key} entry={entry} />
              ))}
            </Section>
          ) : null}
          {showEarlier ? (
            <Section icon={<CheckCheckIcon />} title={<T>Seen</T>} count={earlier.length}>
              {earlier.map((entry) =>
                entry.kind === "item" ? (
                  <SeenInfoRow key={entry.key} item={entry.item} />
                ) : (
                  <EntryCard key={entry.key} entry={entry} />
                ),
              )}
            </Section>
          ) : null}
          {nothing ? (
            <Empty className="flex-1">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <InboxIcon />
                </EmptyMedia>
                <EmptyTitle>
                  {filter === "needs" ? (
                    <T>Nothing needs you</T>
                  ) : filter === "new" ? (
                    <T>No new results</T>
                  ) : (
                    <T>No open requests</T>
                  )}
                </EmptyTitle>
              </EmptyHeader>
            </Empty>
          ) : null}
        </WorkspacePageContainer>
      </div>
    </SidebarInset>
  );
}
