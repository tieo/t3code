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
  isAtomCommandOutcomeUnknown,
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
import { useRef, useState, type ReactNode } from "react";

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
  ZenAnswerMark,
  ZenEnded,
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
  resolveZenSections,
  sameZenSections,
  zenActiveSection,
  zenCardEnd,
  zenDockSection,
  zenPinPlace,
  zenPinsMessage,
  zenRequestMark,
  zenThreadKey,
  ZEN_MAX_PIN_NOTE,
  type ZenSection,
} from "./zen.logic";
import {
  canTakeBackZenOutbox,
  isZenOutboxSending,
  queueZenOutbox,
  takeBackZenOutbox,
  useZenOutbox,
  zenOutboxAnswerId,
} from "./zenOutbox";
import { useZenNow } from "./useZenQueue";
import {
  clearZenDraft,
  setZenDock,
  setZenDraft,
  setZenDockTarget,
  setZenFocusPin,
  setZenLeaving,
  setZenPart,
  setZenPins,
  setZenUndo,
  stepZenAnswer,
  useZenStore,
  type ZenPin,
} from "./zenStore";

const NO_DRAFTS: Record<string, PendingUserInputDraftAnswer> = {};
const NO_PINS: ReadonlyArray<ZenPin> = [];
const NO_SECTIONS: ReadonlyArray<ZenSection> = [];
// On a phone, a picked option shows a moment before the next question of the message takes its place.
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

