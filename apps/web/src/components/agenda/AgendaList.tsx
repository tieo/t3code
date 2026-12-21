import { agendaRowSource } from "@t3tools/client-runtime/state/agenda";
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
import { Fragment, useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import { InboxIcon } from "lucide-react";
import { Button } from "../ui/button";
import { AgendaRow, AnswerUndoRow, type RowActions } from "./AgendaRows";

type List = ReturnType<typeof agendaListV3>;

export function AgendaListView({
  list,
  listPosition,
  later,
  currentKey,
  projects,
  actions,
  onMore,
  empty,
  loading = false,
  dismiss,
}: {
  list: List;
  listPosition?: RefObject<number>;
  later?: readonly string[];
  currentKey: string | null;
  /** Project names by project id, shown on rows in All projects only. */
  projects: ReadonlyMap<string, string> | null;
  actions: RowActions;
  onMore: (section: AgendaSectionIdV3, shown: number) => void;
  /** False while the rows are not known yet. */
  empty: boolean;
  /** True while at least one host the scope reads has not answered yet. */
  loading?: boolean;
  dismiss: {
    readonly state: AnswerDismissState;
    readonly dispatch: (event: AnswerDismissEvent) => void;
  };
}) {
  const gt = useGT();
  const m = useMessages();
  const scroller = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep the list scroll position when a card replaces its DOM
  useLayoutEffect(() => {
    const box = scroller.current;
    if (!box || !listPosition) return;
    box.scrollTop = listPosition.current;
    return () => {
      listPosition.current = box.scrollTop;
    };
  }, [listPosition]);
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
        className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain"
      >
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
                <span>
                  {section.id === "works" ? gt`Agent work` : m(agendaSectionLabelsV3[section.id])}
                </span>
                <span className="tabular-nums">{section.total}</span>
              </h3>
              <ul>
                {section.id === "answers" && slot && slot.after === null ? (
                  <UndoSlot slot={slot} onUndo={undo} />
                ) : null}
                {section.rows.map((row, index) => {
                  const previous = section.rows[index - 1];
                  const sameSource =
                    previous &&
                    previous.environmentId === row.environmentId &&
                    previous.projectId === row.projectId;
                  const own =
                    section.id === "answers" && row.kind === "answer"
                      ? answerRowDismiss(dismiss.state, row.key)
                      : null;
                  return (
                    <Fragment key={row.key}>
                      <AgendaRow
                        row={row}
                        deferred={later?.includes(row.key) ?? false}
                        source={
                          projects && !sameSource
                            ? agendaRowSource(
                                row.host,
                                row.projectId
                                  ? (projects.get(
                                      JSON.stringify([row.environmentId, row.projectId]),
                                    ) ??
                                      projects.get(row.projectId) ??
                                      null)
                                  : null,
                              )
                            : null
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
        {loading ? <PlaceholderRows count={holding ? 2 : 4} /> : null}
      </div>
    </div>
  );
}

const PLACEHOLDER_TITLE = ["72%", "55%", "64%"] as const;
const PLACEHOLDER_SUB = ["28%", "22%", "34%"] as const;

/** Still placeholder rows (no shimmer) holding space for hosts that have not answered yet. */
function PlaceholderRows({ count }: { count: number }) {
  return (
    <ul data-agenda-placeholders="" aria-hidden="true" className="pointer-events-none">
      {Array.from({ length: count }, (_, i) => (
        <li key={i} className="min-h-11 border-b border-border/60 px-3 py-2">
          <div
            className="my-1 h-2.5 rounded bg-accent"
            style={{ width: PLACEHOLDER_TITLE[i % PLACEHOLDER_TITLE.length] }}
          />
          <div
            className="my-1 h-2 rounded bg-accent"
            style={{ width: PLACEHOLDER_SUB[i % PLACEHOLDER_SUB.length] }}
          />
        </li>
      ))}
    </ul>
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
