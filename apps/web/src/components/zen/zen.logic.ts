import type {
  PendingThreadRequests,
  ThreadPendingApproval,
  ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import type { ZenItem } from "@t3tools/client-runtime/state/zen-queue";
import type { OrchestrationV2ProjectedTurnItem, ScopedThreadRef } from "@t3tools/contracts";
import type { HtmlRenderReference } from "@t3tools/shared/htmlRender";
import { htmlRenderFromToolItem } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";

import type { ZenPin } from "./zenStore";

/**
 * Agents mark the option they would pick with "(Recommended)" at the end of its label, with the
 * certainty when they give one: "Wait for the reset (Recommended, 80 %)". Only that mark counts as
 * a recommendation; an option without it is shown as offered.
 */
const RECOMMENDED_MARK = /\s*\((?:recommended|empfohlen)(?:\s*[,:;]\s*(\d{1,3})\s*%)?\)\s*$/i;

export interface ZenOptionLabel {
  readonly label: string;
  readonly recommended: boolean;
  /** Percent, or null when the agent gave no certainty. */
  readonly certainty: number | null;
}

export function readOptionLabel(label: string): ZenOptionLabel {
  const match = RECOMMENDED_MARK.exec(label);
  if (match === null) return { label, recommended: false, certainty: null };
  const percent = match[1] === undefined ? null : Number.parseInt(match[1], 10);
  return {
    label: label.slice(0, match.index).trimEnd() || label,
    recommended: true,
    certainty: percent !== null && percent >= 0 && percent <= 100 ? percent : null,
  };
}

export interface ZenTurnContent {
  /** The agent's words in the turn that asked or answered, in order. */
  readonly messageItemIds: ReadonlyArray<string>;
  /** Pages the agent showed in that turn, newest last. */
  readonly pages: ReadonlyArray<HtmlRenderReference>;
  /** The user's own message that started that turn, when it is in the loaded window. */
  readonly userMessage: { readonly text: string; readonly at: string } | null;
}

const NO_TURN_CONTENT: ZenTurnContent = { messageItemIds: [], pages: [], userMessage: null };

/**
 * What the latest turn holds for Zen: the turn is every item after the last user message, so
 * a question asked mid-turn keeps the words the agent wrote before it.
 */
export function readLatestTurn(
  items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
): ZenTurnContent {
  if (items.length === 0) return NO_TURN_CONTENT;
  let start = items.length;
  let userMessage: ZenTurnContent["userMessage"] = null;
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index]!.item;
    if (item.type === "user_message") {
      // Another thread's message, a scheduled run or the server's own turn check is not the user's.
      const fromUser =
        item.createdBy === "user" &&
        item.senderThreadId === undefined &&
        item.scheduledTaskId === undefined &&
        item.text.trim().length > 0;
      if (fromUser) userMessage = { text: item.text, at: DateTime.formatIso(item.updatedAt) };
      break;
    }
    start = index;
  }
  const messageItemIds: string[] = [];
  const pages: HtmlRenderReference[] = [];
  for (const projected of items.slice(start)) {
    const item = projected.item;
    if (item.type === "assistant_message") messageItemIds.push(item.id);
    if (item.type === "dynamic_tool" && item.status === "completed") {
      const page = htmlRenderFromToolItem(item);
      if (page !== undefined) pages.push(page);
    }
  }
  return messageItemIds.length === 0 && pages.length === 0 && userMessage === null
    ? NO_TURN_CONTENT
    : { messageItemIds, pages, userMessage };
}

export const zenThreadKey = (ref: ScopedThreadRef) => `${ref.environmentId}:${ref.threadId}`;

/** Where the queue line puts each item: answerable ones bright, read-only ones faint. */
export type ZenSegmentTone = "ask" | "read" | "behind";

/** Long agent messages fold to their start; the rest opens in place. */
export const ZEN_FOLD_CHARACTERS = 1_200;

export interface ZenShown {
  readonly item: ZenItem;
  readonly index: number;
}

/** A request answered here, by its id, so the thread's other requests stay. */
export const zenRequestMark = (environmentId: string, requestId: string) =>
  `request:${environmentId}:${requestId}`;

/**
 * What a mark names for an item: the request its thread shows; a request the server does not name
 * (from an older server) by when it started; anything else by the item itself.
 */
export const zenMarkOf = (item: ZenItem) =>
  item.requestId !== null
    ? zenRequestMark(item.thread.environmentId, item.requestId)
    : item.kind === "question" || item.kind === "approval"
      ? `${item.key}:${item.since}`
      : item.key;

