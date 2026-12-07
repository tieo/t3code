import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import {
  buildPendingUserInputAnswers,
  isPendingUserInputOptionSelected,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { canSnooze } from "@t3tools/client-runtime/state/thread-settled";
import {
  seedUserInputDraftAnswers,
  sendApprovalFeedback,
  type ThreadPendingApproval,
  type ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import type { ZenItem as ZenQueueItem } from "@t3tools/client-runtime/state/zen-queue";
import { CommandId, type ProviderApprovalDecision, type ScopedThreadRef } from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react";
import { ClockIcon, LoaderCircleIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import {
  useClientSettings,
  useEnvironmentSettings,
  useUpdateEnvironmentSettings,
} from "~/hooks/useSettings";
import { useThreadActions } from "~/hooks/useThreadActions";
import { m } from "~/i18n/messages";
import { cn, newMessageId, randomUUID } from "~/lib/utils";
import { TextFieldSpeechControls, useTextFieldSpeech } from "~/speech/useTextFieldSpeech";
import { useAssistantMessageText, useThreadVisibleTurnItems } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import { environmentThreadDetails, threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { requestCustomSnooze } from "../CustomSnoozeDialog";
import { resolveSnoozePresets } from "../Sidebar.snooze";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { ZenApproval } from "./ZenApproval";
import { ZenRemindButton, ZenSnoozeButton, ZenSnoozeMenu, type ZenUndoAction } from "./ZenControls";
import { ZenDock } from "./ZenDock";
import {
  ZenAnsweredElsewhere,
  ZenAnswerMark,
  ZenMeta,
  ZenProgress,
  ZenReadActions,
  ZenWords,
  ZenYouAsked,
} from "./ZenItemParts";
import { ZenMockPane } from "./ZenMockPane";
import { ZenQuestions } from "./ZenQuestions";
import {
  readLatestTurn,
  zenMarkOf,
  zenPinPlace,
  zenPinsMessage,
  zenRequestMark,
  ZEN_MAX_PIN_NOTE,
} from "./zen.logic";
import {
  isZenOutboxSending,
  queueZenOutbox,
  removeZenOutbox,
  useZenOutbox,
  zenOutboxAnswerId,
} from "./zenOutbox";
import { useZenNow } from "./useZenQueue";
import {
  clearZenDraft,
  markZenHandled,
  setZenDock,
  setZenDraft,
  setZenPart,
  setZenAnswering,
  setZenFocusPin,
  setZenPins,
  setZenUndo,
  useZenStore,
  type ZenPin,
} from "./zenStore";

const NO_DRAFTS: Record<string, PendingUserInputDraftAnswer> = {};
const NO_PINS: ReadonlyArray<ZenPin> = [];
// An answered item stays a moment so its check is seen, then the next item takes its place.
const LEAVE_DELAY_MS = 260;

function reportFailure(
  title: string,
  result: AtomCommandResult<unknown, unknown>,
  threadRef: ScopedThreadRef,
): boolean {
  if (result._tag !== "Failure") return false;
  if (isAtomCommandInterrupted(result)) return true;
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      description:
        thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
      data: { threadRef },
    }),
  );
  return true;
}

/** One message of the agent's, its text read from the thread. */
function ZenAgentMessage({ threadRef, itemId }: { threadRef: ScopedThreadRef; itemId: string }) {
  const text = useAssistantMessageText(threadRef, itemId);
  if (text === null || text.trim().length === 0) return null;
  return <ZenWords text={text} threadRef={threadRef} />;
}

export interface ZenItemProps {
  item: ZenQueueItem;
  thread: EnvironmentThreadShell | null;
  project: EnvironmentProject | null;
  /** The item's machine answers; without it nothing can be sent. */
  online: boolean;
  /** The item left the queue while shown, without being answered here. */
  answeredElsewhere: boolean;
  phone: boolean;
  mockFull: boolean;
  mockIndex: number;
  onMockFullChange: (full: boolean) => void;
  onMockIndexChange: (index: number) => void;
  onNext: () => void;
  onOpenThread: () => void;
  onOpenProject: () => void;
}

export function ZenItem(props: ZenItemProps) {
  const { item, thread, phone } = props;
  const gt = useGT();
  const threadRef = item.thread;
  const turnItems = useThreadVisibleTurnItems(threadRef);
  const turn = readLatestTurn(turnItems);
  const pending = useAtomValue(environmentThreadDetails.pendingRequestsAtom(threadRef));
  const asks = item.kind === "approval" || item.kind === "question";
  // The last request seen stays on screen when it is answered elsewhere, so the item never blanks.
  const [shownRequests, setShownRequests] = useState(pending);
  if (pending !== null && pending !== shownRequests && !props.answeredElsewhere)
    setShownRequests(pending);
  const requests = props.answeredElsewhere ? shownRequests : pending;
  const loading = asks && requests === null;
  // A request answered here leaves the item at once; the thread's other requests stay.
  const handled = useZenStore((state) => state.handled);
  const waiting = (requestId: string) =>
    handled[zenRequestMark(threadRef.environmentId, requestId)] === undefined;
  const approvals = (requests?.approvals ?? []).filter((approval) => waiting(approval.requestId));
  const userInputs = (requests?.userInputs ?? []).filter((input) => waiting(input.requestId));
  const userInput = userInputs[0] ?? null;
  const waitingCount = approvals.length + userInputs.length;

  const now = useZenNow();
  const snoozeAllowed = thread !== null && canSnooze(thread, { now });
  const snooze = useZenSnooze(threadRef, zenMarkOf(item), now);

  const words = turn.messageItemIds.map((itemId) => (
    <ZenAgentMessage key={itemId} threadRef={threadRef} itemId={itemId} />
  ));
  const showYouAsked = item.kind === "reply" && item.openItems.length === 0 && turn.userMessage;

  const body = (
    <article className="flex flex-col gap-4 [@media(max-height:700px)]:gap-3">
      <ZenMeta
        project={props.project}
        threadTitle={thread?.title ?? gt`Thread`}
        onOpenProject={props.onOpenProject}
        onOpenThread={props.onOpenThread}
        actions={
          snoozeAllowed ? (
            <ZenSnoozeMenu {...snooze.menu} trigger={<ZenSnoozeButton data-zen-snooze="" />} />
          ) : null
        }
      />
      {item.openItems.map((openItem) => (
        <div key={openItem.itemId} className="flex flex-col gap-3">
          <ZenYouAsked text={openItem.text} at={openItem.createdAt} />
          <ZenProgress note={openItem.lastNote} at={openItem.lastProgressAt} />
        </div>
      ))}
      {showYouAsked && turn.userMessage ? (
        <ZenYouAsked text={turn.userMessage.text} at={turn.userMessage.at} />
      ) : null}
      {words.length > 0 ? (
        item.kind === "reply" && (item.openItems.length > 0 || showYouAsked) ? (
          <ZenAnswerMark>{words}</ZenAnswerMark>
        ) : (
          <div className="flex flex-col gap-3">{words}</div>
        )
      ) : null}
      {props.answeredElsewhere ? <ZenAnsweredElsewhere onNext={props.onNext} /> : null}
      {loading ? <ZenRequestSkeleton /> : null}
      {approvals.map((approval) => (
        <ZenApprovalItem
          key={approval.requestId}
          thread={thread}
          itemKey={item.key}
          threadRef={threadRef}
          approval={approval}
          othersWaiting={waitingCount > 1}
          disabled={!props.online || props.answeredElsewhere}
          decided={props.answeredElsewhere}
          onAnswered={props.onNext}
        />
      ))}
      {userInput ? (
        <ZenQuestionItem
          thread={thread}
          side={turn.pages.length > 0 && !phone}
          itemKey={item.key}
          threadRef={threadRef}
          userInput={userInput}
          phone={phone}
          online={props.online}
          othersWaiting={waitingCount > 1}
          disabled={props.answeredElsewhere}
          answeredElsewhere={props.answeredElsewhere}
          onAnswered={props.onNext}
        />
      ) : null}
      <ZenWaitingToSend itemKey={item.key} />
      <ZenPinnedNotes itemKey={item.key} />
      {item.kind === "reply" || item.kind === "openItem" ? (
        <ZenReadItem
          item={item}
          thread={thread}
          remind={
            snoozeAllowed ? <ZenSnoozeMenu {...snooze.menu} trigger={<ZenRemindButton />} /> : null
          }
          onDone={props.onNext}
        />
      ) : null}
    </article>
  );

  const dock = (
    <ZenItemDock
      item={item}
      thread={thread}
      approval={approvals[0] ?? null}
      userInput={userInput}
      othersWaiting={waitingCount > 1}
      online={props.online}
      disabled={props.answeredElsewhere}
      onSent={props.onNext}
    />
  );

  if (turn.pages.length > 0 && !phone) {
    return (
      <div className="relative flex min-h-0 min-w-0 flex-1">
        <div className="relative flex w-100 shrink-0 flex-col border-e border-border/60 [@media(max-height:700px)]:w-75">
          <div className="min-h-0 flex-1 overflow-y-auto px-7 pt-7 pb-6 [@media(max-height:700px)]:px-4.5 [@media(max-height:700px)]:pt-3.5 [@media(max-height:700px)]:pb-4">
            {body}
          </div>
          <ZenDockArea narrow>{dock}</ZenDockArea>
        </div>
        <ZenMockPane
          itemKey={item.key}
          environmentId={threadRef.environmentId}
          threadRef={threadRef}
          pages={turn.pages}
          index={props.mockIndex}
          full={props.mockFull}
          phone={false}
          onIndexChange={props.onMockIndexChange}
          onFullChange={props.onMockFullChange}
        />
      </div>
    );
  }
  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto" data-zen-scroll="">
        <div className="mx-auto w-full px-5 pt-4 pb-6 sm:w-[min(680px,calc(100%-48px))] sm:px-0 sm:pt-18 lg:w-[min(720px,calc(100%-48px))] lg:pb-10 [@media(max-height:700px)]:w-[min(620px,calc(100%-48px))] [@media(max-height:700px)]:pt-5 [@media(max-height:700px)]:pb-4">
          {body}
          {turn.pages.length > 0 ? (
            <div className="relative mt-5 flex h-[62dvh] flex-col">
              <ZenMockPane
                itemKey={item.key}
                environmentId={threadRef.environmentId}
                threadRef={threadRef}
                pages={turn.pages}
                index={props.mockIndex}
                full={props.mockFull}
                phone
                onIndexChange={props.onMockIndexChange}
                onFullChange={props.onMockFullChange}
              />
            </div>
          ) : null}
        </div>
      </div>
      <ZenDockArea narrow={false}>{dock}</ZenDockArea>
    </div>
  );
}

