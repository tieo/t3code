import type { ZenItem as ZenQueueItem } from "@t3tools/client-runtime/state/zen-queue";
import { useNavigate } from "@tanstack/react-router";
import { useAtomValue } from "@effect/atom-react";
import { useEffect, useEffectEvent, useState } from "react";

import { undoLatestThreadAction, useThreadUndoNotice } from "~/hooks/showThreadUndoNotice";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { shortcutLabelForCommand } from "~/keybindings";
import { isEditableFocused } from "~/lib/editableFocus";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { environmentThreadDetails } from "~/state/threads";
import { buildThreadRouteParams } from "~/threadRoutes";
import { getMainAppHref } from "../sidebar/mainAppLocation";
import { ZenCorner, ZenCornerCount } from "./ZenCorner";
import { ZenEmpty, ZenUndoBar } from "./ZenControls";
import { ZenItem } from "./ZenItem";
import { ZenSentCard } from "./ZenSentCard";
import { useKeyboardInset } from "./useKeyboardInset";
import { useZenNow, useZenQueue } from "./useZenQueue";
import { zenThreadKey } from "./zen.logic";
import { zenLeft } from "./zenLeft";
import { zenChoiceLabels } from "./ZenQuestions";
import { zenKeyAction, zenKeyBlocked, type ZenKeyContext, zenNextQuestion } from "./zenKeys";
import { zenCanUndo, zenCardView, zenItemActions } from "./zenMachine";
import { zenDigestNav, zenPickDigestChoice } from "./zenDigestDecision";
import { zenQuestionNav, type ZenQuestionNav } from "./zenQuestionNav";
import { zenDigestQuestions } from "./zenDigest.logic";
import {
  dispatchZen,
  enterZenFollowUp,
  giveZenSent,
  leaveZenFollowUp,
  setZenActiveQuestion,
  setZenDigestActive,
  setZenViewingSent,
  useZenStore,
  zenLastSent,
  type ZenStoreState,
} from "./zenStore";

const UNDO_SHOWN_MS = 6_000;

/** Holds the next item's requests warm, so moving on shows them at once. */
/** The questions the keys act on: the open request's, else the ones the digest asks. */
function decisionNav(state: ZenStoreState): ZenQuestionNav | null {
  return zenQuestionNav(state.machine, state.activeQuestion) ?? zenDigestNav(state);
}

/** Moves the mark to a question of the card in view, whichever kind of question it is. */
function moveQuestion(nav: ZenQuestionNav, to: number) {
  if (
    zenQuestionNav(useZenStore.getState().machine, useZenStore.getState().activeQuestion) === null
  )
    setZenDigestActive(nav.requestId, to);
  else setZenActiveQuestion(nav.requestId, to);
}

function ZenPrefetch({ item }: { item: ZenQueueItem }) {
  useAtomValue(environmentThreadDetails.pendingRequestsAtom(item.thread));
  return null;
}