/** How an answer that did not land ends: one that may have landed still counts as given here. */
const answerEnd = (result: AtomCommandResult<unknown, unknown>) =>
  isAtomCommandOutcomeUnknown(result) ? "unsure" : "failed";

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
  /** The item left the queue while shown, without an action from here. */
  ended: boolean;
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
  const threadKey = zenThreadKey(threadRef);
  const turnItems = useThreadVisibleTurnItems(threadRef);
  const turn = readLatestTurn(turnItems);
  const pending = useAtomValue(environmentThreadDetails.pendingRequestsAtom(threadRef));
  const asks = item.kind === "approval" || item.kind === "question";
  // Each pending request is a section; one answered here leaves at once, one answered elsewhere
  // stays, marked, so the sections around it never move.
  const answers = useZenStore((state) => state.answers);
  const outcomes = useAtomValue(environmentThreadDetails.requestOutcomesAtom(threadRef));
  const answerOf = (requestId: string) =>
    answers[zenRequestMark(threadRef.environmentId, requestId)];
  const [sections, setSections] = useState<ReadonlyArray<ZenSection>>(NO_SECTIONS);
  const nextSections = resolveZenSections({
    pending,
    previous: sections,
    hidden: (requestId) => answerOf(requestId)?.sending === true,
    answeredHere: (requestId) => answerOf(requestId) !== undefined,
    outcome: (requestId) => outcomes.get(requestId),
  });
  if (!sameZenSections(nextSections, sections)) setSections(nextSections);
  const waitingCount = nextSections.filter((section) => section.ended === null).length;
  const loading = asks && pending === null && nextSections.length === 0;

  // The user is in one section: the dock, number keys and pins act on it, and its text and pins
  // belong to that request, never to the thread.
  const chosen = useZenStore((state) => state.dockTarget[threadKey]) ?? null;
  const active = zenActiveSection(nextSections, chosen);
  const target = active?.requestId ?? null;
  const dockKey = target === null ? item.key : zenRequestMark(threadRef.environmentId, target);
  const choose = (section: ZenSection) => {
    if (section.ended === null) setZenDockTarget(threadKey, section.requestId);
  };

  const now = useZenNow();
  const snoozeAllowed = thread !== null && canSnooze(thread, { now });
  const snooze = useZenSnooze(threadRef, item.key, now, props.onNext);

  const words = turn.messageItemIds.map((itemId) => (
    <ZenAgentMessage key={itemId} threadRef={threadRef} itemId={itemId} />
  ));
  const showYouAsked = item.kind === "reply" && item.openItems.length === 0 && turn.userMessage;
  // The user's own requests and the thread's requests, oldest first, all shown together.
  const parts = [
    ...item.openItems.map((openItem) => ({ at: openItem.createdAt, openItem, section: null })),
    ...nextSections.map((section) => ({ at: section.createdAt, openItem: null, section })),
  ].toSorted((left, right) => left.at.localeCompare(right.at));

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
      {props.ended ? (
        <ZenEnded
          end={zenCardEnd(
            nextSections,
            item.requestId === null ? undefined : outcomes.get(item.requestId),
          )}
          onNext={props.onNext}
        />
      ) : null}
      {loading ? <ZenRequestSkeleton /> : null}
      {parts.map(({ openItem, section }, index) =>
        openItem !== null ? (
          <div key={openItem.itemId} className="flex flex-col gap-3">
            <ZenYouAsked text={openItem.text} at={openItem.createdAt} />
            <ZenProgress note={openItem.lastNote} at={openItem.lastProgressAt} />
          </div>
        ) : section !== null ? (
          <section
            key={section.requestId}
            data-zen-section=""
            data-zen-request={section.requestId}
            data-zen-active={section.requestId === target ? "" : undefined}
            aria-current={waitingCount > 1 && section.requestId === target ? "true" : undefined}
            className={cn(
              "flex flex-col gap-3",
              // Each request of the thread reads as its own part of the card.
              index > 0 && parts[index - 1]?.section != null && "border-t border-border/50 pt-5",
              waitingCount > 1 &&
                section.requestId === target &&
                "-ms-3.5 border-s-2 border-s-primary/60 ps-3",
            )}
            onFocusCapture={() => choose(section)}
            onPointerDownCapture={() => choose(section)}
          >
            {section.kind === "approval" ? (
              <ZenApprovalItem
                thread={thread}
                threadRef={threadRef}
                approval={section.approval}
                othersWaiting={waitingCount > 1}
                disabled={!props.online || section.ended !== null}
                decided={section.ended !== null}
                onAnswered={props.onNext}
              />
            ) : (
              <ZenQuestionItem
                thread={thread}
                side={turn.pages.length > 0 && !phone}
                itemKey={item.key}
                threadRef={threadRef}
                userInput={section.userInput}
                phone={phone}
                online={props.online}
                othersWaiting={waitingCount > 1}
                ended={section.ended !== null}
                onAnswered={props.onNext}
              />
            )}
            {section.ended !== null ? <ZenEnded end={section.ended} /> : null}
          </section>
        ) : null,
      )}
      <ZenWaitingToSend itemKey={item.key} />
      <ZenPinnedNotes pinKey={dockKey} />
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
      key={dockKey}
      item={item}
      thread={thread}
      dockKey={dockKey}
      section={zenDockSection(active)}
      sectionsWaiting={waitingCount > 0}
      othersWaiting={waitingCount > 1}
      online={props.online}
      disabled={props.ended}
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
          pinKey={dockKey}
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
                pinKey={dockKey}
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
 * A request answered here leaves its section at once; the card leaves Zen once nothing else in it
 * waits. A failed answer takes the mark back, so the section returns.
 */
function answerRequest(threadRef: ScopedThreadRef, requestId: string, onAnswered: () => void) {
  const mark = zenRequestMark(threadRef.environmentId, requestId);
  return {
    start: (othersWaiting: boolean) => {
      stepZenAnswer(mark, "send");
      if (!othersWaiting) onAnswered();
    },
    sent: () => stepZenAnswer(mark, "sent"),
    cancel: (result: AtomCommandResult<unknown, unknown>) => stepZenAnswer(mark, answerEnd(result)),
    /** Given offline: it waits on this device, and its request still shows. */
    queued: () => stepZenAnswer(mark, "queue"),
  };
}

/** Offline, a request's pinned notes wait as a message to its thread, sent after its answer. */
function queuePinnedNotes(
  pinKey: string,
  itemKey: string,
  threadRef: ScopedThreadRef,
  thread: EnvironmentThreadShell | null,
  after: string,
) {
  const pins = useZenStore.getState().pins[pinKey] ?? [];
  const text = zenPinsMessage(pins);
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
    after,
    pins: { key: pinKey, pins },
  });
  setZenPins(pinKey, []);
}