/** The dock sits below what scrolls, so nothing the user acts on is ever under it. */
function ZenDockArea({ narrow, children }: { narrow: boolean; children: ReactNode }) {
  return (
    <div
      className={cn(
        "flex shrink-0 justify-center border-t border-border/40 bg-background",
        narrow
          ? "p-4"
          : "px-3 pt-3 pb-3 sm:px-6 sm:pt-4 sm:pb-6 [@media(max-height:700px)]:px-6 [@media(max-height:700px)]:py-3",
      )}
    >
      <div
        className={cn(
          "w-full",
          !narrow &&
            "sm:w-[min(680px,100%)] lg:w-[min(720px,100%)] [@media(max-height:700px)]:w-[min(620px,100%)]",
        )}
      >
        {children}
      </div>
    </div>
  );
}

function ZenRequestSkeleton() {
  return (
    <div className="flex flex-col gap-3" aria-busy>
      <Skeleton className="h-8 w-4/5" />
      <Skeleton className="h-14 w-full" />
      <Skeleton className="h-14 w-full" />
    </div>
  );
}

/**
 * An answer sent here shows its check a moment, then the request leaves the item; the next item
 * takes its place unless the thread still waits on another request. Leaving Zen in that moment
 * still counts the request as answered here, without moving on.
 */
