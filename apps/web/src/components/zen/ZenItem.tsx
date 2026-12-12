import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import {
  resolvePendingUserInputAnswer,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import {
  seedUserInputDraftAnswers,
  type ThreadPendingApproval,
  type ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import type { ZenItem as ZenQueueItem } from "@t3tools/client-runtime/state/zen-queue";
import type { ProviderApprovalDecision, ScopedThreadRef } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { CircleAlertIcon, ClockIcon, LoaderCircleIcon, XIcon } from "lucide-react";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

import {
  useClientSettings,
  useEnvironmentSettings,
  useUpdateEnvironmentSettings,
} from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { TextFieldSpeechControls, useTextFieldSpeech } from "~/speech/useTextFieldSpeech";
import { useAssistantMessageText, useThreadVisibleTurnItems } from "~/state/entities";
import { environmentThreadDetails } from "~/state/threads";
import { requestCustomSnooze } from "../customSnoozeDialogStore";
import { resolveSnoozePresets } from "../Sidebar.snooze";

import { ZenRequestInfo } from "../infoItems/ZenRequestInfo";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import { ZenApproval } from "./ZenApproval";
import { ZenRemindButton, ZenSnoozeButton, ZenSnoozeMenu } from "./ZenControls";
import { ZenDock } from "./ZenDock";
import {
  ZenAnswerMark,
  ZenEnded,
  ZenMeta,
  ZenProgress,
  ZenWaiting,
  ZenReadActions,
  ZenWords,
  ZenYouAsked,
} from "./ZenItemParts";
import { ZenMockPane } from "./ZenMockPane";
import { ZenQuestions } from "./ZenQuestions";
import {
  readLatestTurn,
  zenCardEnd,
  zenPinPlace,
  ZEN_MAX_PIN_NOTE,
  type ZenPin,
  type ZenSection,
} from "./zen.logic";
import {
  zenCanTakeBack,
  zenCardView,
  zenDockPending,
  zenEntrySending,
  zenItemActions,
  zenRefusals,
  zenLeavePending,
  zenRequestState,
  type ZenMachine,
  type ZenRefusal,
} from "./zenMachine";
import type { ZenOutboxEntry } from "./zenOutbox";
import { useZenNow } from "./useZenQueue";
import { dispatchZen, setZenFocusPin, setZenPart, useZenStore } from "./zenStore";

const NO_DRAFTS: Record<string, PendingUserInputDraftAnswer> = {};
const NO_PINS: ReadonlyArray<ZenPin> = [];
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
  const outcomes = useAtomValue(environmentThreadDetails.requestOutcomesAtom(threadRef));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the thread's requests come from its detail store; Zen's machine hears each change before paint
  useLayoutEffect(
    () => dispatchZen({ type: "detail", thread: threadRef, pending, outcomes }),
    [threadRef, pending, outcomes],
  );
  const machine = useZenStore((state) => state.machine);
  const asks = item.kind === "approval" || item.kind === "question";
  // Each pending request is a section; one answered here leaves at once, one answered elsewhere
  // stays, marked, so the sections around it never move. The user is in one section: the dock,
  // number keys and pins act on it.
  const card = zenCardView(machine);
  const sections = card.sections;
  const waitingCount = card.waitingCount;
  const loading = asks && !card.heard && sections.length === 0;
  const target = card.active?.requestId ?? null;
  const dockKey = card.dockKey;
  const choose = (section: ZenSection) => {
    if (section.ended === null) dispatchZen({ type: "choose", requestId: section.requestId });
  };

  const now = useZenNow();
  const actions = zenItemActions(machine, item);
  const snoozeAllowed = actions.remind;
  const snooze = useZenSnooze(threadRef, now);
  const leaving = zenLeavePending(machine, item.key, Date.parse(now));
  const refused = zenRefusals(machine, item.key);

  const words = turn.messageItemIds.map((itemId) => (
    <ZenAgentMessage key={itemId} threadRef={threadRef} itemId={itemId} />
  ));
  const showYouAsked = item.kind === "reply" && item.openItems.length === 0 && turn.userMessage;
  // The user's own requests and the thread's requests, oldest first, all shown together.
  const parts = [
    ...item.openItems
      .filter(() => !asks)
      .map((openItem) => ({ at: openItem.createdAt, openItem, section: null })),
    ...sections
      .filter(
        (section) => section.requestId === target || (target === null && section === sections[0]),
      )
      .map((section) => ({ at: section.createdAt, openItem: null, section })),
  ].toSorted((left, right) => left.at.localeCompare(right.at));

  const body = (
    <article className="flex flex-col gap-4 [@media(max-height:700px)]:gap-3">
      <ZenMeta
        project={props.project}
        threadTitle={
          thread?.title ?? gt({ context: "a session whose title is not known" })`Unknown topic`
        }
        onOpenProject={props.onOpenProject}
        onOpenThread={props.onOpenThread}
        actions={
          snoozeAllowed ? (
            <ZenSnoozeMenu
              {...snooze.menu}
              trigger={<ZenSnoozeButton data-zen-snooze="" disabled={leaving !== null} />}
            />
          ) : null
        }
      />
      {showYouAsked && turn.userMessage ? (
        <ZenYouAsked text={turn.userMessage.text} at={turn.userMessage.at} />
      ) : null}
      {!asks && words.length > 0 ? (
        item.kind === "reply" && (item.openItems.length > 0 || showYouAsked) ? (
          <ZenAnswerMark>{words}</ZenAnswerMark>
        ) : (
          <div className="flex flex-col gap-3">{words}</div>
        )
      ) : null}
      {props.ended ? (
        <ZenEnded
          end={zenCardEnd(
            sections,
            item.requestId === null ? undefined : machine.card.outcomes.get(item.requestId),
          )}
          onNext={() => dispatchZen({ type: "next" })}
          onOpenThread={props.onOpenThread}
        />
      ) : null}
      {loading ? <ZenRequestSkeleton /> : null}
      {waitingCount > 1 ? (
        <nav className="flex flex-wrap gap-2">
          {sections.map((section, index) => (
            <Button
              key={section.requestId}
              size="sm"
              disabled={section.ended !== null}
              variant={section.requestId === target ? "default" : "outline"}
              onClick={() => choose(section)}
            >
              {index + 1}
            </Button>
          ))}
        </nav>
      ) : null}
      {parts.map(({ openItem, section }, index) =>
        openItem !== null ? (
          <div key={openItem.itemId} className="flex flex-col gap-3">
            <ZenYouAsked text={openItem.text} at={openItem.createdAt} />
            <ZenProgress note={openItem.lastNote} at={openItem.lastProgressAt} />
            {openItem.waitUntil !== null || openItem.waitingFor !== null ? (
              <ZenWaiting until={openItem.waitUntil} waitingFor={openItem.waitingFor} />
            ) : null}
            <ZenRequestInfo openItem={openItem} />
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
                machine={machine}
                threadRef={threadRef}
                approval={section.approval}
                disabled={!props.online || section.ended !== null}
                decided={section.ended !== null}
              />
            ) : (
              <ZenQuestionItem
                machine={machine}
                online={props.online}
                side={turn.pages.length > 0 && !phone}
                threadRef={threadRef}
                userInput={section.userInput}
                ended={section.ended !== null}
              />
            )}
            {/* An ended card's line above already says how its one request ended. */}
            {section.ended !== null && !(props.ended && sections.length === 1) ? (
              <ZenEnded end={section.ended} onOpenThread={props.onOpenThread} />
            ) : null}
            <ZenRefused
              refused={refused.filter((refusal) => refusal.requestId === section.requestId)}
              explained={section.ended !== null}
            />
          </section>
        ) : null,
      )}
      <ZenWaitingToSend machine={machine} itemKey={item.key} />
      <ZenLeaveState machine={machine} itemKey={item.key} now={now} />
      <ZenRefused
        refused={refused.filter(
          (refusal) =>
            refusal.requestId === null ||
            !sections.some((section) => section.requestId === refusal.requestId),
        )}
        explained={props.ended}
      />
      <ZenPinnedNotes machine={machine} pinKey={dockKey} />
      {actions.done ? (
        <ZenReadActions
          pending={leaving}
          remind={
            snoozeAllowed ? (
              <ZenSnoozeMenu
                {...snooze.menu}
                trigger={<ZenRemindButton disabled={leaving !== null} />}
              />
            ) : null
          }
          onDone={() => dispatchZen({ type: "done" })}
          onKeep={actions.keep ? () => dispatchZen({ type: "keep" }) : null}
        />
      ) : null}
    </article>
  );

  const dock = (
    <ZenItemDock
      key={dockKey}
      machine={machine}
      item={item}
      thread={thread}
      dockKey={dockKey}
      section={card.dockSection}
      sectionsWaiting={waitingCount > 0 || loading}
      online={props.online}
      disabled={props.ended}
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

/** A Done, Keep or Remind of this item still to settle, so a send that cannot go yet shows. */
function ZenLeaveState({
  machine,
  itemKey,
  now,
}: {
  machine: ZenMachine;
  itemKey: string;
  now: string;
}) {
  const gt = useGT();
  const pending = zenLeavePending(machine, itemKey, Date.parse(now));
  if (pending !== null) {
    const label = pending.sending
      ? { done: gt`Marking it done`, keep: gt`Keeping it`, snooze: gt`Snoozing it` }[pending.action]
      : {
          done: gt`Waiting to mark it done`,
          keep: gt`Waiting to keep it`,
          snooze: gt`Waiting to snooze it`,
        }[pending.action];
    return (
      <p
        className="m-0 flex items-center gap-2 rounded-xl border border-warning/40 bg-warning/8 px-4 py-2.5 text-sm text-foreground"
        role="status"
      >
        {pending.sending ? (
          <LoaderCircleIcon className="size-4 shrink-0 animate-spin text-warning" />
        ) : (
          <ClockIcon className="size-4 shrink-0 text-warning" />
        )}
        {label}
      </p>
    );
  }
  return null;
}

/**
 * What the machine refused on this item, from any window, until the user moves past it. Beside a
 * section that says how its request ended, that says why.
 */
function ZenRefused({
  refused,
  explained = false,
}: {
  refused: ReadonlyArray<ZenRefusal>;
  explained?: boolean;
}) {
  const gt = useGT();
  if (refused.length === 0) return null;
  const titles = {
    answer: gt`Answer not counted`,
    decision: gt`Decision not counted`,
    message: gt`Message not sent`,
    done: gt`Not marked done`,
    keep: gt`Not kept`,
    snooze: gt`Not snoozed`,
  };
  return (
    <ul className="m-0 flex list-none flex-col gap-2 p-0">
      {refused.map((refusal) => (
        <li
          key={refusal.id}
          className="flex items-start gap-2 rounded-xl border border-destructive/40 bg-destructive/8 px-4 py-2.5 text-sm text-foreground"
          role="alert"
        >
          <CircleAlertIcon className="mt-0.5 size-4 shrink-0 text-destructive" />
          <span className="flex min-w-0 flex-col gap-1">
            <span>
              {titles[refusal.action]}
              {refusal.expired ? (
                <span className="text-muted-foreground"> {gt`It waited more than a day.`}</span>
              ) : refusal.message === null || explained ? null : (
                <span className="line-clamp-2 text-muted-foreground"> {refusal.message}</span>
              )}
            </span>
            {refusal.text === null ? null : (
              <span className="line-clamp-3 border-s-2 border-destructive/40 ps-2 whitespace-pre-wrap text-muted-foreground">
                {refusal.text}
              </span>
            )}
          </span>
        </li>
      ))}
    </ul>
  );
}

/**
 * Text given offline for this item, waiting on this device. What this window queued can be taken
 * back until a window first tries to send it; from then on it may land, so it stays.
 */
function ZenWaitingToSend({ machine, itemKey }: { machine: ZenMachine; itemKey: string }) {
  const gt = useGT();
  const now = useZenNow();
  const waiting = Object.values(machine.outbox.entries).filter(
    (entry): entry is Extract<ZenOutboxEntry, { kind: "answer" | "message" }> =>
      entry.itemKey === itemKey &&
      (entry.kind === "answer" || entry.kind === "message") &&
      entry.text !== undefined &&
      entry.settled === undefined,
  );
  if (waiting.length === 0) return null;
  return (
    <ul className="m-0 flex list-none flex-col gap-2 p-0" aria-label={gt`Waiting to send`}>
      {waiting.map((entry) => {
        const sending = zenEntrySending(machine, entry, Date.parse(now));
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
            {zenCanTakeBack(machine, entry) ? (
              <Button
                size="icon-sm"
                variant="ghost-muted"
                aria-label={gt`Take back`}
                title={gt`Take this back before it is sent`}
                onClick={() => dispatchZen({ type: "take-back", id: entry.id })}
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

/** The notes pinned for the request the dock answers, typed here; they go out with its answer. */
function ZenPinnedNotes({ machine, pinKey }: { machine: ZenMachine; pinKey: string }) {
  const gt = useGT();
  const pins = machine.pins[pinKey]?.pins ?? NO_PINS;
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
                onChange={(event) =>
                  dispatchZen({
                    type: "pin-note",
                    key: pinKey,
                    id: pin.id,
                    note: event.currentTarget.value,
                  })
                }
              />
            </div>
            <Button
              size="icon-sm"
              variant="ghost-muted"
              aria-label={gt`Remove pin ${{ number: index + 1 }}`}
              onClick={() => dispatchZen({ type: "pin-remove", key: pinKey, id: pin.id })}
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
function useZenSnooze(threadRef: ScopedThreadRef, now: string) {
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const wakeEarly = useEnvironmentSettings(
    threadRef.environmentId,
    (settings) => settings.snoozeWakeOnRequest,
  );
  const updateSettings = useUpdateEnvironmentSettings(threadRef.environmentId);
  const resolve = useMessages();
  return {
    menu: {
      presets: resolveSnoozePresets(
        new Date(now),
        timestampFormat,
        threadRef.environmentId,
        resolve,
      ),
      wakeEarly,
      onSnooze: (preset: { snoozedUntil: string }) =>
        dispatchZen({ type: "snooze", until: preset.snoozedUntil }),
      onCustom: async () => {
        const choice = await requestCustomSnooze();
        if (choice) dispatchZen({ type: "snooze", until: choice.snoozedUntil });
      },
      onWakeEarlyChange: (next: boolean) => updateSettings({ snoozeWakeOnRequest: next }),
    },
  };
}

function ZenQuestionItem({
  machine,
  online,
  side,
  threadRef,
  userInput,
  ended,
}: {
  machine: ZenMachine;
  online: boolean;
  side: boolean;
  threadRef: ScopedThreadRef;
  userInput: ThreadPendingUserInput;
  /** The request left the list without an answer from here. */
  ended: boolean;
}) {
  const requestId = userInput.requestId;
  const drafts = seedUserInputDraftAnswers(
    userInput.questions,
    machine.drafts[requestId] ?? NO_DRAFTS,
  );
  const part =
    useZenStore((state) => state.parts[requestId]) ??
    Math.max(
      0,
      userInput.questions.findIndex(
        (question) => resolvePendingUserInputAnswer(question, drafts[question.id]) === null,
      ),
    );
  const state = zenRequestState(machine, threadRef, requestId);
  const canRespond = userInput.responseCapability !== "not_resumable";
  const several = userInput.questions.length > 1;

  return (
    <ZenQuestions
      side={side}
      queued={state.queued}
      questions={userInput.questions}
      drafts={drafts}
      answers={ended ? {} : undefined}
      sending={state.sending || state.fixed}
      disabled={ended || !canRespond || (!online && !machine.offline)}
      part={several ? Math.min(part, userInput.questions.length - 1) : null}
      threadRef={threadRef}
      onPart={(next) => setZenPart(requestId, next)}
      onToggle={(questionId, value) => {
        setZenPart(requestId, part);
        dispatchZen({ type: "toggle", requestId, questionId, value, draftOnly: true });
      }}
      onCustomAnswer={(questionId, text) =>
        dispatchZen({ type: "custom", requestId, questionId, text })
      }
      onSend={() => dispatchZen({ type: "send-answer", requestId })}
    />
  );
}

function ZenApprovalItem({
  machine,
  threadRef,
  approval,
  disabled,
  decided,
}: {
  machine: ZenMachine;
  threadRef: ScopedThreadRef;
  approval: ThreadPendingApproval;
  disabled: boolean;
  decided: boolean;
}) {
  const [chosen, setChosen] = useState<ProviderApprovalDecision | null>(null);
  const sending = zenRequestState(machine, threadRef, approval.requestId).sending;
  return (
    <ZenApproval
      approval={approval}
      responding={sending ? chosen : null}
      decided={decided}
      disabled={disabled}
      onDecide={(decision) => {
        setChosen(decision);
        dispatchZen({ type: "decide", requestId: approval.requestId, decision });
      }}
    />
  );
}

/**
 * The dock answers the section it is bound to: a free answer to a lone question, feedback on an
 * approval, or else a reply to the thread. Its text and pins belong to that request.
 */
function ZenItemDock({
  machine,
  item,
  thread,
  dockKey,
  section,
  sectionsWaiting,
  online,
  disabled,
}: {
  machine: ZenMachine;
  item: ZenQueueItem;
  thread: EnvironmentThreadShell | null;
  /** The request the dock answers, or the item for a reply: what its text and pins are kept by. */
  dockKey: string;
  section: ZenSection | null;
  /** Some section waits, so a reply goes to the thread while every request stays open. */
  sectionsWaiting: boolean;
  /** Offline, an answer or a reply waits on this device when Zen keeps them; an approval cannot be decided. */
  online: boolean;
  disabled: boolean;
}) {
  const gt = useGT();
  const threadRef = item.thread;
  const text = machine.dock[dockKey] ?? "";
  const hasNotes = (machine.pins[dockKey]?.pins.length ?? 0) > 0;
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const approval = section?.kind === "approval" ? section.approval : null;
  const userInput = section?.kind === "question" ? section.userInput : null;
  // The answer given offline is on its way: what is typed now stays here until it settles.
  const queuedFixed =
    userInput !== null && zenRequestState(machine, threadRef, userInput.requestId).fixed;
  const setText = (next: string) => dispatchZen({ type: "dock-text", text: next });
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
  const blocked = disabled || (!online && (mode === "feedback" || !machine.offline));

  if (mode === null) return null;

  return (
    <ZenDock
      textareaRef={textareaRef}
      value={text}
      onChange={setText}
      onSubmit={() => dispatchZen({ type: "dock-send" })}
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
      pending={zenDockPending(machine, dockKey) || queuedFixed}
      waiting={!online && machine.offline}
      voice={<TextFieldSpeechControls speech={speech} disabled={disabled || !online} />}
    />
  );
}
