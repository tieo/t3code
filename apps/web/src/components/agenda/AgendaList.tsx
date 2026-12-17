import {
  agendaSectionLabelsV3,
  type agendaListV3,
  type AgendaSectionIdV3,
} from "@t3tools/client-runtime/state/agenda-v3";
import {
  answerDismissTarget,
  answerRowDismiss,
  answerUndoSlot,
  type AnswerDismissEvent,
  type AnswerDismissState,
} from "@t3tools/client-runtime/state/agenda-answer-dismiss";
import { useGT, useMessages } from "gt-react";
import { Fragment, useEffect, useRef, useState } from "react";
import { HandIcon, InboxIcon, SplitIcon } from "lucide-react";
import { Button } from "../ui/button";
import { cn } from "~/lib/utils";
import { AgendaRow, AnswerUndoRow, type RowActions } from "./AgendaRows";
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
  dismiss,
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
  dismiss: {
    readonly state: AnswerDismissState;
    readonly dispatch: (event: AnswerDismissEvent) => void;
  };
}) {
  const gt = useGT();
  const m = useMessages();
  const [seen, setSeen] = useState<string | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const answers = list.sections.find((section) => section.id === "answers")?.rows ?? [];
  const slot = answerUndoSlot(
    dismiss.state,
    answers.map((row) => row.key),
  );
  const holding = slot !== null || list.sections.some((s) => s.total > 0);
  const undo = () => dismiss.dispatch({ type: slot?.state.phase === "failed" ? "retry" : "undo" });
  const focusKey = dismiss.state.phase === "idle" ? dismiss.state.focus : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves DOM focus to the row the undo window hands it to, once that row is on screen
  useEffect(() => {
    const box = scroller.current;
    if (focusKey === null || !box) return;
    const row = [...box.querySelectorAll<HTMLElement>("[data-agenda-row]")].find(
      (element) => element.dataset.agendaRow === focusKey,
    );
    if (!row) return;
    const active = box.ownerDocument.activeElement;
    if (!active || active === box.ownerDocument.body || box.contains(active)) {
      row.querySelector<HTMLElement>("[data-agenda-open]")?.focus();
    }
    dismiss.dispatch({ type: "settle" });
  });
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
        ref={scroller}
        data-agenda-scroll=""
        onKeyDown={(event) => {
          if (!slot || slot.state.phase !== "undoable") return;
          if (event.key.toLowerCase() !== "z" || !(event.ctrlKey || event.metaKey)) return;
          if (event.shiftKey || event.altKey) return;
          event.preventDefault();
          dismiss.dispatch({ type: "undo" });
        }}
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
          if (section.total === 0 && !(section.id === "answers" && slot)) return null;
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
                {section.id === "answers" && slot && slot.after === null ? (
                  <UndoSlot slot={slot} onUndo={undo} />
                ) : null}
                {section.rows.map((row) => {
                  const own =
                    section.id === "answers" && row.kind === "answer"
                      ? answerRowDismiss(dismiss.state, row.key)
                      : null;
                  return (
                    <Fragment key={row.key}>
                      <AgendaRow
                        row={row}
                        project={
                          projects && row.projectId ? (projects.get(row.projectId) ?? null) : null
                        }
                        actions={actions}
                        current={row.key === currentKey}
                        dismiss={
                          section.id === "answers" && row.kind === "answer"
                            ? {
                                pending: own?.pending ?? false,
                                error: own?.error ?? null,
                                onDismiss: () => {
                                  const target = answerDismissTarget(answers, row.key);
                                  if (target) dismiss.dispatch({ type: "dismiss", target });
                                },
                              }
                            : undefined
                        }
                      />
                      {section.id === "answers" && slot?.after === row.key ? (
                        <UndoSlot slot={slot} onUndo={undo} />
                      ) : null}
                    </Fragment>
                  );
                })}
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

function UndoSlot({
  slot,
  onUndo,
}: {
  slot: NonNullable<ReturnType<typeof answerUndoSlot>>;
  onUndo: () => void;
}) {
  const state = slot.state;
  return (
    <AnswerUndoRow
      pending={state.phase === "undoing" || state.phase === "dismissing"}
      error={state.phase === "failed" ? state.error : null}
      onUndo={onUndo}
    />
  );
}
