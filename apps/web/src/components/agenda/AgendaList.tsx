import {
  agendaSectionLabelsV3,
  type agendaListV3,
  type AgendaSectionIdV3,
} from "@t3tools/client-runtime/state/agenda-v3";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";
import { HandIcon, InboxIcon, SplitIcon } from "lucide-react";
import { Button } from "../ui/button";
import { cn } from "~/lib/utils";
import { AgendaRow, type RowActions } from "./AgendaRows";
import { Tip } from "./Tip";

type List = ReturnType<typeof agendaListV3>;

/** One tick per item that needs the user, then one block per later section; a drag scrubs across them. */
export function AgendaTrack({
  list,
  lit,
  onOpen,
}: {
  list: List;
  lit: string | null;
  onOpen: (key: string) => void;
}) {
  const gt = useGT();
  const ticks = list.track.ticks;
  const at = lit === null ? 0 : Math.max(0, ticks.indexOf(lit));
  const pick = (event: React.PointerEvent<HTMLDivElement>) => {
    if (ticks.length === 0) return;
    const box = event.currentTarget.getBoundingClientRect();
    const share = Math.min(0.999, Math.max(0, (event.clientY - box.top) / box.height));
    const key = ticks[Math.floor(share * ticks.length)];
    if (key !== undefined && key !== lit) onOpen(key);
  };
  return (
    <div
      role="slider"
      tabIndex={0}
      aria-label={gt`Items that need you`}
      aria-orientation="vertical"
      aria-valuemin={1}
      aria-valuemax={Math.max(1, ticks.length)}
      aria-valuenow={at + 1}
      data-agenda-track=""
      className="flex w-3 shrink-0 cursor-pointer touch-none flex-col gap-px py-2"
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        pick(event);
      }}
      onPointerMove={(event) => {
        if (event.buttons) pick(event);
      }}
      onKeyDown={(event) => {
        const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
        const key = ticks[at + step];
        if (step !== 0 && key !== undefined) {
          event.preventDefault();
          onOpen(key);
        }
      }}
    >
      {ticks.map((key, index) => (
        <span
          key={key}
          aria-hidden
          className={cn(
            "mx-auto min-h-px w-0.5 flex-1 rounded-full",
            index === at ? "bg-primary" : "bg-border",
          )}
        />
      ))}
      {list.track.blocks.map((id) => (
        <span
          key={id}
          aria-hidden
          className="mx-auto mt-1 h-3 w-1 shrink-0 rounded-full bg-muted-foreground/40"
        />
      ))}
    </div>
  );
}

export function AgendaListView({
  list,
  currentKey,
  projects,
  actions,
  onMore,
  onUnreadMessages,
  empty,
}: {
  list: List;
  currentKey: string | null;
  /** Project names by project id, shown on rows in All projects only. */
  projects: ReadonlyMap<string, string> | null;
  actions: RowActions;
  onMore: (section: AgendaSectionIdV3, shown: number) => void;
  onUnreadMessages?: (() => void) | undefined;
  /** False while the rows are not known yet. */
  empty: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const holding = list.sections.some((s) => s.total > 0);
  const [seen, setSeen] = useState<string | null>(null);
  return (
    <div className="flex min-h-0 flex-1">
      {holding ? (
        <AgendaTrack
          list={list}
          lit={currentKey ?? seen ?? list.track.ticks[0] ?? null}
          onOpen={actions.open}
        />
      ) : null}
      <div
        data-agenda-scroll=""
        onScroll={(event) => {
          const box = event.currentTarget.getBoundingClientRect();
          const first = [
            ...event.currentTarget.querySelectorAll<HTMLElement>(
              '[data-agenda-section="needs"] [data-agenda-row]',
            ),
          ].find((row) => row.getBoundingClientRect().bottom > box.top);
          const key = first?.dataset.agendaRow ?? null;
          if (key !== seen) setSeen(key);
        }}
        className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain"
      >
        {list.backlog.shown ? (
          <div className="flex items-center justify-between gap-2 border-b px-3 py-2 text-xs text-muted-foreground">
            <span>{gt`${{ count: list.backlog.count }} messages not read yet`}</span>
            {onUnreadMessages ? (
              <Button size="xs" variant="ghost" onClick={onUnreadMessages}>
                {gt`Retry`}
              </Button>
            ) : null}
          </div>
        ) : null}
        {!holding && empty ? (
          <div
            data-agenda-empty=""
            className="flex flex-col items-center gap-2 px-6 py-16 text-center text-sm text-muted-foreground"
          >
            <InboxIcon className="size-8" />
            <p>{gt`Nothing needs you`}</p>
          </div>
        ) : null}
        {list.sections.map((section) => {
          if (section.total === 0) return null;
          return (
            <section key={section.id} data-agenda-section={section.id}>
              <h3 className="sticky top-0 z-10 flex items-center gap-2 bg-muted/80 px-3 py-1.5 text-xs font-medium text-muted-foreground backdrop-blur">
                <span>{m(agendaSectionLabelsV3[section.id])}</span>
                <span className="tabular-nums">{section.total}</span>
                {section.id === "needs" ? (
                  <span className="ml-auto flex items-center gap-2 tabular-nums">
                    <Tip label={gt`Decisions`}>
                      <span className="inline-flex items-center gap-1">
                        <SplitIcon className="size-3.5" />
                        {section.counts.decide}
                      </span>
                    </Tip>
                    <Tip label={gt`Steps`}>
                      <span className="inline-flex items-center gap-1">
                        <HandIcon className="size-3.5" />
                        {section.counts.request + section.counts.act}
                      </span>
                    </Tip>
                  </span>
                ) : null}
              </h3>
              <ul>
                {section.rows.map((row) => (
                  <AgendaRow
                    key={row.key}
                    row={row}
                    project={
                      projects && row.projectId ? (projects.get(row.projectId) ?? null) : null
                    }
                    actions={actions}
                    current={row.key === currentKey}
                  />
                ))}
              </ul>
              {section.more > 0 ? (
                <Button
                  variant="ghost"
                  size="sm"
                  className="w-full"
                  onClick={() => onMore(section.id, section.rows.length)}
                >
                  {gt`${{ count: section.more }} more`}
                </Button>
              ) : null}
            </section>
          );
        })}
      </div>
    </div>
  );
}
