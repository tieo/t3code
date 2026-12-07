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

/** A request answered or set aside here, by its id, so another request of its thread stays. */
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
 * Items still waiting here: one whose shown request (or reply) was handled here leaves, while the
 * item in view stays until the user moves on, so its other requests can still be answered.
 */
export function visibleZenItems(
  items: ReadonlyArray<ZenItem>,
  handled: Readonly<Record<string, unknown>>,
  currentKey: string | null,
): ReadonlyArray<ZenItem> {
  return items.filter((item) => item.key === currentKey || handled[zenMarkOf(item)] === undefined);
}

/**
 * The item in view. One that left the server's list while shown stays a moment: it was answered
 * elsewhere unless its answer went out from here, and it goes once it is marked handled.
 */
export function resolveZenShown(input: {
  readonly items: ReadonlyArray<ZenItem>;
  readonly liveKeys: ReadonlySet<string>;
  readonly currentKey: string | null;
  readonly shown: ZenShown | null;
  readonly handled: Readonly<Record<string, unknown>>;
  readonly answering: Readonly<Record<string, unknown>>;
}) {
  const { items, shown, currentKey } = input;
  const liveIndex = currentKey === null ? -1 : items.findIndex((item) => item.key === currentKey);
  const kept =
    liveIndex === -1 &&
    shown !== null &&
    shown.item.key === currentKey &&
    !input.liveKeys.has(shown.item.key) &&
    input.handled[zenMarkOf(shown.item)] === undefined
      ? shown.item
      : null;
  const index =
    liveIndex !== -1 ? liveIndex : Math.min(shown?.index ?? 0, Math.max(0, items.length - 1));
  return {
    current: kept ?? items[index] ?? null,
    index,
    keptShown: kept !== null,
    answeredElsewhere: kept !== null && input.answering[zenMarkOf(kept)] === undefined,
  };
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