/**
 * Text given offline for this item, waiting on this device. Each can be taken back until a window
 * first tries to send it; from then on it may land, so it stays.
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
            {canTakeBackZenOutbox(entry) ? (
              <Button
                size="icon-sm"
                variant="ghost-muted"
                aria-label={gt`Take back`}
                title={gt`Take this back before it is sent`}
                onClick={() => takeBackZenOutbox(entry.id, entry.commandId)}
              >
                <XIcon />
              </Button>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * Sends a request's pinned notes to its thread, then forgets them. Resolves false when they are
 * still to be sent; the pins stay and a toast offers to send them again.
 */
function useSendPinnedNotes(
  pinKey: string,
  threadRef: ScopedThreadRef,
  thread: EnvironmentThreadShell | null,
) {
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const send = async (): Promise<boolean> => {
    const text = zenPinsMessage(useZenStore.getState().pins[pinKey] ?? []);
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
      setZenPins(pinKey, []);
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

/** The notes pinned for the request the dock answers, typed here; they go out with its answer. */
function ZenPinnedNotes({ pinKey }: { pinKey: string }) {
  const gt = useGT();
  const pins = useZenStore((state) => state.pins[pinKey]) ?? NO_PINS;
  const focusPin = useZenStore((state) => state.focusPin);
  if (pins.length === 0) return null;
  return (
    <ol
      className="m-0 flex list-none flex-col gap-2 p-0"
      aria-label={gt`Notes pinned on the pages`}
    >
      {pins.map((pin, index) => {
        // The page's own text, exactly as the agent reads it with the note.
        const place = zenPinPlace(pin);
        return (
          <li
            key={pin.id}
            className="flex items-start gap-3 rounded-xl border border-border/70 bg-popover py-2 ps-3 pe-2"
          >
            <span className="mt-0.5 grid size-6 shrink-0 place-items-center rounded-full rounded-bl-sm bg-warning-surface text-xs font-semibold text-warning-foreground tabular-nums ring-1 ring-warning/40">
              {index + 1}
            </span>
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <p className="m-0 text-xs text-muted-foreground wrap-anywhere">
                {[place.page, place.state, place.at].filter(Boolean).join(" · ")}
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
                    pinKey,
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
                  pinKey,
                  pins.filter((entry) => entry.id !== pin.id),
                )
              }
            >
              <XIcon />
            </Button>
          </li>
        );
      })}
    </ol>
  );
}

