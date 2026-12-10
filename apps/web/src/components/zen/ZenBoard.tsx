import type {
  ZenBoard as Board,
  ZenBoardRow as Row,
  ZenBoardSectionId,
} from "@t3tools/client-runtime/state/zen-board";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { CircleHelpIcon, XIcon } from "lucide-react";
import { useEffect, useEffectEvent, useState, type ReactNode } from "react";

import { isElectron } from "~/env";
import { isEditableFocused } from "~/lib/editableFocus";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { ZenBoardProjectSheet } from "./ZenBoardProjectSheet";
import { QuietLine, ZenBoardRow, ZenMonogram } from "./ZenBoardRow";
import { ZenBoardUsage } from "./ZenBoardUsage";
import {
  zenBoardKeyRows,
  zenBoardMoveSelection,
  zenBoardVisible,
  type ZenBoardTab,
} from "./zenBoard.logic";

function useSectionTitle() {
  const gt = useGT();
  return (id: ZenBoardSectionId) => {
    switch (id) {
      case "answered":
        return gt({ context: "board section, projects the user answered" })`You answered`;
      case "need":
        return gt({ context: "board section, projects waiting on the user" })`Needs you`;
      case "new":
        return gt({ context: "board section, projects with news to read" })`New for you`;
      case "working":
        return gt({ context: "board section, projects at work or done" })`Working or done`;
      case "quiet":
        return gt({ context: "board section, projects with nothing new" })`Quiet`;
    }
  };
}

function useTabTitle() {
  const gt = useGT();
  return (tab: ZenBoardTab) => {
    switch (tab) {
      case "all":
        return gt({ context: "board filter tab, every project" })`All`;
      case "need":
        return gt({ context: "board filter tab, projects waiting on the user" })`Needs you`;
      case "new":
        return gt({ context: "board filter tab, projects with news" })`New`;
      case "working":
        return gt({ context: "board filter tab, projects at work" })`Working`;
    }
  };
}

const TABS: ReadonlyArray<ZenBoardTab> = ["all", "need", "new", "working"];

/**
 * Every project at a glance, in sections by what it needs from the user. The page that holds the
 * data and the navigation is ZenBoardPage; this draws it and handles the keys.
 */
