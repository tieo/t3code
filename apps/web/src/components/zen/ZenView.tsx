import { useNavigate } from "@tanstack/react-router";
import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react";
import {
  useEffect,
  useEffectEvent,
  useState,
  useLayoutEffect,
  useRef,
  type ComponentProps,
} from "react";

import { undoLatestThreadAction, useThreadUndoNotice } from "~/hooks/showThreadUndoNotice";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { shortcutLabelForCommand } from "~/keybindings";
import { isEditableFocused } from "~/lib/editableFocus";
import { primaryServerKeybindingsAtom } from "~/state/server";

import { buildThreadRouteParams } from "~/threadRoutes";
import { getMainAppHref } from "../sidebar/mainAppLocation";
import { ZenEmpty, ZenUndoBar } from "./ZenControls";
import { ZenItem } from "./ZenItem";
import {
  zenNarration,
  zenTopics,
  zenDeck,
  zenFocus,
  zenMove,
  type ZenOverviewRow,
} from "@t3tools/client-runtime/state/zen-overview";
import {
  ArrowLeftIcon,
  ClockIcon,
  CloudOffIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  LayersIcon,
  UndoIcon,
  XIcon,
} from "lucide-react";
import { ZenOverviewRow as TopicRow } from "./ZenOverviewRow";
import { ZenContext, ZenFollowUp, ZenDecisionContext } from "./ZenContext";
import { ZenConversation } from "./ZenConversation";
import { ZenIndex, useSectionTitle } from "./ZenOverviewPage";
import { useReading } from "./zenReading";
import { Button } from "../ui/button";

import { useZenQueue } from "./useZenQueue";
import { useZenOverview } from "./useZenOverview";
import { bindZenCards, zenThreadKey } from "./zen.logic";
import { zenCanUndo } from "./zenMachine";
import { dispatchZen, useZenStore } from "./zenStore";

const UNDO_SHOWN_MS = 6_000;