/** Snoozing here moves on; the server's snooze takes the item out of the list, and back later. */
function useZenSnooze(
  threadRef: ScopedThreadRef,
  itemKey: string,
  now: string,
  onSnoozed: () => void,
) {
  const { snoozeThread } = useThreadActions();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const wakeEarly = useEnvironmentSettings(
    threadRef.environmentId,
    (settings) => settings.snoozeWakeOnRequest,
  );
  const updateSettings = useUpdateEnvironmentSettings(threadRef.environmentId);
  const resolve = useMessages();
  const apply = async (snoozedUntil: string) => {
    setZenLeaving(itemKey, true);
    const result = await snoozeThread(threadRef, snoozedUntil);
    if (reportFailure(m(msg("Failed to snooze thread")), result, threadRef)) {
      setZenLeaving(itemKey, false);
      return;
    }
    onSnoozed();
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
  ended,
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
  /** The thread waits on another request too, so answering this one keeps the card. */
  othersWaiting: boolean;
  /** The request left the list without an answer from here. */
  ended: boolean;
  onAnswered: () => void;
}) {
  const respond = useOrchestrationCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });
  const pinKey = zenRequestMark(threadRef.environmentId, userInput.requestId);
  const sendPinnedNotes = useSendPinnedNotes(pinKey, threadRef, thread);
  const answer = answerRequest(threadRef, userInput.requestId, onAnswered);
  const stored = useZenStore((state) => state.drafts[userInput.requestId]) ?? NO_DRAFTS;
  const drafts = seedUserInputDraftAnswers(userInput.questions, stored);
  const part = useZenStore((state) => state.parts[userInput.requestId]) ?? 0;
  const [sending, setSending] = useState(false);
  const canRespond = userInput.responseCapability !== "not_resumable";
  const several = userInput.questions.length > 1;
  const outboxId = zenOutboxAnswerId(threadRef.environmentId, userInput.requestId);
  const queuedEntry = useZenOutbox((state) => state.entries[outboxId]);
  const queued = queuedEntry !== undefined;
  // Once a window tried to send the waiting answer it may land, so it can no longer change.
  const queuedFixed = queuedEntry !== undefined && !canTakeBackZenOutbox(queuedEntry);

  const send = async (answersDrafts: Record<string, PendingUserInputDraftAnswer>) => {
    const answers = buildPendingUserInputAnswers(userInput.questions, answersDrafts);
    if (!online) {
      if (queuedFixed) return;
      // Picking the waiting answer again takes it back; another pick replaces it.
      if (answers === null) {
        takeBackZenOutbox(outboxId, null);
        return;
      }
      // What was typed is kept should the machine refuse it.
      const typed = userInput.questions
        .map((question) => answersDrafts[question.id]?.customAnswer?.trim() ?? "")
        .filter(Boolean)
        .join("\n\n");
      if (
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
        })
      ) {
        answer.queued();
        queuePinnedNotes(pinKey, itemKey, threadRef, thread, outboxId);
      }
      return;
    }
    if (answers === null || sending) return;
    setSending(true);
    answer.start(othersWaiting);
    const result = await respond({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, requestId: userInput.requestId, answers },
    });
    if (reportFailure(m(msg("Failed to submit user input.")), result, threadRef)) {
      answer.cancel(result);
      setSending(false);
      return;
    }
    answer.sent();
    clearZenDraft(userInput.requestId);
    setZenUndo("answered", null);
    // Notes go after the answer, as offline, so the agent reads them with it.
    void sendPinnedNotes();
  };

  return (
    <ZenQuestions
      side={side}
      queued={queued}
      questions={userInput.questions}
      drafts={drafts}
      answers={ended ? {} : undefined}
      sending={sending || queuedFixed}
      disabled={ended || !canRespond}
      part={phone && several ? Math.min(part, userInput.questions.length - 1) : null}
      threadRef={threadRef}
      onPart={(next) => setZenPart(userInput.requestId, next)}
      onToggle={(questionId, value) => {
        const question = userInput.questions.find((entry) => entry.id === questionId);
        if (!question || queuedFixed) return;
        if (
          queued &&
          !question.multiSelect &&
          isPendingUserInputOptionSelected(question, drafts[questionId], value)
        ) {
          // The waiting answer, picked again, is taken back before it goes out.
          takeBackZenOutbox(outboxId, null);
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
  threadRef,
  approval,
  othersWaiting,
  disabled,
  decided,
  onAnswered,
}: {
  thread: EnvironmentThreadShell | null;
  threadRef: ScopedThreadRef;
  approval: ThreadPendingApproval;
  /** The thread waits on another request too, so deciding this one keeps the card. */
  othersWaiting: boolean;
  disabled: boolean;
  decided: boolean;
  onAnswered: () => void;
}) {
  const respond = useOrchestrationCommand(threadEnvironment.respondToApproval, {
    reportFailure: false,
  });
  const [responding, setResponding] = useState<ProviderApprovalDecision | null>(null);
  const sendPinnedNotes = useSendPinnedNotes(
    zenRequestMark(threadRef.environmentId, approval.requestId),
    threadRef,
    thread,
  );
  const answer = answerRequest(threadRef, approval.requestId, onAnswered);
  return (
    <ZenApproval
      approval={approval}
      responding={responding}
      decided={decided}
      disabled={disabled}
      onDecide={async (decision) => {
        setResponding(decision);
        answer.start(othersWaiting);
        const result = await respond({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId, requestId: approval.requestId, decision },
        });
        if (reportFailure(m(msg("Failed to submit approval decision.")), result, threadRef)) {
          answer.cancel(result);
          setResponding(null);
          return;
        }
        answer.sent();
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
  // from elsewhere. Undo asks the server again, and the item comes back by itself.
  const begin = (action: "done" | "keep") => {
    setPending(action);
    setZenLeaving(item.key, true);
  };
  const fail = () => {
    setPending(null);
    setZenLeaving(item.key, false);
  };
  const leave = (action: ZenUndoAction, undo: () => Promise<void>) => {
    setZenUndo(action, undo);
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

/**
 * The dock answers the section it is bound to: a free answer to a lone question, feedback on an
 * approval, or else a reply to the thread. Its text and pins belong to that request.
 */
function ZenItemDock({
  item,
  thread,
  dockKey,
  section,
  sectionsWaiting,
  othersWaiting,
  online,
  disabled,
  onSent,
}: {
  item: ZenQueueItem;
  thread: EnvironmentThreadShell | null;
  /** The request the dock answers, or the item for a reply: what its text and pins are kept by. */
  dockKey: string;
  section: ZenSection | null;
  /** Some section waits, so a reply goes to the thread while every request stays open. */
  sectionsWaiting: boolean;
  /** Another section waits besides this one, so answering it keeps the card. */
  othersWaiting: boolean;
  /** Offline, an answer or a reply waits on this device; an approval cannot be decided. */
  online: boolean;
  disabled: boolean;
  onSent: () => void;
}) {
  const gt = useGT();
  const threadRef = item.thread;
  const threadKey = zenThreadKey(threadRef);
  const text = useZenStore((state) => state.dock[dockKey]) ?? "";
  const hasNotes = useZenStore((state) => (state.pins[dockKey]?.length ?? 0) > 0);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [pending, setPending] = useState(false);
  const respondToInput = useOrchestrationCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });
  const respondToApproval = useOrchestrationCommand(threadEnvironment.respondToApproval, {
    reportFailure: false,
  });
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const sendPinnedNotes = useSendPinnedNotes(dockKey, threadRef, thread);
  const approval = section?.kind === "approval" ? section.approval : null;
  const userInput = section?.kind === "question" ? section.userInput : null;
  const outboxId =
    userInput === null ? null : zenOutboxAnswerId(threadRef.environmentId, userInput.requestId);
  const queuedEntry = useZenOutbox((state) =>
    outboxId === null ? undefined : state.entries[outboxId],
  );
  // The answer given offline is on its way: what is typed now stays here until it settles.
  const queuedFixed = queuedEntry !== undefined && !canTakeBackZenOutbox(queuedEntry);
  const setText = (next: string) => {
    // Typing binds the dock to its section, so a request arriving later never takes it over.
    if (section !== null) setZenDockTarget(threadKey, section.requestId);
    setZenDock(dockKey, next);
  };
  const speech = useTextFieldSpeech({
    environmentId: threadRef.environmentId,
    projectId: thread?.projectId ?? null,
    ownerKey: `zen:${dockKey}`,
    text,
    textareaRef,
    onTextChange: setText,
    disabled: disabled || !online,
    offerSetup: true,
  });

  const freeQuestion = userInput !== null ? (userInput.questions[0] ?? null) : null;
  const mode =
    approval !== null
      ? "feedback"
      : userInput !== null
        ? "answer"
        : thread !== null
          ? "reply"
          : null;
  const requestStaysOpen = mode === "reply" && sectionsWaiting;
  const blocked = disabled || (!online && mode === "feedback");

  if (mode === null) return null;

  const submit = async () => {
    const typed = text.trim();
    const notes = zenPinsMessage(useZenStore.getState().pins[dockKey] ?? []);
    if ((typed.length === 0 && notes === null) || pending || blocked || queuedFixed) return;
    // Notes alone go to the thread as a message; the request they were pinned for stays open.
    const sendMode = typed.length === 0 ? "reply" : mode;
    const staysOpen = sendMode === "reply" && sectionsWaiting;
    // Pinned notes travel in the same message as a reply or feedback, and after an answer.
    const inline = sendMode === "answer" ? null : notes;
    const value = [typed, inline].filter(Boolean).join("\n\n");
    const answering =
      sendMode === "answer" && userInput !== null
        ? userInput.requestId
        : sendMode === "feedback" && approval !== null
          ? approval.requestId
          : null;
    const mark = answering === null ? null : zenRequestMark(threadRef.environmentId, answering);
    const leaves = answering === null ? !staysOpen : !othersWaiting;
    if (!online) {
      const answerId = queueDockText(value, sendMode, null);
      if (answerId === false) return;
      if (answerId !== null && mark !== null) stepZenAnswer(mark, "queue");
      if (notes !== null && inline === null)
        queueDockText(notes, "reply", answerId, useZenStore.getState().pins[dockKey]);
      if (notes !== null) setZenPins(dockKey, []);
      setZenDock(dockKey, "");
      if (!staysOpen && sendMode === "reply") {
        setZenLeaving(item.key, true);
        onSent();
      }
      return;
    }
    setPending(true);
    if (mark !== null) stepZenAnswer(mark, "send");
    else if (!staysOpen) setZenLeaving(item.key, true);
    let failed = false;
    let unknown = false;
    if (sendMode === "answer" && freeQuestion && userInput) {
      const draft = setPendingUserInputCustomAnswer(freeQuestion, undefined, value);
      const answers = buildPendingUserInputAnswers(userInput.questions, {
        [freeQuestion.id]: draft,
      });
      if (answers === null) {
        setPending(false);
        if (mark !== null) stepZenAnswer(mark, "failed");
        return;
      }
      const result = await respondToInput({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId, requestId: userInput.requestId, answers },
      });
      failed = reportFailure(m(msg("Failed to submit user input.")), result, threadRef);
      unknown = failed && answerEnd(result) === "unsure";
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
      if (mark !== null) stepZenAnswer(mark, unknown ? "unsure" : "failed");
      else setZenLeaving(item.key, false);
      return;
    }
    if (mark !== null) stepZenAnswer(mark, "sent");
    if (inline !== null) setZenPins(dockKey, []);
    else if (sendMode === "answer") void sendPinnedNotes();
    setZenDock(dockKey, "");
    if (staysOpen) return;
    setZenUndo(sendMode === "reply" ? "replied" : "answered", null);
    if (leaves) onSent();
  };

  // Offline the text waits on this device: a typed answer as the request's answer, else a message.
  // False when the request's answer is already on its way, so the text stays in the dock.
  const queueDockText = (
    value: string,
    sendMode: typeof mode,
    after: string | null,
    pins?: ReadonlyArray<ZenPin>,
  ): string | null | false => {
    const queuedAt = new Date().toISOString();
    const base = {
      commandId: CommandId.make(randomUUID()),
      environmentId: threadRef.environmentId,
      threadId: threadRef.threadId,
      itemKey: item.key,
      queuedAt,
    };
    if (sendMode === "answer" && freeQuestion && userInput && outboxId !== null) {
      const answers = buildPendingUserInputAnswers(userInput.questions, {
        [freeQuestion.id]: setPendingUserInputCustomAnswer(freeQuestion, undefined, value),
      });
      if (answers === null) return false;
      const queued = queueZenOutbox({
        ...base,
        id: outboxId,
        kind: "answer",
        requestId: userInput.requestId,
        answers,
        text: value,
      });
      return queued ? outboxId : false;
    }
    if (!thread) return false;
    const messageId = newMessageId();
    queueZenOutbox({
      ...base,
      id: `message:${messageId}`,
      kind: "message",
      messageId,
      text: value,
      runtimeMode: thread.runtimeMode,
      interactionMode: thread.interactionMode,
      ...(after === null ? {} : { after }),
      ...(pins === undefined ? {} : { pins: { key: dockKey, pins } }),
    });
    return null;
  };

  return (
    <ZenDock
      textareaRef={textareaRef}
      value={text}
      onChange={setText}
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
      pending={pending || queuedFixed}
      waiting={!online}
      voice={<TextFieldSpeechControls speech={speech} disabled={disabled || !online} />}
    />
  );
}