export function ZenBoard(props: {
  board: Board;
  projectName: (row: Row) => string;
  /** The cards left after the one in view: the number Resume Zen shows. */
  left: number;
  /** Hosts whose projects are not known now, by name. */
  unknown: ReadonlyArray<string>;
  hostFilter: ReactNode;
  /** The row selected when the board opens: the project of the card he left. */
  initialSelected: string | null;
  /** The board opens from a card, so its close returns there. */
  fromZen: boolean;
  onOpenCard: (row: Row) => void;
  onOpenThread: (thread: ScopedThreadRef) => void;
  onWriteTo: (thread: ScopedThreadRef) => void;
  onResume: () => void;
  onLeave: () => void;
  onOpenUsage: () => void;
}) {
  const { board, projectName, onOpenCard, onOpenThread } = props;
  const gt = useGT();
  const sectionTitle = useSectionTitle();
  const tabTitle = useTabTitle();
  const [tab, setTab] = useState<ZenBoardTab>("all");
  const [selected, setSelected] = useState<string | null>(props.initialSelected);
  const [sheetKey, setSheetKey] = useState<string | null>(null);
  const sections = zenBoardVisible(board, tab);
  const keyRows = zenBoardKeyRows(sections);
  const sheetRow =
    board.sections.flatMap((s) => s.rows).find((row) => row.key === sheetKey) ?? null;
  const counts: Record<ZenBoardTab, number> = {
    all: board.counts.all,
    need: board.counts.need,
    new: board.counts.new,
    working: board.counts.working,
  };
  const scrollIntoView = (element: HTMLElement | null) =>
    element?.scrollIntoView({ block: "nearest" });

  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || isEditableFocused(event.target)) return;
    const target = event.target;
    if (
      target instanceof HTMLElement &&
      target.closest('[role="dialog"], [role="menu"], [data-slot$="popup"]')
    ) {
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      props.onLeave();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      setSelected(zenBoardMoveSelection(keyRows, selected, event.key === "ArrowDown" ? 1 : -1));
    } else if (
      event.key === "Enter" &&
      !(target instanceof HTMLElement && target.closest("button, a, [role=tab]"))
    ) {
      const row = keyRows.find((candidate) => candidate.key === selected);
      event.preventDefault();
      if (row === undefined) props.onResume();
      else onOpenCard(row);
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the board's keys work from anywhere on the page, as Zen's do
  useEffect(() => {
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  const empty = board.counts.all === 0;
  return (
    <div
      data-zen-board=""
      className="relative flex h-dvh min-h-0 w-full flex-col overflow-hidden bg-background text-foreground"
    >
      <header
        className={cn(
          "flex shrink-0 flex-wrap items-center gap-x-2 gap-y-2 border-b border-border py-2.5 pe-3 sm:pe-6",
          isElectron && "drag-region",
        )}
        style={{ paddingInlineStart: "max(var(--workspace-controls-left, 0px), 0.75rem)" }}
      >
        <Button
          size="icon"
          variant="ghost-muted"
          className="[-webkit-app-region:no-drag]"
          aria-label={props.fromZen ? gt`Back to Zen` : gt`Leave Zen`}
          title={props.fromZen ? gt`Back to Zen (Esc)` : gt`Leave Zen (Esc)`}
          onClick={props.onLeave}
        >
          <XIcon />
        </Button>
        <h1 className="m-0 me-2 text-base font-semibold">
          <T context="title of the Zen board">Projects</T>
        </h1>
        <div role="tablist" className="flex flex-wrap gap-0.5 [-webkit-app-region:no-drag]">
          {TABS.map((id) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              onClick={() => setTab(id)}
              className={cn(
                "inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-lg px-2.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                tab === id
                  ? "bg-foreground/10 text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {tabTitle(id)}
              <b className="font-semibold tabular-nums">{counts[id]}</b>
            </button>
          ))}
        </div>
        <span className="flex-1" />
        <div className="flex min-w-0 flex-wrap items-center gap-2 [-webkit-app-region:no-drag]">
          <ZenBoardUsage usage={board.usage} onOpenUsage={props.onOpenUsage} />
          {props.hostFilter}
          <Button
            size="sm"
            variant="secondary"
            title={gt`Go back to the card you left`}
            onClick={props.onResume}
          >
            <T context="button on the board, goes back to the Zen card">
              Resume Zen · <Var>{props.left}</Var> left
            </T>
          </Button>
        </div>
      </header>
      {props.unknown.length > 0 ? (
        <p className="m-0 flex items-center gap-2 px-6 py-1.5 text-xs text-muted-foreground">
          <CircleHelpIcon className="size-3.5 shrink-0" aria-hidden />
          <T>
            Not known now: <Var>{props.unknown.join(", ")}</Var>
          </T>
        </p>
      ) : null}
      {empty ? (
        <div className="flex min-h-0 flex-1 items-center justify-center p-6 text-lg font-medium text-muted-foreground">
          {props.unknown.length > 0 ? (
            <T>Sessions on these machines are not known now</T>
          ) : (
            <T>No sessions</T>
          )}
        </div>
      ) : (
        <div className="@container min-h-0 flex-1 overflow-y-auto px-2 pb-4 @[600px]:px-6">
          {sections.map((section) => (
            <section key={section.id} aria-label={sectionTitle(section.id)}>
              <h2 className="m-0 flex items-baseline gap-2 px-1.5 pt-4 pb-1.5 text-xs font-normal text-muted-foreground @[600px]:px-3">
                <b className="font-semibold text-foreground">{sectionTitle(section.id)}</b>
                <span className="tabular-nums">{section.rows.length}</span>
              </h2>
              {section.id === "quiet" ? (
                <div className="flex flex-col gap-1.5 px-1.5 py-1 @[600px]:px-3">
                  <div className="flex flex-wrap gap-1.5">
                    {section.rows
                      .filter((row) => row.quiet.length === 0)
                      .map((row) => (
                        <button
                          key={row.key}
                          type="button"
                          onClick={() => setSheetKey(row.key)}
                          className="inline-flex min-h-7 max-w-full cursor-pointer items-center gap-1.5 rounded-lg border border-border py-0.5 ps-1 pe-2 text-start text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                        >
                          <ZenMonogram name={projectName(row)} />
                          <span className="min-w-0 wrap-anywhere">{projectName(row)}</span>
                        </button>
                      ))}
                  </div>
                  {section.rows
                    .filter((row) => row.quiet.length > 0)
                    .map((row) => (
                      <div key={row.key} className="flex min-w-0 items-start gap-2">
                        <button
                          type="button"
                          onClick={() => setSheetKey(row.key)}
                          className="flex shrink-0 cursor-pointer items-center gap-1.5 rounded-lg text-start text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                        >
                          <ZenMonogram name={projectName(row)} />
                          <span className="max-w-40 wrap-anywhere">{projectName(row)}</span>
                        </button>
                        <div className="flex min-w-0 flex-1 flex-col gap-1 pt-0.5">
                          {row.quiet.map((line) => (
                            <QuietLine key={line.key} line={line} onOpen={onOpenThread} />
                          ))}
                        </div>
                      </div>
                    ))}
                </div>
              ) : (
                section.rows.map((row) => (
                  <ZenBoardRow
                    key={row.key}
                    row={row}
                    name={projectName(row)}
                    selected={selected === row.key}
                    scrollIntoView={scrollIntoView}
                    onOpenCard={onOpenCard}
                    onOpenProject={(opened) => setSheetKey(opened.key)}
                    onOpenThread={onOpenThread}
                    onWriteTo={props.onWriteTo}
                  />
                ))
              )}
            </section>
          ))}
        </div>
      )}
      <ZenBoardProjectSheet
        row={sheetRow}
        name={sheetRow === null ? "" : projectName(sheetRow)}
        onClose={() => setSheetKey(null)}
        onOpenThread={onOpenThread}
        onWriteTo={props.onWriteTo}
      />
    </div>
  );
}