function useLeaveAfterAnswer(mark: string, onAnswered: () => void) {
  const timer = useRef<number | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- an answer sent just before Zen closes still marks its request, and its timer must not outlive the item
  useEffect(
    () => () => {
      if (timer.current === null) return;
      window.clearTimeout(timer.current);
      timer.current = null;
      markZenHandled(mark, true);
    },
    [mark],
  );
  return {
    start: (othersWaiting: boolean) => {
      setZenAnswering(mark, true);
      timer.current = window.setTimeout(() => {
        timer.current = null;
        markZenHandled(mark, true);
        if (!othersWaiting) onAnswered();
      }, LEAVE_DELAY_MS);
    },
    cancel: () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = null;
      setZenAnswering(mark, false);
      markZenHandled(mark, false);
    },
  };
}

/** Offline, the item's pinned notes wait as a message to its thread, sent with its answer. */
function queuePinnedNotes(
  itemKey: string,
  threadRef: ScopedThreadRef,
  thread: EnvironmentThreadShell | null,
) {
  const text = zenPinsMessage(useZenStore.getState().pins[itemKey] ?? []);
  if (text === null || thread === null) return;
  const messageId = newMessageId();
  queueZenOutbox({
    id: `message:${messageId}`,
    commandId: CommandId.make(randomUUID()),
    kind: "message",
    environmentId: threadRef.environmentId,
    threadId: threadRef.threadId,
    itemKey,
    queuedAt: new Date().toISOString(),
    messageId,
    text,
    runtimeMode: thread.runtimeMode,
    interactionMode: thread.interactionMode,
  });
  setZenPins(itemKey, []);
}

/**
 * Text given offline for this item, waiting on this device; each can be taken back until a window
 * starts sending it, since a send already on its way may still land.
 */