/**
 * What this client did to answer a request, kept by the request's mark. A request that goes while
 * any of it holds went with an answer from here; only one on its way hides its section.
 */
export interface ZenAnswer {
  /** On its way, or landed: its section is hidden. */
  readonly sending: boolean;
  /** Waiting on this device to be sent. */
  readonly waiting: boolean;
  /** One may have landed, though its outcome is unknown. */
  readonly landed: boolean;
}

/** What happened to an answer: sent, it landed, its outcome is unknown, it failed, queued, unqueued. */
export type ZenAnswerEvent = "send" | "sent" | "unsure" | "failed" | "queue" | "unqueue";

/** The answer after an event, or undefined once nothing of it holds. */
export function zenAnswerStep(
  answer: ZenAnswer | undefined,
  event: ZenAnswerEvent,
): ZenAnswer | undefined {
  const current = answer ?? { sending: false, waiting: false, landed: false };
  const next =
    event === "send"
      ? { ...current, sending: true }
      : event === "sent"
        ? { ...current, sending: true, landed: true }
        : event === "unsure"
          ? { ...current, sending: false, landed: true }
          : event === "failed"
            ? { ...current, sending: false }
            : { ...current, waiting: event === "queue" };
  return next.sending || next.waiting || next.landed ? next : undefined;
}

const answeredHere = (answers: Readonly<Record<string, ZenAnswer>>, item: ZenItem) =>
  answers[zenMarkOf(item)]?.sending === true;

/**
 * Cards still waiting here: every card the server lists, but one the user is closing (`leaving`)
 * unless it is in view. An answer never hides a card, since another request of its thread may
 * have come meanwhile.
 */
export function visibleZenItems(
  items: ReadonlyArray<ZenItem>,
  leaving: Readonly<Record<string, unknown>>,
  currentKey: string | null,
): ReadonlyArray<ZenItem> {
  return items.filter((item) => item.key === currentKey || leaving[item.key] === undefined);
}

/**
 * The item in view: the current one while the server lists it. One that left the list stays in
 * view, with how it ended, unless the user's own action here took it: its request answered here,
 * or Done, Keep, snooze or Remind (`leaving`). Otherwise the item at its place takes over, past
 * any whose request was just answered here.
 */
export function resolveZenShown(input: {
  readonly items: ReadonlyArray<ZenItem>;
  readonly liveKeys: ReadonlySet<string>;
  readonly currentKey: string | null;
  readonly shown: ZenShown | null;
  readonly answers: Readonly<Record<string, ZenAnswer>>;
  readonly leaving: Readonly<Record<string, unknown>>;
}) {
  const { items, shown, currentKey } = input;
  const liveIndex = currentKey === null ? -1 : items.findIndex((item) => item.key === currentKey);
  if (liveIndex !== -1) return { current: items[liveIndex]!, index: liveIndex, keptShown: false };
  const start = Math.min(shown?.index ?? 0, Math.max(0, items.length - 1));
  if (
    shown !== null &&
    shown.item.key === currentKey &&
    !input.liveKeys.has(shown.item.key) &&
    input.answers[zenMarkOf(shown.item)] === undefined &&
    input.leaving[shown.item.key] === undefined
  )
    return { current: shown.item, index: start, keptShown: true };
  const next =
    [...items.slice(start), ...items.slice(0, start)].find(
      (item) => !answeredHere(input.answers, item),
    ) ?? null;
  return {
    current: next,
    index: next === null ? start : items.indexOf(next),
    keptShown: false,
  };
}

/**
 * Where Zen goes once the user is done with the item in view: the next one in the list the user
 * saw then that they are not closing or just answered. Should the user have moved on meanwhile,
 * the view stays.
 */
export function zenFollowingKey(input: {
  readonly items: ReadonlyArray<ZenItem>;
  readonly index: number;
  readonly keptShown: boolean;
  /** The current key when the user acted, and now. */
  readonly currentAtAction: string | null;
  readonly currentKey: string | null;
  readonly answers: Readonly<Record<string, ZenAnswer>>;
  readonly leaving: Readonly<Record<string, unknown>>;
}): string | null {
  if (input.currentKey !== input.currentAtAction) return input.currentKey;
  const { items, index } = input;
  const after = input.keptShown
    ? [...items.slice(index), ...items.slice(0, index)]
    : [...items.slice(index + 1), ...items.slice(0, index)];
  return (
    after.find(
      (item) => input.leaving[item.key] === undefined && !answeredHere(input.answers, item),
    )?.key ?? null
  );
}