export function ZenView({ queueOpen = false }: { queueOpen?: boolean }) {
  const gt = useGT();
  const navigate = useNavigate();
  const queue = useZenQueue();
  const overview = useZenOverview();
  const [openedAt] = useState(() => new Date().toISOString());
  const receipts = useReading((state) => state.receipts);
  const live = zenTopics(overview.overview.sections).map((row) =>
    row.top?.seenAt &&
    row.top.seenAt >= openedAt &&
    (row.top.type === "result" || row.top.type === "failure")
      ? { ...row, section: "res" as const }
      : row,
  );
  const view = useZenStore((state) => state.machine.view);
  const { topics, cards } = bindZenCards(live, view.items, view.refused);
  const sessions = new Map(
    overview.overview.sections.flatMap(({ rows }) =>
      rows.map((row) => [zenThreadKey(row.thread), row] as const),
    ),
  );
  const byKey = new Map(live.map((row, index) => [row.key, index]));
  for (const item of receipts) {
    const key = `info:${item.environmentId}:${item.itemId}`;
    const session = sessions.get(`${item.environmentId}:${item.threadId}`);
    if (!session) continue;
    const top = {
      key,
      type: item.kind,
      text: item.text,
      at: item.createdAt,
      tick: "answered" as const,
      open: false,
      infoItem: item,
    };
    const receipt = { ...session, key, section: "quiet" as const, top };
    const stale = byKey.get(key);
    if (stale === undefined) topics.push(receipt);
    else topics[stale] = receipt;
  }
  const cursor = useReading((state) => state.cursor);
  const topic = zenFocus(topics, cursor);
  const sectionTitle = useSectionTitle();
  const phone = useMediaQuery("max-sm");
  const lastUndo = useZenStore((state) => state.machine.undo);
  const canUndo = useZenStore((state) => zenCanUndo(state.machine));
  const threadUndo = useThreadUndoNotice((state) => state.notice);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const [mock, setMock] = useState({ key: null as string | null, full: false, index: 0 });
  const current = view.current;
  const card = topic ? cards.get(topic.key) : undefined;
  const decision =
    !card && topic?.top?.type === "decide" && topic.top.open ? topic.top.infoItem : undefined;
  const cardKey = card?.key;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- bind the existing outbox and request detail subscription before revealing the selected card
  useLayoutEffect(() => {
    if (!queueOpen && cardKey && cardKey !== current?.key)
      dispatchZen({ type: "go", key: cardKey });
  }, [cardKey, current?.key, queueOpen]);
  const key = topic?.key;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep the reading cursor stable when an older request arrives from another host
  useLayoutEffect(() => {
    if (!queueOpen && key && cursor.key !== key && !overview.unknown.length)
      useReading.setState({ cursor: { ...cursor, key } });
  }, [key, cursor, queueOpen, overview.unknown.length]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restore reading position after the card mounts and retain it before DOM removal
  useLayoutEffect(() => {
    if (!key || queueOpen || (cardKey && cardKey !== current?.key)) return;
    const element = document.querySelector<HTMLElement>("[data-zen-scroll]");
    if (!element) return;
    element.scrollTop = useReading.getState().positions[key] ?? 0;
    const save = () => {
      const y = element.scrollTop;
      useReading.setState((state) => ({ positions: { ...state.positions, [key]: y } }));
    };
    window.addEventListener("pagehide", save);
    return () => {
      window.removeEventListener("pagehide", save);
      save();
    };
  }, [key, queueOpen, cardKey, current?.key]);
  const deferred = topic !== null && cursor.later.includes(topic.key);
  const laterKeys = new Set(cursor.later);
  const active = topic ? zenDeck(topics, topic, laterKeys) : [];
  const waiting = deferred
    ? topics.filter((row) => laterKeys.has(row.key))
    : active.filter((row) => row.section === topic?.section);
  const position = waiting.findIndex((row) => row.key === topic?.key);
  const move = (action: Parameters<typeof zenMove>[2]) =>
    useReading.setState({ cursor: zenMove(topics, cursor, action) });
  const select = (row: ZenOverviewRow) => {
    useReading.setState({ cursor: { ...cursor, key: row.key } });
    if (queueOpen) void navigate({ to: "/zen" });
  };
  const later = topic ? (
    <Button size="sm" variant="ghost-muted" onClick={() => move(deferred ? "resume" : "later")}>
      <ClockIcon />
      {deferred ? gt`Resume` : gt`Later`}
    </Button>
  ) : null;
  const step = (direction: 1 | -1) => {
    if (card && view.ended) dispatchZen({ type: "next" });
    move(direction === 1 ? "next" : "previous");
  };
  const leave = () => void navigate({ href: getMainAppHref() });
  const back = () => void navigate({ to: "/zen" });
  const showQueue = (focusSearch = false) =>
    void navigate({
      to: "/zen/overview",
      search: {
        from: "zen",
        ...(focusSearch ? { focus: "search" as const } : {}),
        ...(topic ? { card: topic.key } : {}),
      },
    });
  const mockState = mock.key === key ? mock : { key: key ?? null, full: false, index: 0 };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- an undo is offered for a few seconds, then the bar leaves
  useEffect(() => {
    if (lastUndo === null) return;
    const timer = window.setTimeout(
      () => dispatchZen({ type: "undo-expired", id: lastUndo.id }),
      UNDO_SHOWN_MS,
    );
    return () => window.clearTimeout(timer);
  }, [lastUndo]);

  const openSession = () => {
    if (topic)
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(topic.top?.subagent?.thread ?? topic.thread),
      });
  };
  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing) return;
    const target = event.target;
    if (
      target instanceof HTMLElement &&
      target.closest('[role="dialog"], [role="menu"], [data-slot$="popup"]')
    )
      return;
    const mod = event.metaKey || event.ctrlKey;
    if (mod && event.key.toLowerCase() === "z" && !event.shiftKey && !isEditableFocused(target)) {
      if (canUndo) {
        event.preventDefault();
        dispatchZen({ type: "undo" });
      }
      return;
    }
    if (mod || event.altKey || isEditableFocused(target)) return;
    const root = document.querySelector("[data-zen-current]");
    const click = (selector: string) => {
      const element = root?.querySelector<HTMLElement>(selector);
      if (!element || (element as HTMLButtonElement).disabled) return false;
      event.preventDefault();
      element.click();
      return true;
    };
    const key = event.key;
    if (decision && !queueOpen && !mockState.full && /^\p{L}$/u.test(key)) {
      const field = root?.querySelector<HTMLTextAreaElement>("[data-zen-question-input]");
      if (field && !field.disabled && !field.readOnly) {
        field.focus();
        return;
      }
    }
    if (event.repeat && decision && (key === "Enter" || /^[1-9]$/.test(key))) {
      event.preventDefault();
      return;
    }
    if (key === "Escape") {
      if (mockState.full) {
        event.preventDefault();
        if (!click('[data-zen-mock-action="full"]')) setMock({ ...mockState, full: false });
        return;
      }
      event.preventDefault();
      if (!queueOpen && click('[data-zen-details][aria-expanded="true"]')) return;
      if (!queueOpen && click('[data-zen-source][aria-expanded="true"]')) return;
      if (queueOpen) back();
      else showQueue();
      return;
    }
    if (key === "/" || key === "q") {
      event.preventDefault();
      if (!queueOpen) {
        showQueue(key === "/");
      } else if (key === "/")
        document.querySelector<HTMLInputElement>("[data-zen-search]")?.focus();
      return;
    }
    if (queueOpen || !topic) return;
    if (key === "l") {
      event.preventDefault();
      move(deferred ? "resume" : "later");
      return;
    }
    if (key === "c") {
      click("[data-zen-source]");
      return;
    }
    if (key === "a" || key === "@") {
      const field = document.querySelector<HTMLTextAreaElement>("[data-zen-question-input]");
      if (field && !field.disabled) {
        event.preventDefault();
        field.focus();
      }
      return;
    }
    if (key === " " && !(target instanceof HTMLElement && target.closest("button,a"))) {
      document.querySelector<HTMLElement>("[data-zen-listen]")?.click();
      event.preventDefault();
      return;
    }
    if (key === "ArrowRight" || key === "j") {
      event.preventDefault();
      step(1);
    } else if (key === "ArrowLeft" || key === "k") {
      event.preventDefault();
      step(-1);
    } else if (/^[1-9]$/.test(key)) {
      click(`[data-zen-option="${Number(key) - 1}"]`);
    } else if (key === "Enter") {
      // A focused control answers its own Enter.
      if (target instanceof HTMLElement && target.closest("button, a[href], [role=button]")) return;
      if (decision) click("[data-zen-recommended]");
      else click("[data-zen-primary]");
    } else if (key === "s") {
      click("[data-zen-snooze]");
    } else if (key === "o") {
      event.preventDefault();
      openSession();
    } else if (key === "f") {
      click('[data-zen-mock-action="full"]');
    } else if (key === "h") {
      click('[data-zen-mock-action="hand"]');
    } else if (key === "+" || key === "=") {
      click('[data-zen-mock-action="zoom-in"]');
    } else if (key === "-") {
      click('[data-zen-mock-action="zoom-out"]');
    } else if (key === "0") {
      click('[data-zen-mock-action="fit"]');
    } else if (key === "p") {
      click('[data-zen-mock-action="pin"]');
    } else if (key === "]") {
      // A page with states steps through them; otherwise the brackets flip pages.
      if (!click('[data-zen-mock-action="state-next"]')) click('[data-zen-mock-action="next"]');
    } else if (key === "[") {
      if (!click('[data-zen-mock-action="state-previous"]'))
        click('[data-zen-mock-action="previous"]');
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Zen's keys work anywhere on the page while it is open
  useEffect(() => {
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  const thread = topic ? (queue.threads.get(zenThreadKey(topic.thread)) ?? null) : null;
  const project = thread
    ? (queue.projects.get(`${thread.environmentId}:${thread.projectId}`) ?? null)
    : null;
  const undoShortcut = shortcutLabelForCommand(keybindings, "thread.undo");
  const lines = topic ? zenNarration(topic) : [];
  const touch = useRef<{ x: number; y: number } | null>(null);
  const returnMockFocus = useRef<HTMLElement | null>(null);
  const setDecisionMockFull = (full: boolean, index?: number) => {
    if (full && document.activeElement instanceof HTMLElement) {
      returnMockFocus.current = document.activeElement;
    } else if (!full) {
      returnMockFocus.current?.focus({ preventScroll: true });
      returnMockFocus.current = null;
    }
    setMock({ ...mockState, full, index: index ?? mockState.index });
  };
  const renderDecisionContext: ComponentProps<typeof TopicRow>["renderDecisionContext"] = (
    linkedMocks,
  ) =>
    decision && topic ? (
      <ZenDecisionContext
        key={topic.key}
        row={topic}
        item={decision}
        phone={phone}
        full={mockState.full}
        index={mockState.index}
        onFullChange={setDecisionMockFull}
        onIndexChange={(index) => setMock({ ...mockState, index })}
        linkedMocks={linkedMocks}
        onOpen={openSession}
      />
    ) : null;
  const context =
    !decision && topic && topic.top?.type !== "secret" && topic.sessionEnded === null ? (
      <ZenContext key={topic.key} embedded={!card} row={topic} />
    ) : null;
  const recipient = topic?.top?.subagent
    ? queue.threads.get(zenThreadKey(topic.top.subagent.thread))
    : thread;
  return (
    <div
      data-zen=""
      className="flex h-dvh min-h-0 w-full overflow-hidden bg-background text-foreground"
    >
      <div className="relative flex min-w-0 flex-1 flex-col">
        <header
          className="drag-region relative z-20 flex h-13 shrink-0 items-center gap-1 pe-2 sm:gap-3 [&_button]:[-webkit-app-region:no-drag]"
          style={{ paddingInlineStart: "var(--workspace-controls-left)" }}
        >
          <Button size="icon-sm" variant="ghost-muted" aria-label={gt`Leave Zen`} onClick={leave}>
            <XIcon />
          </Button>
          <div className="flex min-w-0 flex-1 justify-center sm:absolute sm:left-1/2 sm:-translate-x-1/2">
            <Button
              variant="ghost"
              aria-label={queueOpen ? gt`Back` : gt`Queue`}
              onClick={() => (queueOpen ? back() : showQueue())}
            >
              {queueOpen ? <ArrowLeftIcon /> : <LayersIcon />}
              {queueOpen ? (
                gt`Back`
              ) : topic && position >= 0 ? (
                <>
                  {deferred ? gt`Later` : sectionTitle(topic.section)}{" "}
                  <span className="tabular-nums text-muted-foreground">
                    {position + 1} / {waiting.length}
                  </span>
                </>
              ) : (
                gt`Queue`
              )}
            </Button>
          </div>
          {queue.connection !== "online" ? (
            <Button
              size="icon-sm"
              variant="ghost-muted"
              aria-label={gt`Connections`}
              onClick={() => void navigate({ to: "/settings/connections" })}
            >
              <CloudOffIcon />
            </Button>
          ) : null}
          <div className="hidden sm:block sm:flex-1" />
          {!queueOpen && topic ? (
            <>
              {!decision && topic.sessionEnded === null ? (
                <Button
                  size="icon-sm"
                  variant="ghost-muted"
                  aria-label={gt`Open session`}
                  onClick={openSession}
                >
                  <ExternalLinkIcon />
                </Button>
              ) : null}
              {active.length > 1 ? (
                <>
                  <Button
                    size="icon-sm"
                    variant="ghost-muted"
                    aria-label={gt`Previous item`}
                    onClick={() => step(-1)}
                  >
                    <ChevronLeftIcon />
                  </Button>
                  <Button size="sm" variant="ghost" aria-label={gt`Next`} onClick={() => step(1)}>
                    <span className="hidden min-[380px]:inline">{gt`Next`}</span>
                    <ChevronRightIcon />
                  </Button>
                </>
              ) : null}
            </>
          ) : null}
        </header>
        {!queueOpen && position >= 0 ? (
          <progress
            aria-label={gt`Queue`}
            className="mx-4 h-0.5 w-auto shrink-0 appearance-none overflow-hidden border-0 bg-muted [&::-webkit-progress-bar]:bg-muted [&::-webkit-progress-value]:bg-muted-foreground [&::-moz-progress-bar]:bg-muted-foreground"
            value={position + 1}
            max={waiting.length}
          />
        ) : null}
        {overview.unknown.length ? (
          <div
            role="status"
            className="px-5 py-1 text-xs text-muted-foreground"
          >{gt`Not known yet: ${{ machines: overview.unknown.join(", ") }}`}</div>
        ) : null}
        {queueOpen ? (
          <div className="min-h-0 flex-1" data-zen-overview="">
            <ZenIndex
              topics={topics}
              current={topic?.key ?? null}
              overview={overview}
              select={select}
            />
          </div>
        ) : topic ? (
          <div
            key={topic.key}
            className="flex min-h-0 flex-1 flex-col"
            data-zen-current=""
            onTouchStart={(event) => {
              const start = event.touches[0];
              touch.current =
                start &&
                event.touches.length === 1 &&
                event.target instanceof Element &&
                !event.target.closest("button,input,textarea,a,iframe,[data-zen-mock]")
                  ? { x: start.clientX, y: start.clientY }
                  : null;
            }}
            onTouchEnd={(event) => {
              const start = touch.current;
              touch.current = null;
              const end = event.changedTouches[0];
              if (!start || !end || window.getSelection()?.toString()) return;
              const dx = end.clientX - start.x;
              if (Math.abs(dx) > 75 && Math.abs(dx) > 2 * Math.abs(end.clientY - start.y))
                step(dx < 0 ? 1 : -1);
            }}
          >
            {card ? context : null}
            {card ? (
              current?.key === card.key ? (
                <ZenItem
                  key={card.key}
                  item={current}
                  thread={thread}
                  project={project}
                  online={queue.connectedEnvironmentIds.has(current.thread.environmentId)}
                  ended={view.ended}
                  phone={phone}
                  mockFull={mockState.full}
                  mockIndex={mockState.index}
                  onMockFullChange={(full) => setMock({ ...mockState, full })}
                  onMockIndexChange={(index) => setMock({ ...mockState, index })}
                  onOpenThread={openSession}
                  onOpenProject={showQueue}
                />
              ) : (
                <div aria-busy />
              )
            ) : (
              <div
                data-zen-scroll=""
                className="scrollbar-gutter-both flex min-h-0 flex-1 flex-col overflow-y-auto"
              >
                <div
                  className={
                    decision
                      ? "m-auto w-full max-w-6xl px-5 py-5 sm:px-8"
                      : "m-auto w-full max-w-150 px-5 py-5 sm:py-8"
                  }
                >
                  <TopicRow
                    later={later}
                    row={topic}
                    project={project}
                    renderDecisionContext={renderDecisionContext}
                    onOpenMock={(index) => setDecisionMockFull(true, index)}
                    context={context}
                    onOpen={openSession}
                  />
                  {!decision && topic.top?.type !== "secret" ? (
                    <div className="mt-2 flex flex-wrap items-center gap-1 empty:hidden [&>[data-zen-playback]]:order-first">
                      {context && recipient ? (
                        <div className="flex min-h-13 min-w-0 flex-1 items-center gap-1 rounded-3xl border border-input bg-card p-1.5 focus-within:ring-2 focus-within:ring-ring/40 focus-within:ring-inset">
                          <ZenFollowUp key={`reply:${topic.key}`} row={topic} thread={recipient} />
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </div>
            )}
            {card ? <div className="mx-auto w-full max-w-3xl px-5">{later}</div> : null}
          </div>
        ) : (
          <ZenEmpty unknownMachines={queue.unknownMachines} onLeave={leave} />
        )}
        {!queueOpen &&
        (topic || cursor.later.some((key) => topics.some((row) => row.key === key))) ? (
          <footer className="relative mx-auto mb-2 flex w-full max-w-140 shrink-0 flex-wrap items-center justify-end gap-2 px-4 empty:hidden [&>[data-zen-playback]]:order-first">
            {cursor.later.some((key) => topics.some((row) => row.key === key)) ? (
              <Button size="sm" variant="ghost" onClick={() => move("undo")}>
                <UndoIcon />
                {gt`Undo`}
              </Button>
            ) : null}
            {topic ? (
              <ZenConversation
                cardKey={topic.top?.key ?? topic.key}
                environmentId={topic.thread.environmentId}
                lines={lines}
                optionCount={
                  topic.top?.infoItem?.answer === undefined
                    ? topic.top?.inlineAnswer?.kind === "pick"
                      ? topic.top.inlineAnswer.options.length
                      : (topic.top?.options?.length ?? 0)
                    : 0
                }
                canStep={active.length > 1}
                onStep={step}
              />
            ) : null}
          </footer>
        ) : null}
        {lastUndo !== null || threadUndo !== null ? (
          <div className="pointer-events-none absolute inset-x-0 bottom-24 z-30 flex justify-center px-4 sm:bottom-28">
            {lastUndo !== null ? (
              <ZenUndoBar
                key={lastUndo.id}
                action={lastUndo.action}
                shortcutLabel={undoShortcut}
                onUndo={canUndo ? () => dispatchZen({ type: "undo" }) : null}
              />
            ) : (
              <ZenUndoBar
                action="snoozed"
                shortcutLabel={undoShortcut}
                onUndo={() => {
                  undoLatestThreadAction();
                }}
              />
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}