function ZenWaitingToSend({ itemKey }: { itemKey: string }) {
  const gt = useGT();
  const entries = useZenOutbox((state) => state.entries);
  const now = useZenNow();
  const waiting = Object.values(entries).filter(
    (entry) => entry.itemKey === itemKey && entry.text !== undefined,
  );
  if (waiting.length === 0) return null;
  return (
    <ul className="m-0 flex list-none flex-col gap-2 p-0" aria-label={gt`Waiting to send`}>
      {waiting.map((entry) => {
        const sending = isZenOutboxSending(entry, Date.parse(now));
        return (
          <li
            key={entry.id}
            className="flex items-start gap-3 rounded-xl border border-warning/40 bg-warning/8 py-2.5 ps-4 pe-2"
          >
            {sending ? (
              <LoaderCircleIcon
                className="mt-1 size-4 shrink-0 animate-spin text-warning"
                aria-label={gt`Sending`}
              />
            ) : (
              <ClockIcon
                className="mt-1 size-4 shrink-0 text-warning"
                aria-label={gt`Waiting to send until the machine is back`}
              />
            )}
            <p className="m-0 line-clamp-3 min-w-0 flex-1 py-0.5 text-sm whitespace-pre-wrap text-foreground">
              {entry.text}
            </p>
            {sending ? null : (
              <Button
                size="icon-sm"
                variant="ghost-muted"
                aria-label={gt`Take back`}
                title={gt`Take this back before it is sent`}
                onClick={() => removeZenOutbox(entry.id, entry.commandId)}
              >
                <XIcon />
              </Button>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * Sends an item's pinned notes to its thread, then forgets them. Resolves false when they are
 * still to be sent; the pins stay and a toast offers to send them again.
 */
function useSendPinnedNotes(
  itemKey: string,
  threadRef: ScopedThreadRef,
  thread: EnvironmentThreadShell | null,
) {
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const send = async (): Promise<boolean> => {
    const text = zenPinsMessage(useZenStore.getState().pins[itemKey] ?? []);
    if (text === null) return true;
    const result =
      thread === null
        ? null
        : await startTurn({
            environmentId: threadRef.environmentId,
            input: {
              threadId: threadRef.threadId,
              message: { messageId: newMessageId(), role: "user", text, attachments: [] },
              runtimeMode: thread.runtimeMode,
              interactionMode: thread.interactionMode,
              dispatchMode: "auto",
              createdAt: new Date().toISOString(),
            },
          });
    if (result !== null && result._tag !== "Failure") {
      setZenPins(itemKey, []);
      return true;
    }
    // Interrupted means the item closed; its pins stay listed for its next send.
    if (result !== null && isAtomCommandInterrupted(result)) return false;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg("Failed to send the pinned notes")),
        description:
          result === null
            ? m(msg("The thread is not loaded yet."))
            : (thrownErrorMessage(squashAtomCommandFailure(result), m) ??
              m(msg("An error occurred."))),
        actionProps: { children: m(msg("Send again")), onClick: () => void send() },
        data: { threadRef },
      }),
    );
    return false;
  };
  return send;
}

/** The notes pinned on this item's pages, typed here; they go out with what is sent next. */
function ZenPinnedNotes({ itemKey }: { itemKey: string }) {
  const gt = useGT();
  const pins = useZenStore((state) => state.pins[itemKey]) ?? NO_PINS;
  const focusPin = useZenStore((state) => state.focusPin);
  if (pins.length === 0) return null;
  return (
    <ol
      className="m-0 flex list-none flex-col gap-2 p-0"
      aria-label={gt`Notes pinned on the pages`}
    >
      {pins.map((pin, index) => (
        <li
          key={pin.id}
          className="flex items-start gap-3 rounded-xl border border-border/70 bg-popover py-2 ps-3 pe-2"
        >
          <span className="mt-0.5 grid size-6 shrink-0 place-items-center rounded-full rounded-bl-sm bg-warning-surface text-xs font-semibold text-warning-foreground tabular-nums ring-1 ring-warning/40">
            {index + 1}
          </span>
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            {/* The page's own text, exactly as the agent reads it with the note. */}
            <p className="m-0 text-xs text-muted-foreground wrap-anywhere">
              {Object.values(zenPinPlace(pin)).filter(Boolean).join(" · ")}
            </p>
            {/* A note field inside a list row, not a standalone form field, so it is a raw textarea. */}
            <textarea
              ref={(node) => {
                if (node === null || focusPin !== pin.id) return;
                node.focus({ preventScroll: false });
                setZenFocusPin(null);
              }}
              rows={1}
              value={pin.note}
              placeholder={gt`Note`}
              aria-label={gt`Note ${{ number: index + 1 }}`}
              maxLength={ZEN_MAX_PIN_NOTE}
              className="field-sizing-content max-h-[6lh] min-h-7 w-full resize-none bg-transparent text-sm leading-normal text-foreground outline-none wrap-anywhere placeholder:text-muted-foreground"
              onChange={(event) => {
                const note = event.currentTarget.value;
                setZenPins(
                  itemKey,
                  pins.map((entry) => (entry.id === pin.id ? { ...entry, note } : entry)),
                );
              }}
            />
          </div>
          <Button
            size="icon-sm"
            variant="ghost-muted"
            aria-label={gt`Remove pin ${{ number: index + 1 }}`}
            onClick={() =>
              setZenPins(
                itemKey,
                pins.filter((entry) => entry.id !== pin.id),
              )
            }
          >
            <XIcon />
          </Button>
        </li>
      ))}
    </ol>
  );
}

function useZenSnooze(threadRef: ScopedThreadRef, mark: string, now: string) {
  const { snoozeThread } = useThreadActions();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const wakeEarly = useEnvironmentSettings(
    threadRef.environmentId,
    (settings) => settings.snoozeWakeOnRequest,
  );
  const updateSettings = useUpdateEnvironmentSettings(threadRef.environmentId);
  const resolve = useMessages();
  const apply = async (snoozedUntil: string) => {
    markZenHandled(mark, true);
    const result = await snoozeThread(threadRef, snoozedUntil);
    if (reportFailure(m(msg("Failed to snooze thread")), result, threadRef))
      markZenHandled(mark, false);
  };
  return {
    menu: {
      presets: resolveSnoozePresets(
        new Date(now),
        timestampFormat,
        threadRef.environmentId,
        resolve,
      ),
      wakeEarly,
      onSnooze: (preset: { snoozedUntil: string }) => void apply(preset.snoozedUntil),
      onCustom: async () => {
        const choice = await requestCustomSnooze();
        if (choice) await apply(choice.snoozedUntil);
      },
      onWakeEarlyChange: (next: boolean) => updateSettings({ snoozeWakeOnRequest: next }),
    },
  };
}

function ZenQuestionItem({
  thread,
  side,
  itemKey,
  threadRef,
  userInput,
  phone,
  online,
  othersWaiting,
  disabled,
  answeredElsewhere,
  onAnswered,
}: {
  thread: EnvironmentThreadShell | null;
  side: boolean;
  itemKey: string;
  threadRef: ScopedThreadRef;
  userInput: ThreadPendingUserInput;
  phone: boolean;
  /** Offline, an answer waits on this device and goes out when the machine is back. */
  online: boolean;
  /** The thread waits on another request too, so answering this one keeps the item. */
  othersWaiting: boolean;
  disabled: boolean;
  answeredElsewhere: boolean;
  onAnswered: () => void;
}) {
  const respond = useOrchestrationCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });
  const sendPinnedNotes = useSendPinnedNotes(itemKey, threadRef, thread);
  const leave = useLeaveAfterAnswer(
    zenRequestMark(threadRef.environmentId, userInput.requestId),
    onAnswered,
  );
  const stored = useZenStore((state) => state.drafts[userInput.requestId]) ?? NO_DRAFTS;
  const drafts = seedUserInputDraftAnswers(userInput.questions, stored);
  const part = useZenStore((state) => state.parts[userInput.requestId]) ?? 0;
  const [sending, setSending] = useState(false);
  const canRespond = userInput.responseCapability !== "not_resumable";
  const several = userInput.questions.length > 1;
  const outboxId = zenOutboxAnswerId(threadRef.environmentId, userInput.requestId);
  const queuedEntry = useZenOutbox((state) => state.entries[outboxId]);
  const queued = queuedEntry !== undefined;
  // Once on its way the waiting answer may land, so it can no longer be changed or taken back.
  const now = useZenNow();
  const queuedSending =
    queuedEntry !== undefined && isZenOutboxSending(queuedEntry, Date.parse(now));

  const send = async (answersDrafts: Record<string, PendingUserInputDraftAnswer>) => {
    const answers = buildPendingUserInputAnswers(userInput.questions, answersDrafts);
    if (!online) {
      // Picking the waiting answer again takes it back; another pick replaces it.
      if (answers === null) {
        removeZenOutbox(outboxId, null);
        return;
      }
      // What was typed is kept should the machine refuse it.
      const typed = userInput.questions
        .map((question) => answersDrafts[question.id]?.customAnswer?.trim() ?? "")
        .filter(Boolean)
        .join("\n\n");
      queueZenOutbox({
        id: outboxId,
        commandId: CommandId.make(randomUUID()),
        kind: "answer",
        environmentId: threadRef.environmentId,
        threadId: threadRef.threadId,
        itemKey,
        requestId: userInput.requestId,
        answers,
        ...(typed.length > 0 ? { text: typed } : {}),
        queuedAt: new Date().toISOString(),
      });
      queuePinnedNotes(itemKey, threadRef, thread);
      return;
    }
    if (answers === null || sending) return;
    setSending(true);
    leave.start(othersWaiting);
    const result = await respond({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, requestId: userInput.requestId, answers },
    });
    if (reportFailure(m(msg("Failed to submit user input.")), result, threadRef)) {
      leave.cancel();
      setSending(false);
      return;
    }
    clearZenDraft(userInput.requestId);
    setZenUndo("answered", null);
    void sendPinnedNotes();
  };

  return (
    <ZenQuestions
      side={side}
      queued={queued}
      questions={userInput.questions}
      drafts={drafts}
      answers={answeredElsewhere ? {} : undefined}
      sending={sending}
      disabled={disabled || !canRespond}
      part={phone && several ? Math.min(part, userInput.questions.length - 1) : null}
      threadRef={threadRef}
      onPart={(next) => setZenPart(userInput.requestId, next)}
      onToggle={(questionId, value) => {
        const question = userInput.questions.find((entry) => entry.id === questionId);
        if (!question || queuedSending) return;
        if (
          queued &&
          !question.multiSelect &&
          isPendingUserInputOptionSelected(question, drafts[questionId], value)
        ) {
          // The waiting answer, picked again, is taken back before it goes out.
          removeZenOutbox(outboxId, null);
          setZenDraft(userInput.requestId, questionId, { customAnswer: "" });
          return;
        }
        const next = togglePendingUserInputOptionSelection(question, drafts[questionId], value);
        setZenDraft(userInput.requestId, questionId, next);
        if (question.multiSelect) return;
        if (!several) {
          void send({ ...drafts, [questionId]: next });
          return;
        }
        const index = userInput.questions.indexOf(question);
        if (phone && index < userInput.questions.length - 1)
          window.setTimeout(() => setZenPart(userInput.requestId, index + 1), LEAVE_DELAY_MS);
      }}
      onCustomAnswer={(questionId, text) => {
        const question = userInput.questions.find((entry) => entry.id === questionId);
        if (!question) return;
        setZenDraft(
          userInput.requestId,
          questionId,
          setPendingUserInputCustomAnswer(question, drafts[questionId], text),
        );
      }}
      onSend={() => void send(drafts)}
    />
  );
}

function ZenApprovalItem({
  thread,
  itemKey,
  threadRef,
  approval,
  othersWaiting,
  disabled,
  decided,
  onAnswered,
}: {
  thread: EnvironmentThreadShell | null;
  itemKey: string;
  threadRef: ScopedThreadRef;
  approval: ThreadPendingApproval;
  /** The thread waits on another request too, so deciding this one keeps the item. */
  othersWaiting: boolean;
  disabled: boolean;
  decided: boolean;
  onAnswered: () => void;
}) {
  const respond = useOrchestrationCommand(threadEnvironment.respondToApproval, {
    reportFailure: false,
  });
  const [responding, setResponding] = useState<ProviderApprovalDecision | null>(null);
  const sendPinnedNotes = useSendPinnedNotes(itemKey, threadRef, thread);
  const leave = useLeaveAfterAnswer(
    zenRequestMark(threadRef.environmentId, approval.requestId),
    onAnswered,
  );
  return (
    <ZenApproval
      approval={approval}
      responding={responding}
      decided={decided}
      disabled={disabled}
      onDecide={async (decision) => {
        setResponding(decision);
        leave.start(othersWaiting);
        const result = await respond({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId, requestId: approval.requestId, decision },
        });
        if (reportFailure(m(msg("Failed to submit approval decision.")), result, threadRef)) {
          leave.cancel();
          setResponding(null);
          return;
        }
        setZenUndo("answered", null);
        void sendPinnedNotes();
      }}
    />
  );
}