/** Keys of items being closed that the server no longer lists, so a flag never outlives its item. */
export function staleZenLeaving(
  leaving: Readonly<Record<string, unknown>>,
  liveKeys: ReadonlySet<string>,
  currentKey: string | null,
): ReadonlyArray<string> {
  return Object.keys(leaving).filter((key) => key !== currentKey && !liveKeys.has(key));
}

/** One pending request of a card's thread, shown as its own section. */
export type ZenSection = (
  | { readonly kind: "approval"; readonly approval: ThreadPendingApproval }
  | { readonly kind: "question"; readonly userInput: ThreadPendingUserInput }
) & {
  readonly requestId: string;
  readonly createdAt: string;
  /** How the request left the server's list while shown, without an answer from here. */
  readonly ended: ZenSectionEnd | null;
};

/** Answered somewhere else, cancelled, expired, or gone without the thread saying how. */
export type ZenSectionEnd = "elsewhere" | "cancelled" | "expired" | "gone";
export type ZenRequestOutcome = "resolved" | "cancelled" | "expired";

const SECTION_END: Record<ZenRequestOutcome, ZenSectionEnd> = {
  resolved: "elsewhere",
  cancelled: "cancelled",
  expired: "expired",
};

const bySectionAge = (left: ZenSection, right: ZenSection) =>
  left.createdAt.localeCompare(right.createdAt) || left.requestId.localeCompare(right.requestId);

/**
 * A card's sections: every request the thread waits on, oldest first, without those an answer from
 * here hides. A request that left the list without an answer from here keeps its section, marked
 * with how it ended, so the sections around it stay as they were.
 */
export function resolveZenSections(input: {
  readonly pending: PendingThreadRequests | null;
  readonly previous: ReadonlyArray<ZenSection>;
  /** An answer from here is on its way or landed. */
  readonly hidden: (requestId: string) => boolean;
  /** Some answer was given here, whatever became of it. */
  readonly answeredHere: (requestId: string) => boolean;
  /** What became of a request no longer pending, when the thread says. */
  readonly outcome: (requestId: string) => ZenRequestOutcome | undefined;
}): ReadonlyArray<ZenSection> {
  if (input.pending === null) return input.previous;
  const live: ZenSection[] = [
    ...input.pending.approvals.map((approval) => ({
      kind: "approval" as const,
      approval,
      requestId: approval.requestId,
      createdAt: approval.createdAt,
      ended: null,
    })),
    ...input.pending.userInputs.map((userInput) => ({
      kind: "question" as const,
      userInput,
      requestId: userInput.requestId,
      createdAt: userInput.createdAt,
      ended: null,
    })),
  ].filter((section) => !input.hidden(section.requestId));
  const pendingIds = new Set([
    ...input.pending.approvals.map((approval) => approval.requestId as string),
    ...input.pending.userInputs.map((userInput) => userInput.requestId as string),
  ]);
  const gone = input.previous
    .filter(
      (section) => !pendingIds.has(section.requestId) && !input.answeredHere(section.requestId),
    )
    .map((section) => {
      if (section.ended !== null) return section;
      const outcome = input.outcome(section.requestId);
      return {
        ...section,
        ended: outcome === undefined ? ("gone" as const) : SECTION_END[outcome],
      };
    });
  return [...live, ...gone].toSorted(bySectionAge);
}

/** How a card that left the list while shown ended: from its sections, else its own request. */
export function zenCardEnd(
  sections: ReadonlyArray<ZenSection>,
  outcome: ZenRequestOutcome | undefined,
): ZenSectionEnd {
  const ends = new Set(sections.map((section) => section.ended));
  for (const end of ["elsewhere", "cancelled", "expired"] as const) if (ends.has(end)) return end;
  return outcome === undefined ? "gone" : SECTION_END[outcome];
}

export function sameZenSections(left: ReadonlyArray<ZenSection>, right: ReadonlyArray<ZenSection>) {
  return (
    left.length === right.length &&
    left.every((section, index) => {
      const other = right[index]!;
      return (
        section.requestId === other.requestId &&
        section.ended === other.ended &&
        (section.kind === "approval"
          ? other.kind === "approval" && section.approval === other.approval
          : other.kind === "question" && section.userInput === other.userInput)
      );
    })
  );
}

/** A section the dock can answer: a lone question that takes free text, or an approval that takes feedback. */
function zenDockAnswers(section: ZenSection): boolean {
  if (section.ended !== null) return false;
  if (section.kind === "approval")
    return (
      section.approval.supportsFeedback === true && section.approval.responseCapability === "live"
    );
  const [only, ...rest] = section.userInput.questions;
  return (
    rest.length === 0 &&
    only !== undefined &&
    only.allowCustomAnswer !== false &&
    section.userInput.responseCapability !== "not_resumable"
  );
}

