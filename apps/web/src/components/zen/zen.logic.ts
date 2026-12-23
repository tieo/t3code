import { isHostPath, resolveWorkspaceFilePath } from "@t3tools/shared/path";
import {
  absoluteFilePathMatches,
  extractInlineCodeSpans,
  extractMarkdownLinks,
  inlineCodeFilePathCandidate,
  resolveMarkdownFileLink,
} from "@t3tools/shared/markdownLinks";
import type { ZenOverviewRow } from "@t3tools/client-runtime/state/zen-overview";
import type {
  PendingThreadRequests,
  ThreadPendingApproval,
  ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import type { ZenItem } from "@t3tools/client-runtime/state/zen-queue";
import type { OrchestrationV2ProjectedTurnItem, ScopedThreadRef } from "@t3tools/contracts";
import type { HtmlRenderReference } from "@t3tools/shared/htmlRender";
import { markdownLinkLabels } from "@t3tools/shared/markdownLinks";
import { compactDynamicToolOutput, htmlRenderFromToolItem } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";

/** A note the user pinned on a spot of a page, sent with the next thing sent for its request. */
export interface ZenPin {
  readonly id: string;
  readonly page: string;
  readonly pageTitle: string;
  /** The page's state when pinned, when the page has states. */
  readonly state: string | null;
  readonly stateTitle: string | null;
  readonly x: number;
  readonly y: number;
  /** The text of what was clicked, so the agent knows the spot without coordinates. */
  readonly label: string;
  /** Typed in Zen itself; the page only shows it. */
  readonly note: string;
}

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

const LETTERED_OPTION = /^([A-Z]):\s+(\S.*)$/s;

export function readNumberedOptionLabels(options: readonly string[]): ZenOptionLabel[] {
  const lettered = options.map((option) => LETTERED_OPTION.exec(option));
  const letters = new Set(lettered.map((parts) => parts?.[1]));
  const hasLetterSequence =
    options.length > 1 && options.every((_, index) => letters.has(String.fromCharCode(65 + index)));
  return options.map((option, index) =>
    readOptionLabel(hasLetterSequence ? (lettered[index]?.[2] ?? option) : option),
  );
}

const sentences = new Intl.Segmenter(undefined, { granularity: "sentence" });

export function readDecisionQuestion(text: string) {
  const segments = [...sentences.segment(text)];
  const questions = segments.filter(
    ({ index, segment }) =>
      segment.trimEnd().endsWith("?") &&
      !text
        .slice(index + segment.length)
        .trimStart()
        .startsWith("="),
  );
  const first = segments[0];
  const directive =
    first && /^(?:Choose|Pick|Select)\s+[^\n.`[]{1,95}\.$/iu.test(first.segment.trim())
      ? first
      : undefined;
  const question = questions.length === 0 ? directive : questions[0];
  if (questions.length > 1 || !question || /[\n`[]/.test(question.segment.trim())) return null;
  const before = text.slice(0, question.index).trim();
  const after = text.slice(question.index + question.segment.length).trim();
  const summary = [before, after]
    .filter(Boolean)
    .join(" ")
    .replace(
      /\bmock:\s*(\/(?!\/)[^\r\n()<>[\]?#]+?\.html?)\b/gi,
      (_, path: string) => `[${path.slice(path.lastIndexOf("/") + 1)}](file://${encodeURI(path)})`,
    );
  return { heading: question.segment.trim(), summary };
}

export function readDecisionDetails(text: string, options: readonly string[]) {
  if (!text.includes("\n") || options.length < 2) return null;
  const keys = options.map((option) => /^([A-Z]):\s+/.exec(option)?.[1]);
  if (keys.includes(undefined) || new Set(keys).size !== keys.length) return null;
  const lines = text.trim().split(/\r?\n/);
  const marker = /^([A-Z])(?:\s*\((\d{1,3})\s*%\))?:\s+(.+)$/;
  const first = lines.findIndex((line) => marker.test(line.trim()));
  if (first < 1) return null;
  const descriptions: (string | undefined)[] = Array.from({ length: options.length });
  const certainty: (number | undefined)[] = Array.from({ length: options.length });
  let matches = 0;
  for (const line of lines.slice(first)) {
    if (!line.trim()) continue;
    const match = marker.exec(line.trim());
    if (!match || match[3]!.includes("://")) return null;
    const index = keys.indexOf(match[1]);
    if (index < 0 || descriptions[index] !== undefined) return null;
    descriptions[index] = match[3];
    if (match[2]) {
      const percent = Number(match[2]);
      if (percent > 100) return null;
      certainty[index] = percent;
    }
    matches++;
  }
  if (matches < 2) return null;
  const intro = lines.slice(0, first).join("\n").trim();
  const question = readDecisionQuestion(intro);
  if (question) return { ...question, body: "", descriptions, certainty };
  if (intro.includes("://")) return null;
  const split = intro.search(/:\s/);
  const explanation = split > 0 ? intro.slice(split + 1).trim() : "";
  const end = explanation.search(/\.\s+\p{Lu}/u);
  const fold =
    end > 0 && !explanation.includes("?") && explanation.slice(0, end).split("`").length % 2 === 1;
  return {
    heading: split > 0 ? intro.slice(0, split) : intro,
    summary: fold ? explanation.slice(0, end + 1) : explanation,
    body: fold ? explanation.slice(end + 1).trim() : "",
    descriptions,
    certainty,
  };
}

export function zenQueueTitle(row: Pick<ZenOverviewRow, "top" | "title">): string | null {
  const item = row.top;
  if (!item?.text) return row.title;
  const heading =
    item.type === "decide"
      ? (
          readDecisionDetails(item.text, item.options ?? item.infoItem?.options ?? []) ??
          readDecisionQuestion(item.text)
        )?.heading
      : undefined;
  return markdownLinkLabels(heading ?? item.text);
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

export function readDecisionTurn(
  items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  itemId: string,
): ZenTurnContent {
  // Only a matching decision can establish which turn's words and pages belong here.
  const at = items.findLastIndex(({ item: call }) => {
    if (call.type !== "dynamic_tool" || !call.toolName?.endsWith("tell_user") || !call.runId)
      return false;
    return compactDynamicToolOutput(call.output, call.toolName)?.itemId === itemId;
  });
  const match = items[at];
  const before = match
    ? items.slice(0, at).filter((entry) => entry.item.runId === match.item.runId)
    : [];
  const previous = before.findLastIndex(
    ({ item: call }) =>
      call.type === "dynamic_tool" &&
      call.toolName?.endsWith("tell_user") &&
      typeof call.input === "object" &&
      call.input !== null &&
      "kind" in call.input &&
      call.input.kind === "decide",
  );
  return readLatestTurn(before.slice(previous + 1));
}

export const zenThreadKey = (ref: ScopedThreadRef) => `${ref.environmentId}:${ref.threadId}`;

/** Where the queue line puts each item: answerable ones bright, read-only ones faint, refused ones red. */
export type ZenSegmentTone = "ask" | "read" | "behind" | "refused";

/** Long agent messages fold to their start; the rest opens in place. */
export const ZEN_FOLD_CHARACTERS = 1_200;

export interface ZenShown {
  readonly item: ZenItem;
  readonly index: number;
}

/** A request answered here, by its id, so the thread's other requests stay. */
export const zenRequestMark = (environmentId: string, requestId: string) =>
  `request:${environmentId}:${requestId}`;

/** Where one answer given here stands: waiting on this device, on its way, landed, or unknown. */
export type ZenCommandState = "waiting" | "sending" | "landed" | "unsure";

/** The answers given here to one request, by command id, with the thread they were given on. */
export interface ZenAnswer {
  readonly thread: string;
  readonly commands: Readonly<Record<string, ZenCommandState>>;
}

/** An answer from here is on its way or landed, so its section is hidden. */
export const zenAnswerHides = (answer: ZenAnswer | undefined) =>
  answer !== undefined &&
  Object.values(answer.commands).some((state) => state === "sending" || state === "landed");

/** Answers from here of which none is known to have landed or still goes, and one went unheard. */
export const zenAnswerUnknown = (answer: ZenAnswer | undefined) =>
  answer !== undefined &&
  Object.values(answer.commands).some((state) => state === "unsure") &&
  !Object.values(answer.commands).some((state) => state === "sending" || state === "landed");

/** An answer from here may have taken the request, so its going is no answer from elsewhere. */
export const zenAnsweredHere = (answer: ZenAnswer | undefined) =>
  answer !== undefined && Object.values(answer.commands).some((state) => state !== "waiting");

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
 * view, with how it ended, unless the user's own action here took it (`takenHere`). Otherwise the
 * item at its place takes over, past any whose request was just answered here (`answered`).
 */
export function resolveZenShown(input: {
  readonly items: ReadonlyArray<ZenItem>;
  readonly liveKeys: ReadonlySet<string>;
  readonly currentKey: string | null;
  readonly shown: ZenShown | null;
  readonly takenHere: (item: ZenItem) => boolean;
  readonly answered: (item: ZenItem) => boolean;
}) {
  const { items, shown, currentKey } = input;
  const liveIndex = currentKey === null ? -1 : items.findIndex((item) => item.key === currentKey);
  if (liveIndex !== -1) return { current: items[liveIndex]!, index: liveIndex, keptShown: false };
  const start = Math.min(shown?.index ?? 0, Math.max(0, items.length - 1));
  if (
    shown !== null &&
    shown.item.key === currentKey &&
    !input.liveKeys.has(shown.item.key) &&
    !input.takenHere(shown.item)
  )
    return { current: shown.item, index: start, keptShown: true };
  const next =
    [...items.slice(start), ...items.slice(0, start)].find((item) => !input.answered(item)) ?? null;
  return {
    current: next,
    index: next === null ? start : items.indexOf(next),
    keptShown: false,
  };
}

/**
 * Where Zen goes once the user is done with the item in view: the next one in the list the user
 * saw then that they are not closing or just answered (`skip`). Should the user have moved on
 * meanwhile, the view stays.
 */
export function zenFollowingKey(input: {
  readonly items: ReadonlyArray<ZenItem>;
  readonly index: number;
  readonly keptShown: boolean;
  /** The current key when the user acted, and now. */
  readonly currentAtAction: string | null;
  readonly currentKey: string | null;
  readonly skip: (item: ZenItem) => boolean;
}): string | null {
  if (input.currentKey !== input.currentAtAction) return input.currentKey;
  const { items, index } = input;
  const after = input.keptShown
    ? [...items.slice(index), ...items.slice(0, index)]
    : [...items.slice(index + 1), ...items.slice(0, index)];
  return after.find((item) => !input.skip(item))?.key ?? null;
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

/**
 * Answered somewhere else, cancelled, expired, or gone without the thread saying how; or answered
 * where an answer from here may have been the one, which this window cannot tell (`unknown`).
 */
export type ZenSectionEnd = "elsewhere" | "unknown" | "cancelled" | "expired" | "gone";
export type ZenRequestOutcome = "resolved" | "cancelled" | "expired";

const SECTION_END: Record<ZenRequestOutcome, ZenSectionEnd> = {
  resolved: "elsewhere",
  cancelled: "cancelled",
  expired: "expired",
};

const bySectionAge = (left: ZenSection, right: ZenSection) =>
  left.createdAt.localeCompare(right.createdAt) || left.requestId.localeCompare(right.requestId);

/**
 * Every section a card knows: each request the thread waits on, and each it showed that left the
 * list since, marked with how it ended, oldest first, so the sections around one never move.
 */
export function resolveZenSections(input: {
  readonly pending: PendingThreadRequests | null;
  readonly previous: ReadonlyArray<ZenSection>;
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
  ];
  const pendingIds = new Set(live.map((section) => section.requestId));
  const gone = input.previous
    .filter((section) => !pendingIds.has(section.requestId))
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

/**
 * The sections a card shows: a waiting one unless an answer from here is on its way or landed, an
 * ended one unless an answer from here may have taken it. A cancelled or expired request took no
 * answer, so it always says so.
 */
export function shownZenSections(
  sections: ReadonlyArray<ZenSection>,
  answers: {
    readonly hidden: (requestId: string) => boolean;
    readonly answeredHere: (requestId: string) => boolean;
    /** Only an answer from here whose outcome this window never heard may have taken it. */
    readonly unknown: (requestId: string) => boolean;
  },
): ReadonlyArray<ZenSection> {
  return sections.flatMap((section) => {
    if (section.ended === null) return answers.hidden(section.requestId) ? [] : [section];
    if (section.ended === "cancelled" || section.ended === "expired") return [section];
    if (!answers.answeredHere(section.requestId)) return [section];
    return answers.unknown(section.requestId) ? [{ ...section, ended: "unknown" as const }] : [];
  });
}

/** How a card that left the list while shown ended: from its sections, else its own request. */
export function zenCardEnd(
  sections: ReadonlyArray<ZenSection>,
  outcome: ZenRequestOutcome | undefined,
): ZenSectionEnd {
  const ends = new Set(sections.map((section) => section.ended));
  for (const end of ["elsewhere", "unknown", "cancelled", "expired"] as const)
    if (ends.has(end)) return end;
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

/** Runtime requests share a thread card. A refusal can outlive every shell row for the thread. */
export function bindZenCards(
  rows: readonly ZenOverviewRow[],
  items: readonly ZenItem[],
  refused: readonly string[],
) {
  const byThread = new Map<string, ZenOverviewRow>();
  const requests = new Map<string, ZenOverviewRow>();
  const owed = new Map<string, ZenOverviewRow>();
  for (const row of rows) {
    const key = zenThreadKey(row.thread);
    byThread.set(key, row);
    if (row.top?.type === "question" || row.top?.type === "approval") requests.set(key, row);
    if (row.top?.openItem) owed.set(row.top.key, row);
  }
  const cards = new Map<string, ZenItem>();
  const topics = [...rows];
  const failures = new Set(refused);
  for (const item of items) {
    const key = zenThreadKey(item.thread);
    const session = byThread.get(key);
    // An unseen turn by itself carries no evidence that the user asked for its outcome.
    const target =
      item.kind === "reply"
        ? undefined
        : item.kind === "openItem"
          ? owed.get(item.key)
          : requests.get(key);
    if (target) {
      cards.set(target.key, item);
      continue;
    }
    if (!failures.has(item.key)) continue;
    const row: ZenOverviewRow = {
      key: item.key,
      thread: item.thread,
      title: session?.title ?? null,
      projectId: session?.projectId ?? null,
      section: "need",
      top: null,
      marks: [],
      items: [],
      activity: session?.activity ?? { kind: "idle", since: null },
      snoozed: false,
      sessionEnded: null,
      turnEnd: null,
    };
    topics.push(row);
    cards.set(row.key, item);
  }
  return { topics, cards };
}

export function readLinkedDecisionMocks(text: string, workspaceRoot: string | undefined) {
  const pages = new Map<string, { path: string; title: string; workspaceRoot: string }>();
  const add = (href: string, label?: string) => {
    const file = resolveMarkdownFileLink(href, workspaceRoot);
    if (!file || !/\.html?$/i.test(file.position.path)) return;
    const path = workspaceRoot
      ? resolveWorkspaceFilePath(file.position.path, workspaceRoot)
      : file.position.path;
    if (!isHostPath(path) || pages.has(path)) return;
    pages.set(path, {
      path,
      title: label?.trim() || file.sourcePath.split(/[/\\]/).at(-1) || file.sourcePath,
      workspaceRoot: workspaceRoot ?? "",
    });
  };
  for (const { href, label } of extractMarkdownLinks(text)) add(href, label);
  for (const span of extractInlineCodeSpans(text)) {
    const path = inlineCodeFilePathCandidate(span);
    if (path) add(path);
  }
  for (const { path } of absoluteFilePathMatches(text)) add(path);
  return [...pages.values()];
}