function ZenReadItem({
  item,
  thread,
  remind,
  onDone,
}: {
  item: ZenQueueItem;
  thread: EnvironmentThreadShell | null;
  remind: ReactNode;
  onDone: () => void;
}) {
  const threadRef = item.thread;
  const visit = useOrchestrationCommand(threadEnvironment.visit, { reportFailure: false });
  const markUnread = useOrchestrationCommand(threadEnvironment.markUnread, {
    reportFailure: false,
  });
  const closeOpenItem = useAtomCommand(serverEnvironment.closeOpenItem, { reportFailure: false });
  const reopenOpenItem = useAtomCommand(serverEnvironment.reopenOpenItem, {
    reportFailure: false,
  });
  const { pinThread, unpinThread } = useThreadActions();
  const sendPinnedNotes = useSendPinnedNotes(item.key, threadRef, thread);
  const [pending, setPending] = useState<"done" | "keep" | null>(null);

  // Marking read takes the item off the server's list before Zen moves on; that is no answer
  // from elsewhere.
  const begin = (action: "done" | "keep") => {
    setPending(action);
    setZenAnswering(item.key, true);
  };
  const fail = () => {
    setPending(null);
    setZenAnswering(item.key, false);
  };
  const leave = (action: ZenUndoAction, undo: () => Promise<void>) => {
    markZenHandled(item.key, true);
    setZenUndo(action, async () => {
      markZenHandled(item.key, false);
      setZenAnswering(item.key, false);
      await undo();
    });
    onDone();
  };

  const closeRequests = async () => {
    for (const openItem of item.openItems) {
      const result = await closeOpenItem({
        environmentId: openItem.environmentId,
        input: { itemId: openItem.itemId, resolution: "done" },
      });
      if (reportFailure(m(msg("Failed to close the request")), result, threadRef)) return false;
    }
    return true;
  };
  const reopenRequests = async () => {
    for (const openItem of item.openItems) {
      const result = await reopenOpenItem({
        environmentId: openItem.environmentId,
        input: { itemId: openItem.itemId },
      });
      reportFailure(m(msg("Failed to reopen the request")), result, threadRef);
    }
  };
  const markRead = async () => {
    if (item.kind !== "reply") return true;
    const result = await visit({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, visitedAt: new Date().toISOString() },
    });
    return !reportFailure(m(msg("Failed to mark the thread read")), result, threadRef);
  };
  const markUnreadAgain = async () => {
    if (item.kind !== "reply") return;
    const result = await markUnread({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    });
    reportFailure(m(msg("Failed to mark the thread unread")), result, threadRef);
  };

  return (
    <ZenReadActions
      pending={pending}
      remind={remind}
      onDone={async () => {
        begin("done");
        // Pinned notes go out first, so a note that fails keeps the item open with its pins.
        const ok = (await sendPinnedNotes()) && (await markRead()) && (await closeRequests());
        if (!ok) return fail();
        setPending(null);
        leave(
          item.openItems.length > 0 && item.kind === "openItem" ? "closed" : "done",
          async () => {
            await Promise.all([markUnreadAgain(), reopenRequests()]);
          },
        );
      }}
      onKeep={
        item.kind === "reply" && thread !== null && thread.pinnedAt == null
          ? async () => {
              begin("keep");
              if (!(await sendPinnedNotes())) return fail();
              const pinned = await pinThread(threadRef);
              const ok =
                !reportFailure(m(msg("Failed to pin thread")), pinned, threadRef) &&
                (await markRead());
              if (!ok) return fail();
              setPending(null);
              leave("kept", async () => {
                await unpinThread(threadRef);
                await markUnreadAgain();
              });
            }
          : null
      }
    />
  );
}