export function ZenView() {
  const navigate = useNavigate();
  const queue = useZenQueue();
  const phone = useMediaQuery("max-sm");
  const keyboardInset = useKeyboardInset(phone);
  const view = useZenStore((state) => state.machine.view);
  const lastUndo = useZenStore((state) => state.machine.undo);
  const canUndo = useZenStore((state) => zenCanUndo(state.machine));
  const sent = useZenStore((state) =>
    state.lastSent === null ? null : (state.sent[state.lastSent] ?? null),
  );
  const viewingSent = useZenStore((state) => state.viewingSent);
  // On a later question of a card Back returns to the question before it.
  const previousQuestion = useZenStore((state) => {
    const nav = decisionNav(state);
    return nav !== null && nav.questions.length > 1 && nav.active > 0;
  });
  const nextQuestion = useZenStore((state) => decisionNav(state)?.next ?? null);
  const threadUndo = useThreadUndoNotice((state) => state.notice);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const [mock, setMock] = useState({ key: null as string | null, full: false, index: 0 });
  // When the machines went offline, as seen here; unknown when Zen opened already offline.
  const now = useZenNow();
  const [offline, setOffline] = useState<{ since: string | null } | null>(() =>
    queue.connection === "offline" ? { since: null } : null,
  );
  if (queue.connection === "offline" && offline === null) setOffline({ since: now });
  if (queue.connection !== "offline" && offline !== null) setOffline(null);

  const { items, current, index, keptShown, ended } = view;
  const next = items.length > 1 && current ? items[(index + 1) % items.length] : null;
  const mockState =
    mock.key === current?.key ? mock : { key: current?.key ?? null, full: false, index: 0 };
  const showSent = viewingSent && sent !== null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- an undo is offered for a few seconds, then the bar leaves
  useEffect(() => {
    if (lastUndo === null) return;
    const timer = window.setTimeout(
      () => dispatchZen({ type: "undo-expired", id: lastUndo.id }),
      UNDO_SHOWN_MS,
    );
    return () => window.clearTimeout(timer);
  }, [lastUndo]);

  const step = (direction: 1 | -1) => {
    setZenViewingSent(false);
    dispatchZen({ type: "step", direction });
  };
  const leave = () => void navigate({ href: getMainAppHref() });
  const board = () =>
    void navigate({
      to: "/zen/overview",
      search:
        showSent && sent !== null
          ? { from: "zen", card: sent.item.key }
          : current
            ? { from: "zen", card: current.key }
            : { from: "zen" },
    });
  const openThread = (item: ZenQueueItem) =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(item.thread),
    });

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
    const machine = useZenStore.getState().machine;
    const key = event.key;
    if (
      zenKeyBlocked({
        repeat: event.repeat,
        key,
        now: Date.now(),
        shownAt: useZenStore.getState().shownAt,
      })
    )
      return;
    // Backspace in an empty reply goes back to the last answered card.
    if (
      key === "Backspace" &&
      target instanceof HTMLTextAreaElement &&
      target.closest("[data-zen-dock]") !== null &&
      target.value.length === 0 &&
      zenLastSent() !== null &&
      !useZenStore.getState().viewingSent
    ) {
      event.preventDefault();
      setZenViewingSent(true);
      return;
    }
    if (mod || isEditableFocused(target)) return;
    const root = document.querySelector("[data-zen-current]");
    const click = (selector: string) => {
      const element = root?.querySelector<HTMLElement>(selector);
      if (!element || (element as HTMLButtonElement).disabled) return false;
      event.preventDefault();
      element.click();
      return true;
    };
    if (event.altKey) {
      if (key.toLowerCase() === "k" && current !== null && zenItemActions(machine, current).keep) {
        event.preventDefault();
        dispatchZen({ type: "keep" });
      }
      return;
    }
    if (key === "Escape" && useZenStore.getState().followUp !== null) {
      event.preventDefault();
      leaveZenFollowUp();
      return;
    }
    if (key === "Escape" && mockState.full) {
      event.preventDefault();
      setMock({ ...mockState, full: false });
      return;
    }
    if (showSent) {
      // The sent card answers Esc, Enter and the arrows; everything else leaves it as it is.
      if (key === "Escape") {
        event.preventDefault();
        board();
      } else if (key === "Enter" && !(target instanceof HTMLElement && target.closest("button"))) {
        event.preventDefault();
        setZenViewingSent(false);
      } else if (key === "ArrowRight" || key === "ArrowLeft") {
        event.preventDefault();
        step(key === "ArrowRight" ? 1 : -1);
      }
      return;
    }
    if (current === null) {
      if (key === "Escape") {
        event.preventDefault();
        board();
      }
      return;
    }
    const nav = decisionNav(useZenStore.getState());
    const context: ZenKeyContext = {
      questions: nav?.questions ?? [],
      active: nav?.active ?? 0,
      replyHasText: false,
      canGoBack: zenLastSent() !== null,
    };
    // A focused control answers its own Enter.
    if (
      key === "Enter" &&
      target instanceof HTMLElement &&
      target.closest("button, a[href], [role=button]")
    )
      return;
    const action = zenKeyAction(key, context);
    if (action === null) {
      if (key === "Enter" && nav === null) click("[data-zen-primary]");
      else if (key === "/") {
        const field = root?.querySelector<HTMLTextAreaElement>("[data-zen-dock] textarea");
        if (field) {
          event.preventDefault();
          field.focus();
        }
      } else if (key === ".") click("[data-zen-more]");
      else if (key === "+" || key === "=") click('[data-zen-mock-action="zoom-in"]');
      else if (key === "-") click('[data-zen-mock-action="zoom-out"]');
      else if (key === "0") click('[data-zen-mock-action="fit"]');
      else if (key === "]") {
        // A page with states steps through them; otherwise the brackets flip pages.
        if (!click('[data-zen-mock-action="state-next"]')) click('[data-zen-mock-action="next"]');
      } else if (key === "[") {
        if (!click('[data-zen-mock-action="state-previous"]'))
          click('[data-zen-mock-action="previous"]');
      }
      return;
    }
    event.preventDefault();
    switch (action.type) {
      case "pick": {
        if (nav === null) return;
        const question = nav.questions[action.question];
        const value = question?.values[action.option];
        if (question === undefined || value === undefined) return;
        if (zenQuestionNav(machine, useZenStore.getState().activeQuestion) === null) {
          // The digest's own question: a lone one goes out with the pick, several wait for one send.
          zenPickDigestChoice(current, zenDigestQuestions(current.digest), question.id, value);
          return;
        }
        const thread = machine.card.thread;
        const section = zenCardView(machine).active;
        if (thread === null || section?.kind !== "question") return;
        const asked = section.userInput.questions[action.question];
        const option = asked?.options[action.option];
        if (
          asked !== undefined &&
          option !== undefined &&
          nav.questions.length === 1 &&
          !question.multiSelect
        )
          giveZenSent({
            item: current,
            kind: "answer",
            lines: [
              {
                question: asked.question,
                answer: option.label.replace(/\s*\(Recommended.*$/i, ""),
                choices: zenChoiceLabels(asked),
              },
            ],
            at: null,
          });
        dispatchZen({ type: "toggle", requestId: nav.requestId, questionId: question.id, value });
        if (nav.questions.length > 1 && !question.multiSelect)
          setZenActiveQuestion(
            nav.requestId,
            zenNextQuestion(
              nav.questions.map((entry, at) => ({
                answered: at === action.question || entry.answered,
              })),
              action.question,
            ),
          );
        return;
      }
      case "send":
        click("[data-zen-primary]");
        return;
      case "focus-reply": {
        const field = root?.querySelector<HTMLTextAreaElement>("[data-zen-dock] textarea");
        if (field === null || field === undefined) return;
        const dockKey = zenCardView(machine).dockKey;
        dispatchZen({ type: "dock-text", text: (machine.dock[dockKey] ?? "") + action.text });
        field.focus();
        return;
      }
      case "move":
        if (nav !== null) moveQuestion(nav, action.to);
        return;
      case "step":
        step(action.direction);
        return;
      case "back":
        setZenViewingSent(true);
        return;
      case "board":
        board();
        return;
      case "follow-up": {
        // Words he selected on the card are quoted in the follow-up.
        const quote = (window.getSelection()?.toString() ?? "").trim().slice(0, 200);
        enterZenFollowUp(current.key, quote.length === 0 ? null : quote);
        return;
      }
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Zen's keys work anywhere on the page while it is open
  useEffect(() => {
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  const thread = current ? (queue.threads.get(zenThreadKey(current.thread)) ?? null) : null;
  const project = thread
    ? (queue.projects.get(`${thread.environmentId}:${thread.projectId}`) ?? null)
    : null;
  const sentThread = sent ? (queue.threads.get(zenThreadKey(sent.item.thread)) ?? null) : null;
  const sentProject = sentThread
    ? (queue.projects.get(`${sentThread.environmentId}:${sentThread.projectId}`) ?? null)
    : null;
  const undoShortcut = shortcutLabelForCommand(keybindings, "thread.undo");
  // An answer or a reply says nothing on the surface: the next card is simply there.
  const undoShown =
    lastUndo !== null && lastUndo.action !== "answered" && lastUndo.action !== "replied"
      ? lastUndo
      : null;
  const left = keptShown ? items.length : zenLeft(items, current?.key ?? null);

  const back = () => {
    const state = useZenStore.getState();
    const nav = decisionNav(state);
    if (nav !== null && nav.questions.length > 1 && nav.active > 0)
      moveQuestion(nav, nav.active - 1);
    else setZenViewingSent(true);
  };
  const canGoBack = (sent !== null && !showSent) || previousQuestion;
  const corner = (
    <ZenCornerCount
      left={left}
      canGoBack={canGoBack}
      onBoard={board}
      onBack={back}
      next={nextQuestion}
    />
  );

  return (
    <div
      data-zen=""
      style={keyboardInset > 0 ? { paddingBottom: keyboardInset } : undefined}
      className="relative flex h-dvh min-h-0 w-full flex-col overflow-hidden bg-background text-foreground"
    >
      <ZenCorner
        left={left}
        canGoBack={canGoBack}
        onBoard={board}
        onBack={back}
        connection={queue.connection}
        offlineSince={offline?.since ?? null}
        onOpenConnections={() => void navigate({ to: "/settings/connections" })}
        hostScope={queue.hostScope}
        onClearHostScope={queue.clearHostScope}
        phone={phone}
        next={nextQuestion}
      />
      {showSent && sent !== null ? (
        <div data-zen-current="" className="relative flex min-h-0 flex-1">
          <ZenSentCard
            sent={sent}
            thread={sentThread}
            project={sentProject}
            phone={phone}
            onNext={() => setZenViewingSent(false)}
            onOpenThread={() => openThread(sent.item)}
            onOpenProject={board}
            corner={corner}
            onSwipe={step}
          />
        </div>
      ) : current === null ? (
        <>
          <div className="min-h-0 flex-1 overflow-y-auto">
            <ZenEmpty unknownMachines={queue.unknownMachines} onLeave={leave} />
          </div>
          {phone ? <div className="flex shrink-0 items-center px-2 pb-2">{corner}</div> : null}
        </>
      ) : (
        <div key={current.key} data-zen-current="" className="relative flex min-h-0 flex-1">
          <ZenItem
            key={current.key}
            item={current}
            thread={thread}
            project={project}
            threads={queue.threads}
            projects={queue.projects}
            digests={queue.digests}
            online={queue.connectedEnvironmentIds.has(current.thread.environmentId)}
            ended={ended}
            phone={phone}
            mockFull={mockState.full}
            mockIndex={mockState.index}
            onMockFullChange={(full) => setMock({ ...mockState, full })}
            onMockIndexChange={(mockIndex) => setMock({ ...mockState, index: mockIndex })}
            onOpenThread={() => openThread(current)}
            onOpenProject={board}
            onLeave={leave}
            corner={corner}
            onSwipe={step}
          />
        </div>
      )}
      {next ? <ZenPrefetch item={next} /> : null}
      {undoShown !== null || threadUndo !== null ? (
        <div className="pointer-events-none absolute inset-x-0 bottom-24 z-30 flex justify-center px-4 sm:bottom-28">
          {undoShown !== null ? (
            <ZenUndoBar
              key={undoShown.id}
              action={undoShown.action as Exclude<typeof undoShown.action, "answered" | "replied">}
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
  );
}
