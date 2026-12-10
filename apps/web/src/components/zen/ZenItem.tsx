import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import type { PendingUserInputDraftAnswer } from "@t3tools/client-runtime/state/pending-user-input";
import {
  seedUserInputDraftAnswers,
  type ThreadPendingApproval,
  type ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import type { ZenItem as ZenQueueItem } from "@t3tools/client-runtime/state/zen-queue";
import type {
  ProviderApprovalDecision,
  ScopedThreadRef,
  ThreadDigest,
  ThreadDigestStatus,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import {
  CircleAlertIcon,
  ClockIcon,
  LoaderCircleIcon,
  MessageCircleQuestionIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import {
  useClientSettings,
  useEnvironmentSettings,
  useUpdateEnvironmentSettings,
} from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { TextFieldSpeechControls, useTextFieldSpeech } from "~/speech/useTextFieldSpeech";
import { useAssistantMessageText, useThreadVisibleTurnItems } from "~/state/entities";
import { environmentThreadDetails } from "~/state/threads";
import { requestCustomSnooze } from "../CustomSnoozeDialog";
import { resolveSnoozePresets } from "../Sidebar.snooze";
import { ZenRequestInfo } from "../infoItems/ZenRequestInfo";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import { ZenApproval } from "./ZenApproval";
import {
  ZenAskedBlock,
  ZenCardHeader,
  ZenDoneButton,
  ZenMoreMenu,
  ZenRunFailureLine,
  ZenUnknownLine,
} from "./ZenCardParts";
import { ZenDigestContent, ZenDigestDecisionItem } from "./ZenDigestContent";
import { ZenDock } from "./ZenDock";
import { ZenEnded, ZenProgress, ZenWaiting, ZenWords, ZenYouAsked } from "./ZenItemParts";
import { ZenMockPane } from "./ZenMockPane";
import { ZenQuestions, zenAnswerLabel, zenChoiceLabels } from "./ZenQuestions";
import { ZenStage } from "./ZenStage";
import { ZenAskChip, ZenSessionPeek, ZenTargetChip, ZenTargetPicker } from "./ZenTargetPicker";
import { zenSessionSummary } from "./zenSessionPeek";
import {
  readLatestTurn,
  zenCardEnd,
  zenPinPlace,
  ZEN_MAX_PIN_NOTE,
  type ZenPin,
  type ZenSection,
} from "./zen.logic";
import { zenDigestQuestions, zenDigestView } from "./zenDigest.logic";
import { zenCardWords } from "./zenPlainText";
import { zenFollowUpMarker } from "./zenFollowUp";
import { useInfoItems } from "../infoItems/useInfoItems";
import { zenRunFailureCard } from "./zenRunFailure";
import { zenDoneOffered } from "./zenDigestDecision";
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
import { zenNextQuestion } from "./zenKeys";
import type { ZenOutboxEntry } from "./zenOutbox";
import { createZenTargetDraft, zenSubmitToTarget } from "./zenTargetSend";
import {
  zenNewThreadTargets,
  zenTargetMatches,
  zenTargetOfSession,
  type ZenTarget,
} from "./zenTargets";
import { useOpenRequests, useZenNow } from "./useZenQueue";
import { useZenSendMessage, type ZenSendTiming } from "./useZenSendMessage";
import {
  dispatchZen,
  enterZenFollowUp,
  giveZenSent,
  leaveZenFollowUp,
  markZenAsked,
  setZenActiveQuestion,
  setZenFocusPin,
  useZenStore,
} from "./zenStore";

const NO_DRAFTS: Record<string, PendingUserInputDraftAnswer> = {};
const NO_PINS: ReadonlyArray<ZenPin> = [];

/** One message of the agent's, its text read from the thread. */
function ZenAgentMessage({ threadRef, itemId }: { threadRef: ScopedThreadRef; itemId: string }) {
  const text = useAssistantMessageText(threadRef, itemId);
  if (text === null || text.trim().length === 0) return null;
  return <ZenWords text={text} threadRef={threadRef} />;
}

/** A card with no digest to show: the message plainly, or its first line marked as no summary. */
function ZenFirstWords({
  threadRef,
  itemId,
  status,
  onOpenFull,
}: {
  threadRef: ScopedThreadRef;
  itemId: string;
  status: ThreadDigestStatus | null;
  onOpenFull: () => void;
}) {
  const text = useAssistantMessageText(threadRef, itemId);
  if (text === null || text.trim().length === 0) return null;
  const words = zenCardWords(status, text);
  if (words.mode === "plain") return <ZenWords text={words.text} threadRef={threadRef} />;
  if (words.line.length === 0) return null;
  return (
    <ZenUnknownLine line={words.line} pending={words.mode === "pending"} onOpenFull={onOpenFull} />
  );
}

export interface ZenItemProps {
  item: ZenQueueItem;
  thread: EnvironmentThreadShell | null;
  project: EnvironmentProject | null;
  /** Every thread and project the queue knows, for the sessions an @ offers. */
  threads: ReadonlyMap<string, EnvironmentThreadShell>;
  projects: ReadonlyMap<string, EnvironmentProject>;
  /** What each session does, for the picker and a picked session's live view. */
  digests: ReadonlyMap<string, ThreadDigest>;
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
  onLeave: () => void;
  /** Phone only: Back and the count, which sit in the bottom row. */
  corner: ReactNode;
  onSwipe: (direction: 1 | -1) => void;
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
  const [showFull, setShowFull] = useState(false);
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
  const snooze = useZenSnooze(threadRef, now);
  const leaving = zenLeavePending(machine, item.key, Date.parse(now));
  const refused = zenRefusals(machine, item.key);

  const userText = (messageId: string) => {
    for (const projected of turnItems) {
      const entry = projected.item;
      if (entry.type === "user_message" && entry.messageId === messageId) return entry.text;
    }
    return null;
  };
  const digestView = zenDigestView(item.digest, userText);
  const firstMessageId = turn.messageItemIds[0];
  const words = turn.messageItemIds.map((itemId) => (
    <ZenAgentMessage key={itemId} threadRef={threadRef} itemId={itemId} />
  ));
  // The user's own requests and the thread's requests, oldest first, all shown together.
  const parts = [
    ...item.openItems.map((openItem) => ({ at: openItem.createdAt, openItem, section: null })),
    ...sections.map((section) => ({ at: section.createdAt, openItem: null, section })),
  ].toSorted((left, right) => left.at.localeCompare(right.at));
  const moreMenu = (
    <ZenMoreMenu
      onFullMessage={() => setShowFull((open) => !open)}
      onOpenThread={props.onOpenThread}
      onKeep={actions.keep && leaving === null ? () => dispatchZen({ type: "keep" }) : null}
      snooze={
        actions.remind && leaving === null
          ? {
              presets: snooze.menu.presets,
              onSnooze: snooze.menu.onSnooze,
              onCustom: snooze.menu.onCustom,
            }
          : null
      }
      onLeave={props.onLeave}
    />
  );

  // The open question's options sit in the dock; every question section shows its ask in the card.
  const dockQuestion =
    card.active?.kind === "question" && card.active.ended === null ? card.active : null;
  const askedHere = useZenStore((state) => state.asked[item.key]);
  const runFailure = zenRunFailureCard(item.digest);
  const digestQuestions = sections.length === 0 ? zenDigestQuestions(item.digest) : [];
  const questionLive =
    digestQuestions.length > 0 ||
    sections.some((section) => section.kind === "question" && section.ended === null);

  const body = (
    <article className="flex flex-col gap-4">
      <ZenCardHeader
        project={props.project}
        since={item.since}
        onOpenProject={props.onOpenProject}
        onOpenThread={props.onOpenThread}
        contextMissing={item.digest?.contextMissing}
        more={phone ? null : moreMenu}
      />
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
      {runFailure !== null ? (
        <ZenRunFailureLine
          failure={runFailure}
          provider={thread?.providerInstanceId ?? gt`The run`}
          onOpenThread={props.onOpenThread}
        />
      ) : digestView !== null ? (
        <ZenDigestContent
          view={digestView}
          questions={digestQuestions}
          item={item}
          online={props.online}
          phone={phone}
          threadRef={threadRef}
          onOpenFull={() => setShowFull(true)}
        />
      ) : firstMessageId !== undefined && !questionLive ? (
        <ZenFirstWords
          threadRef={threadRef}
          itemId={firstMessageId}
          status={item.digest?.status ?? null}
          onOpenFull={() => setShowFull(true)}
        />
      ) : null}
      {askedHere !== undefined && item.digest?.followUpOf === undefined ? (
        <ZenAskedBlock
          project={props.project?.title ?? null}
          text={askedHere.text}
          at={askedHere.at}
        />
      ) : null}
      {showFull && runFailure?.rawMessage ? (
        <pre className="m-0 text-xs wrap-anywhere whitespace-pre-wrap text-muted-foreground">
          {runFailure.rawMessage}
        </pre>
      ) : null}
      {showFull && words.length > 0 ? <div className="flex flex-col gap-3">{words}</div> : null}
      {loading ? <ZenRequestSkeleton /> : null}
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
                part="ask"
                item={item}
                machine={machine}
                online={props.online}
                phone={phone}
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
    </article>
  );

  const dock = (
    <ZenItemDock
      key={dockKey}
      machine={machine}
      item={item}
      thread={thread}
      threads={props.threads}
      projects={props.projects}
      digests={props.digests}
      phone={phone}
      dockKey={dockKey}
      section={card.dockSection}
      sectionsWaiting={waitingCount > 0 || loading}
      online={props.online}
      disabled={props.ended}
      questions={
        digestQuestions.length > 0 ? (
          <ZenDigestDecisionItem
            part="options"
            item={item}
            questions={digestQuestions}
            online={props.online}
            phone={phone}
            threadRef={threadRef}
          />
        ) : dockQuestion === null ? null : (
          <ZenQuestionItem
            part="options"
            item={item}
            machine={machine}
            online={props.online}
            phone={phone}
            threadRef={threadRef}
            userInput={dockQuestion.userInput}
            ended={false}
          />
        )
      }
      done={
        zenDoneOffered(actions.done, digestQuestions.length) ? (
          <ZenDoneButton
            phone={phone}
            pending={leaving}
            onDone={() => dispatchZen({ type: "done" })}
          />
        ) : null
      }
    />
  );

  if (turn.pages.length > 0 && !phone) {
    return (
      <div className="relative flex min-h-0 min-w-0 flex-1">
        <div className="relative flex w-100 shrink-0 flex-col border-e border-border/60 [@media(max-height:700px)]:w-75">
          <div className="min-h-0 flex-1 overflow-y-auto px-7 pt-7 pb-6 [@media(max-height:700px)]:px-4.5 [@media(max-height:700px)]:pt-3.5 [@media(max-height:700px)]:pb-4">
            {body}
          </div>
          <div className="shrink-0 border-t border-border/40 bg-background p-4">{dock}</div>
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
    <ZenStage
      phone={phone}
      onSwipe={props.onSwipe}
      footer={
        <>
          {props.corner}
          <span className="flex-1" />
          {moreMenu}
        </>
      }
      card={
        <>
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
        </>
      }
      dock={dock}
    />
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
  part,
  item,
  machine,
  online,
  phone,
  threadRef,
  userInput,
  ended,
}: {
  part: "ask" | "options";
  item: ZenQueueItem;
  machine: ZenMachine;
  online: boolean;
  phone: boolean;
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
  const stored = useZenStore((state) => state.activeQuestion[requestId]);
  const state = zenRequestState(machine, threadRef, requestId);
  const canRespond = userInput.responseCapability !== "not_resumable";
  const questions = userInput.questions;
  const firstOpen = questions.findIndex(
    (question) => zenAnswerLabel(question, drafts[question.id]) === null,
  );
  const active = Math.min(
    questions.length - 1,
    stored ?? (firstOpen === -1 ? questions.length - 1 : firstOpen),
  );
  const lines = (answered: ReadonlyArray<PendingUserInputDraftAnswer | undefined>) =>
    questions.flatMap((question, index) => {
      const answer = zenAnswerLabel(question, answered[index]);
      return answer === null
        ? []
        : [{ question: question.question, answer, choices: zenChoiceLabels(question) }];
    });

  return (
    <ZenQuestions
      part={part}
      phone={phone}
      digitsDim={(machine.dock[zenCardView(machine).dockKey] ?? "").length > 0}
      queued={state.queued}
      questions={questions}
      drafts={drafts}
      answers={ended ? {} : undefined}
      sending={state.sending || state.fixed}
      disabled={ended || !canRespond || (!online && !machine.offline)}
      active={Math.max(0, active)}
      threadRef={threadRef}
      onToggle={(questionId, value) => {
        const question = questions.find((entry) => entry.id === questionId);
        const index = question === undefined ? -1 : questions.indexOf(question);
        if (question !== undefined && !question.multiSelect && questions.length === 1) {
          // A lone question goes out with this pick; Back shows it as sent.
          giveZenSent({
            item,
            kind: "answer",
            lines: [
              {
                question: question.question,
                answer: zenAnswerLabel(question, { selectedOptionValues: [value] }) ?? value,
                choices: zenChoiceLabels(question),
              },
            ],
            at: null,
          });
        }
        dispatchZen({ type: "toggle", requestId, questionId, value });
        if (question !== undefined && !question.multiSelect && questions.length > 1) {
          // The outline moves to the next question still open.
          const picked = questions.map((entry, at) => ({
            answered: at === index || zenAnswerLabel(entry, drafts[entry.id]) !== null,
          }));
          setZenActiveQuestion(requestId, zenNextQuestion(picked, index));
        }
      }}
      onCustomAnswer={(questionId, text) =>
        dispatchZen({ type: "custom", requestId, questionId, text })
      }
      onSend={() => {
        giveZenSent({
          item,
          kind: "answer",
          lines: lines(questions.map((question) => drafts[question.id])),
          at: null,
        });
        dispatchZen({ type: "send-answer", requestId });
      }}
    />
  );
}

/** A picked session's live view, with his open requests there read from the queue. */
function ZenSessionPeekOf({
  target,
  digest,
  runStatus,
}: {
  target: ScopedThreadRef;
  digest: ThreadDigest | undefined;
  runStatus: string | null;
}) {
  const open = useOpenRequests();
  const summary = zenSessionSummary(digest, runStatus);
  const requests = open.items
    .filter(
      (request) =>
        request.environmentId === target.environmentId &&
        (request.blockedOnThreadId ?? request.askerThreadId) === target.threadId,
    )
    .map((request) => request.text);
  return <ZenSessionPeek headline={summary.headline} state={summary.state} requests={requests} />;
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
 * approval, or else a reply to the thread. Its text and pins belong to that request. The options
 * of the open question sit on it in the same box, and an @ at the start of the text turns it into
 * a message to another session.
 */
function ZenItemDock({
  machine,
  item,
  thread,
  threads,
  projects,
  digests,
  phone,
  dockKey,
  section,
  sectionsWaiting,
  online,
  disabled,
  questions,
  done,
}: {
  phone: boolean;
  machine: ZenMachine;
  item: ZenQueueItem;
  thread: EnvironmentThreadShell | null;
  threads: ReadonlyMap<string, EnvironmentThreadShell>;
  projects: ReadonlyMap<string, EnvironmentProject>;
  digests: ReadonlyMap<string, ThreadDigest>;
  /** The request the dock answers, or the item for a reply: what its text and pins are kept by. */
  dockKey: string;
  section: ZenSection | null;
  /** Some section waits, so a reply goes to the thread while every request stays open. */
  sectionsWaiting: boolean;
  /** Offline, an answer or a reply waits on this device when Zen keeps them; an approval cannot be decided. */
  online: boolean;
  disabled: boolean;
  questions: ReactNode;
  done: ReactNode;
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
  const sendMessage = useZenSendMessage();
  const asked = useZenStore((state) => state.atTarget);
  const askedShell =
    asked === null ? undefined : threads.get(`${asked.environmentId}:${asked.threadId}`);
  // A session the board picked is the card's target until he clears or changes it.
  const [target, setTarget] = useState<ZenTarget | null>(() =>
    askedShell === undefined
      ? null
      : zenTargetOfSession(
          askedShell,
          projects.get(`${askedShell.environmentId}:${askedShell.projectId}`)?.title ?? null,
        ),
  );
  const [timing, setTiming] = useState<ZenSendTiming>("after");
  const [highlighted, setHighlighted] = useState(0);
  const [reopened, setReopened] = useState(false);
  const targetDraft = useRef(createZenTargetDraft());
  const followUp = useZenStore((state) => state.followUp);
  const following = followUp !== null && followUp.itemKey === item.key;
  const infoItems = useInfoItems().items;
  const [followUpFailed, setFollowUpFailed] = useState(false);
  const projectTitle =
    projects.get(`${threadRef.environmentId}:${thread?.projectId}`)?.title ?? null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- entering a follow-up moves the page's focus into the reply, which only the DOM can do
  useEffect(() => {
    if (!following) return;
    textareaRef.current?.focus();
    if (followUp.quote !== null && followUp.quote.length > 0)
      setText(`\u201c${followUp.quote}\u201d `);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- only entering the follow-up focuses the reply; typing in it is not an entry
  }, [following]);
  const [sentToTarget, setSentToTarget] = useState<"idle" | "sending" | "sent" | "failed">("idle");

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

  const picking = text.startsWith("@") || reopened;
  const matches = picking
    ? zenTargetMatches(
        [
          ...[...threads.values()].map((shell) =>
            zenTargetOfSession(
              shell,
              projects.get(`${shell.environmentId}:${shell.projectId}`)?.title ?? null,
              zenSessionSummary(
                digests.get(`${shell.environmentId}:${shell.id}`),
                shell.latestRun?.status ?? null,
              ).headline,
            ),
          ),
          ...zenNewThreadTargets(
            [...projects.values()],
            thread?.modelSelection ?? null,
            (title) => gt`New thread in ${{ project: title }}`,
          ),
        ],
        text.startsWith("@") ? text.slice(1) : "",
        thread?.projectId ?? null,
      )
    : [];
  const pick = (next: ZenTarget) => {
    targetDraft.current = createZenTargetDraft();
    setTarget(next);
    setReopened(false);
    setSentToTarget("idle");
    setHighlighted(0);
    setText("");
  };
  const closePicker = () => {
    setReopened(false);
    setHighlighted(0);
    setText("");
  };

  if (mode === null) return null;

  const submitToTarget = async () => {
    const value = text.trim();
    if (target === null || value.length === 0) return;
    // A new thread starts from this card's own modes; a session keeps its own.
    const shell =
      target.ref === null
        ? thread
        : threads.get(`${target.ref.environmentId}:${target.ref.threadId}`);
    if (shell === undefined || shell === null) return;
    setSentToTarget("sending");
    const result = await zenSubmitToTarget(
      targetDraft.current,
      {
        target,
        text: value,
        runtimeMode: shell.runtimeMode,
        interactionMode: shell.interactionMode,
        timing,
      },
      (call) =>
        sendMessage({
          thread: call.target.ref,
          newIn: call.target.newIn,
          text: call.text,
          runtimeMode: call.runtimeMode,
          interactionMode: call.interactionMode,
          timing: call.timing,
          ids: call.ids,
        }),
    );
    // A second Enter while one send is on its way is ignored, not sent again.
    if (result === "busy") return;
    if (result.took) {
      setText("");
      // The next message goes to the thread just started, not to yet another new one.
      if (result.target !== null) setTarget(result.target);
    }
    setSentToTarget(result.took ? "sent" : "failed");
  };
  const submitFollowUp = async () => {
    const value = text.trim();
    const runId = item.digest?.runId ?? thread?.latestRun?.runId;
    if (value.length === 0 || thread === null || runId === undefined) return;
    const decide = infoItems.find(
      (entry) =>
        entry.kind === "decide" &&
        entry.state !== "done" &&
        entry.threadId === threadRef.threadId &&
        entry.environmentId === threadRef.environmentId,
    );
    const digestQuestions = zenDigestQuestions(item.digest);
    const active = useZenStore.getState().digestPicks[item.key]?.active ?? 0;
    setFollowUpFailed(false);
    const took = await sendMessage({
      thread: threadRef,
      newIn: null,
      text: value,
      runtimeMode: thread.runtimeMode,
      interactionMode: thread.interactionMode,
      timing: "after",
      zenFollowUp: zenFollowUpMarker({
        runId,
        decideItemId: decide?.about ?? null,
        title: item.digest?.title ?? thread.title,
        ask: digestQuestions[active]?.ask ?? null,
      }),
    });
    if (!took) {
      setFollowUpFailed(true);
      return;
    }
    // The card stays as it is; only the question he asked shows on it, waiting.
    markZenAsked(item.key, value, new Date().toISOString());
    setText("");
    leaveZenFollowUp();
  };
  const submit = () => {
    if (following && target === null && !picking) {
      void submitFollowUp();
      return;
    }
    if (picking) {
      const chosen = matches[highlighted];
      if (chosen !== undefined) pick(chosen);
      return;
    }
    if (target !== null) {
      void submitToTarget();
      return;
    }
    const typed = text.trim();
    if (mode === "answer" && freeQuestion !== null) {
      giveZenSent({
        item,
        kind: "answer",
        lines: [{ question: freeQuestion.question, answer: typed }],
        at: null,
      });
    } else if (typed.length > 0) {
      giveZenSent({ item, kind: "reply", lines: [{ question: null, answer: typed }], at: null });
    }
    dispatchZen({ type: "dock-send" });
  };

  return (
    <ZenDock
      phone={phone}
      textareaRef={textareaRef}
      value={text}
      onChange={(next) => {
        setHighlighted(0);
        setText(next);
        // Emptying the field leaves the follow-up.
        if (following && next === "" && text !== "") leaveZenFollowUp();
      }}
      onSubmit={submit}
      onKeyDown={(event) => {
        if (picking) {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            const last = Math.max(0, matches.length - 1);
            setHighlighted((index) =>
              Math.min(last, Math.max(0, index + (event.key === "ArrowDown" ? 1 : -1))),
            );
            return true;
          }
          if (event.key === "Escape") {
            event.preventDefault();
            closePicker();
            return true;
          }
        } else if (following && target === null && event.key === "Escape") {
          event.preventDefault();
          setText("");
          leaveZenFollowUp();
          event.currentTarget.blur();
          return true;
        } else if (target !== null && event.key === "Escape") {
          event.preventDefault();
          setTarget(null);
          return true;
        }
        return false;
      }}
      above={
        following && target === null && !picking ? (
          <div className="flex flex-col gap-1.5">
            <ZenAskChip project={projectTitle} onLeave={leaveZenFollowUp} />
            {followUpFailed ? (
              <p role="alert" className="m-0 text-sm text-destructive">
                {gt`Message not sent`}
              </p>
            ) : null}
            {questions}
          </div>
        ) : picking ? (
          <ZenTargetPicker matches={matches} highlighted={highlighted} onPick={pick} />
        ) : target !== null ? (
          <div className="flex flex-col gap-1.5">
            {target.ref === null ? null : (
              <ZenSessionPeekOf
                target={target.ref}
                digest={digests.get(`${target.ref.environmentId}:${target.ref.threadId}`)}
                runStatus={target.state}
              />
            )}
            <ZenTargetChip
              target={target}
              timing={timing}
              sent={sentToTarget === "sent"}
              onTiming={setTiming}
              onReopen={() => setReopened(true)}
              onClear={() => setTarget(null)}
            />
            {sentToTarget === "failed" ? (
              <p role="alert" className="m-0 text-sm text-destructive">
                {gt`Message not sent`}
              </p>
            ) : null}
          </div>
        ) : (
          questions
        )
      }
      actions={target === null && !picking ? done : null}
      placeholder={
        following && target === null
          ? gt`Ask ${{ project: projectTitle ?? gt`the session` }}`
          : target !== null
            ? gt`Message to ${{ session: target.title }}`
            : mode === "feedback"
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
      pending={zenDockPending(machine, dockKey) || queuedFixed || sentToTarget === "sending"}
      waiting={!online && machine.offline}
      voice={
        <>
          <Button
            size="icon"
            variant="ghost-muted"
            aria-label={gt`Ask a follow-up`}
            title={gt`Ask a follow-up (?)`}
            disabled={disabled || !online}
            onClick={() => enterZenFollowUp(item.key, null)}
          >
            <MessageCircleQuestionIcon />
          </Button>
          <TextFieldSpeechControls speech={speech} disabled={disabled || !online} />
        </>
      }
    />
  );
}