/** The dock answers what the item asks: a free answer, feedback on an approval, or a reply. */
function ZenItemDock({
  item,
  thread,
  approval,
  userInput,
  othersWaiting,
  online,
  disabled,
  onSent,
}: {
  item: ZenQueueItem;
  thread: EnvironmentThreadShell | null;
  approval: ThreadPendingApproval | null;
  userInput: ThreadPendingUserInput | null;
  /** The thread waits on another request too, so answering this one keeps the item. */
  othersWaiting: boolean;
  /** Offline, an answer or a reply waits on this device; an approval cannot be decided. */
  online: boolean;
  disabled: boolean;
  onSent: () => void;
}) {
  const gt = useGT();
  const threadRef = item.thread;
  const text = useZenStore((state) => state.dock[item.key]) ?? "";
  const hasNotes = useZenStore((state) => (state.pins[item.key]?.length ?? 0) > 0);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [pending, setPending] = useState(false);
  const respondToInput = useOrchestrationCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });
  const respondToApproval = useOrchestrationCommand(threadEnvironment.respondToApproval, {
    reportFailure: false,
  });
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const sendPinnedNotes = useSendPinnedNotes(item.key, threadRef, thread);
  const speech = useTextFieldSpeech({
    environmentId: threadRef.environmentId,
    projectId: thread?.projectId ?? null,
    ownerKey: `zen:${item.key}`,
    text,
    textareaRef,
    onTextChange: (next) => setZenDock(item.key, next),
    disabled: disabled || !online,
    offerSetup: true,
  });

  // The free answer belongs to the one question a message asks; several questions answer inline.
  const freeQuestion =
    userInput !== null &&
    userInput.questions.length === 1 &&
    userInput.questions[0]!.allowCustomAnswer !== false
      ? userInput.questions[0]!
      : null;
  // Text that cannot answer the request goes to the thread as a reply; the request stays open.
  const mode =
    approval !== null && approval.supportsFeedback && approval.responseCapability === "live"
      ? "feedback"
      : approval === null &&
          freeQuestion !== null &&
          userInput?.responseCapability !== "not_resumable"
        ? "answer"
        : thread !== null
          ? "reply"
          : null;
  const requestStaysOpen = mode === "reply" && (approval !== null || userInput !== null);
  const blocked = disabled || (!online && mode === "feedback");

  if (mode === null) return null;

  const submit = async () => {
    const typed = text.trim();
    const notes = zenPinsMessage(useZenStore.getState().pins[item.key] ?? []);
    if ((typed.length === 0 && notes === null) || pending || blocked) return;
    // Notes alone go to the thread as a message; the request they were pinned for stays open.
    const sendMode = typed.length === 0 ? "reply" : mode;
    const staysOpen = sendMode === "reply" && (approval !== null || userInput !== null);
    // Pinned notes travel in the same message as a reply or feedback, and after an answer.
    const inline = sendMode === "answer" ? null : notes;
    const value = [typed, inline].filter(Boolean).join("\n\n");
    // What this send answers: the question or approval it settles, or the reply item itself.
    const mark =
      sendMode === "answer" && userInput
        ? zenRequestMark(threadRef.environmentId, userInput.requestId)
        : sendMode === "feedback" && approval
          ? zenRequestMark(threadRef.environmentId, approval.requestId)
          : zenMarkOf(item);
    const leaves = sendMode === "reply" || !othersWaiting;
    if (!online) {
      queueDockText(value, sendMode);
      if (notes !== null && inline === null) queueDockText(notes, "reply");
      if (notes !== null) setZenPins(item.key, []);
      setZenDock(item.key, "");
      if (!staysOpen && sendMode === "reply") {
        markZenHandled(mark, true);
        onSent();
      }
      return;
    }
    setPending(true);
    if (!staysOpen) setZenAnswering(mark, true);
    let failed = false;
    if (sendMode === "answer" && freeQuestion && userInput) {
      const draft = setPendingUserInputCustomAnswer(freeQuestion, undefined, value);
      const answers = buildPendingUserInputAnswers(userInput.questions, {
        [freeQuestion.id]: draft,
      });
      if (answers === null) {
        setPending(false);
        setZenAnswering(mark, false);
        return;
      }
      const result = await respondToInput({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId, requestId: userInput.requestId, answers },
      });
      failed = reportFailure(m(msg("Failed to submit user input.")), result, threadRef);
    } else if (sendMode === "feedback" && approval) {
      const sent = await sendApprovalFeedback(approval, value, (requestId, decision, feedback) =>
        respondToApproval({
          environmentId: threadRef.environmentId,
          input: {
            threadId: threadRef.threadId,
            requestId,
            decision,
            ...(feedback === undefined ? {} : { feedback }),
          },
        }),
      );
      failed = !sent;
      if (failed) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: m(msg("Failed to submit approval decision.")),
            data: { threadRef },
          }),
        );
      }
    } else if (sendMode === "reply" && thread) {
      const createdAt = new Date().toISOString();
      const result = await startTurn({
        environmentId: threadRef.environmentId,
        input: {
          threadId: threadRef.threadId,
          message: { messageId: newMessageId(), role: "user", text: value, attachments: [] },
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          dispatchMode: "auto",
          createdAt,
        },
      });
      failed = reportFailure(m(msg("Failed to send the message")), result, threadRef);
    }
    setPending(false);
    if (failed) {
      setZenAnswering(mark, false);
      return;
    }
    if (inline !== null) setZenPins(item.key, []);
    else if (sendMode === "answer") void sendPinnedNotes();
    setZenDock(item.key, "");
    if (staysOpen) return;
    markZenHandled(mark, true);
    setZenUndo(sendMode === "reply" ? "replied" : "answered", null);
    if (leaves) onSent();
  };

  // Offline the text waits on this device: a typed answer as the request's answer, else a message.
  const queueDockText = (value: string, sendMode: typeof mode) => {
    const queuedAt = new Date().toISOString();
    const base = {
      commandId: CommandId.make(randomUUID()),
      environmentId: threadRef.environmentId,
      threadId: threadRef.threadId,
      itemKey: item.key,
      queuedAt,
    };
    if (sendMode === "answer" && freeQuestion && userInput) {
      const answers = buildPendingUserInputAnswers(userInput.questions, {
        [freeQuestion.id]: setPendingUserInputCustomAnswer(freeQuestion, undefined, value),
      });
      if (answers === null) return;
      queueZenOutbox({
        ...base,
        id: zenOutboxAnswerId(threadRef.environmentId, userInput.requestId),
        kind: "answer",
        requestId: userInput.requestId,
        answers,
        text: value,
      });
      return;
    }
    if (!thread) return;
    const messageId = newMessageId();
    queueZenOutbox({
      ...base,
      id: `message:${messageId}`,
      kind: "message",
      messageId,
      text: value,
      runtimeMode: thread.runtimeMode,
      interactionMode: thread.interactionMode,
    });
  };

  return (
    <ZenDock
      textareaRef={textareaRef}
      value={text}
      onChange={(next) => setZenDock(item.key, next)}
      onSubmit={() => void submit()}
      placeholder={
        mode === "feedback"
          ? gt`Tell the agent what to do instead`
          : requestStaysOpen || mode === "answer"
            ? gt`Your answer`
            : gt`Reply to the thread`
      }
      label={requestStaysOpen || mode !== "reply" ? gt`Your answer` : gt`Reply to the thread`}
      submitLabel={
        mode === "feedback"
          ? gt`Decline and send this to the agent`
          : requestStaysOpen || mode === "answer"
            ? gt`Send your answer`
            : gt`Send the reply`
      }
      sendsAlone={hasNotes}
      lead={mode === "answer" && (freeQuestion?.options.length ?? 0) === 0}
      disabled={blocked}
      pending={pending}
      waiting={!online}
      voice={<TextFieldSpeechControls speech={speech} disabled={disabled || !online} />}
    />
  );
}