/**
 * The section the user is in, which the dock, the number keys and pins act on: the one they chose
 * while it still waits, else the oldest the dock can answer, else the oldest waiting. A request
 * arriving later never moves it.
 */
export function zenActiveSection(
  sections: ReadonlyArray<ZenSection>,
  chosen: string | null,
): ZenSection | null {
  const live = sections.filter((section) => section.ended === null);
  return (
    live.find((section) => section.requestId === chosen) ??
    live.find(zenDockAnswers) ??
    live[0] ??
    null
  );
}

/** The section the dock answers: the active one when it takes typed text, else none, for a reply. */
export const zenDockSection = (active: ZenSection | null) =>
  active !== null && zenDockAnswers(active) ? active : null;

/** A question on screen, as the number keys see it. */
export interface ZenKeyQuestion {
  readonly requestId: string;
  readonly questionId: string;
  /** One of its options is picked already. */
  readonly picked: boolean;
  /** Its options take a pick. */
  readonly enabled: boolean;
}

/** The question a number key picks an option of: in the active section, the first with nothing picked. */
export function zenNumberKeyQuestion(
  questions: ReadonlyArray<ZenKeyQuestion>,
  active: string | null,
): ZenKeyQuestion | null {
  const own = questions.filter((question) => question.requestId === active);
  const question = own.find((candidate) => !candidate.picked) ?? own.at(-1) ?? null;
  return question?.enabled ? question : null;
}

export const ZEN_MAX_PINS = 20;
export const ZEN_MAX_PIN_NOTE = 4_000;
const PAGE_TEXT_LENGTH = 120;
// Controls, format characters (bidirectional overrides, zero-width marks) and line separators,
// which could break a line or reorder text, and backticks, which could close the fence.
const PAGE_TEXT_BREAKS = /[\p{Cc}\p{Zl}\p{Zp}]/gu;
const PAGE_TEXT_HIDDEN = /[\p{Cf}`]/gu;

/** Text a page supplied, on one line, without anything that could pass for structure, cut short. */
function zenPageText(text: string): string {
  const line = Array.from(
    text.replace(PAGE_TEXT_HIDDEN, "").replace(PAGE_TEXT_BREAKS, " ").replace(/\s+/g, " ").trim(),
  );
  return line.length > PAGE_TEXT_LENGTH
    ? `${line.slice(0, PAGE_TEXT_LENGTH - 1).join("")}…`
    : line.join("");
}

/** Where a pin sits, all of it page text, as both the host row and the message show it. */
export function zenPinPlace(pin: ZenPin) {
  return {
    page: zenPageText(pin.pageTitle),
    state: pin.stateTitle ? zenPageText(pin.stateTitle) : null,
    at: pin.label ? zenPageText(pin.label) : `${Math.round(pin.x)}, ${Math.round(pin.y)}`,
  };
}

/**
 * The pinned notes of a request as one message for its agent, or null when there are none. Page
 * text goes only into the JSON lines of one fence; `note` is the only field the user typed.
 */
export function zenPinsMessage(pins: ReadonlyArray<ZenPin>): string | null {
  if (pins.length === 0) return null;
  const lines = pins.map((pin) => JSON.stringify({ ...zenPinPlace(pin), note: pin.note.trim() }));
  // A note may hold backticks of its own; the fence is longer than any run of them.
  const longest = Math.max(
    0,
    ...lines.map((line) => Math.max(0, ...(line.match(/`+/g) ?? []).map((run) => run.length))),
  );
  const fence = "`".repeat(Math.max(3, longest + 1));
  return [
    'Notes pinned on the pages, one JSON object per line. Only "note" holds my words; "page", "state" and "at" are the page\'s own text.',
    `${fence}json`,
    ...lines,
    fence,
  ].join("\n");
}

/**
 * A page's own script can post a click, so only a click the reader made while pinning is on
 * adds a pin. Its note is typed on the host, never taken from the page.
 */
export function addZenPin(
  pins: ReadonlyArray<ZenPin>,
  pin: Omit<ZenPin, "note">,
  reader: { readonly pinMode: boolean; readonly userActive: boolean },
): ReadonlyArray<ZenPin> | null {
  if (!reader.pinMode || !reader.userActive || pins.length >= ZEN_MAX_PINS) return null;
  return [...pins, { ...pin, note: "" }];
}
