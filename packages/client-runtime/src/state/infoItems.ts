import type {
  EnvironmentId,
  InfoItem,
  InfoItemsListResult,
  InfoTurnEnd,
  OpenItemId,
  ThreadId,
} from "@t3tools/contracts";

/** An info item with the machine it came from. */
export interface ClientInfoItem extends InfoItem {
  readonly environmentId: EnvironmentId;
}

export interface ClientTurnEnd extends InfoTurnEnd {
  readonly environmentId: EnvironmentId;
}

/** How much of an item must be on screen for it to count as seen. */
export const SEEN_VISIBLE_RATIO = 0.5;
const SEEN_BASE_MS = 1_000;
const SEEN_PER_60_WORDS_MS = 1_000;
const SEEN_MAX_MS = 5_000;

/**
 * How long an item must stay on screen to count as seen: 1 s, plus 1 s for every 60 words,
 * at most 5 s. Shorter than a read; long enough that a scroll past is no read.
 */
export function seenDwellMs(text: string): number {
  const words = text.trim() === "" ? 0 : text.trim().split(/\s+/).length;
  return Math.min(SEEN_MAX_MS, SEEN_BASE_MS + Math.floor(words / 60) * SEEN_PER_60_WORDS_MS);
}

/** Whether the page could be read now: visible and focused. A push or a hidden tab is no read. */
export function canSee(input: { readonly visible: boolean; readonly focused: boolean }): boolean {
  return input.visible && input.focused;
}

/** What a request card shows of what agents told the user about it. */
export interface RequestInfo {
  /** The newest result or failure, an agent's own before an inferred one. */
  readonly result: ClientInfoItem | null;
  /** Decisions and actions about it the user has not done yet, oldest first. */
  readonly needs: ReadonlyArray<ClientInfoItem>;
  /** The owner's latest turn ended telling nothing, after anything on the card. */
  readonly turnEnded: ClientTurnEnd | null;
}

export function requestInfo(input: {
  readonly environmentId: EnvironmentId;
  readonly itemId: OpenItemId;
  readonly ownerThreadId: ThreadId;
  /** The latest a card already shows: its creation or last progress. */
  readonly lastActivityAt: string;
  readonly items: ReadonlyArray<ClientInfoItem>;
  readonly turnEnds: ReadonlyArray<ClientTurnEnd>;
}): RequestInfo {
  const about = input.items.filter(
    (item) => item.environmentId === input.environmentId && item.about === input.itemId,
  );
  const byNewest = (left: ClientInfoItem, right: ClientInfoItem) =>
    right.createdAt.localeCompare(left.createdAt);
  const results = about
    .filter((item) => item.kind === "result" || item.kind === "failure")
    .sort(byNewest);
  const result = results.find((item) => item.source !== "inferred") ?? results.at(0) ?? null;
  const needs = about
    .filter((item) => (item.kind === "decide" || item.kind === "act") && item.state !== "done")
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  const latestShown = [input.lastActivityAt, ...about.map((item) => item.createdAt)].sort().at(-1)!;
  const ended = input.turnEnds.find(
    (end) =>
      end.environmentId === input.environmentId &&
      end.threadId === input.ownerThreadId &&
      end.endedAt > latestShown,
  );
  return { result, needs, turnEnded: ended ?? null };
}

/** Items a client has received but not yet told the server it has: each goes once. */
export function undelivered(items: ReadonlyArray<ClientInfoItem>): Array<ClientInfoItem> {
  return items.filter((item) => item.state === "stored");
}

/** What one machine's info stream holds right now. */
export type InfoItemsMachineResult =
  | { readonly _tag: "loaded"; readonly result: InfoItemsListResult }
  | { readonly _tag: "waiting" }
  | { readonly _tag: "failed" };

/**
 * Info items across machines. A machine that is reconnecting keeps what it last sent, so nothing
 * reads as gone meanwhile; one that has not answered is unknown, never empty.
 */
export function readInfoItems(input: {
  readonly machines: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly result: InfoItemsMachineResult;
  }>;
  readonly lastKnown: ReadonlyMap<EnvironmentId, InfoItemsListResult>;
}) {
  const lastKnown = new Map<EnvironmentId, InfoItemsListResult>();
  const unknown: EnvironmentId[] = [];
  const items: ClientInfoItem[] = [];
  const turnEnds: ClientTurnEnd[] = [];
  for (const machine of input.machines) {
    const known =
      machine.result._tag === "loaded"
        ? machine.result.result
        : input.lastKnown.get(machine.environmentId);
    if (machine.result._tag !== "loaded") unknown.push(machine.environmentId);
    if (known === undefined) continue;
    lastKnown.set(machine.environmentId, known);
    for (const item of known.items) items.push({ ...item, environmentId: machine.environmentId });
    for (const end of known.turnEnds) {
      turnEnds.push({ ...end, environmentId: machine.environmentId });
    }
  }
  return { items, turnEnds, unknown, lastKnown };
}

/**
 * When a state ends, as a slot shows it: a time today, a day and time later. An estimate carries
 * a leading "~" so it never reads as known.
 */
export function formatEta(input: {
  readonly eta: string;
  readonly etaKind: "known" | "estimate";
  readonly now: number;
  readonly locale?: string | undefined;
  readonly timeZone?: string | undefined;
}): string {
  const at = Date.parse(input.eta);
  const zone = input.timeZone === undefined ? {} : { timeZone: input.timeZone };
  const day = (date: number) =>
    new Intl.DateTimeFormat("en-CA", { ...zone, dateStyle: "short" }).format(date);
  const time = new Intl.DateTimeFormat(input.locale, {
    ...zone,
    hour: "2-digit",
    minute: "2-digit",
  }).format(at);
  const text =
    day(at) === day(input.now)
      ? time
      : `${new Intl.DateTimeFormat(input.locale, { ...zone, day: "numeric", month: "short" }).format(at)} ${time}`;
  return input.etaKind === "estimate" ? `~${text}` : text;
}

/** What a card is about: the request it answers, else the session it came from, else nothing known. */
export type CardTopic =
  | { readonly kind: "openItem"; readonly text: string }
  | { readonly kind: "thread"; readonly title: string }
  | { readonly kind: "unknown" };

const CARD_TOPIC_LIMIT = 120;

const topicLine = (text: string) => {
  const flat = text.replace(/\s+/gu, " ").trim();
  const points = Array.from(flat);
  return points.length <= CARD_TOPIC_LIMIT
    ? flat
    : `${points.slice(0, CARD_TOPIC_LIMIT - 1).join("")}…`;
};

/**
 * The topic line a card shows first. The open item the card answers names it; without one, or
 * while that item is not in the list, the session's own title does; a session whose title is
 * not known leaves the topic unknown, never a guess.
 */
export function cardTopic(input: {
  readonly about: OpenItemId | undefined;
  readonly openItems: ReadonlyArray<{ readonly itemId: OpenItemId; readonly text: string }>;
  readonly threadTitle: string | null | undefined;
}): CardTopic {
  const openItem =
    input.about === undefined
      ? undefined
      : input.openItems.find((candidate) => candidate.itemId === input.about);
  const request = openItem === undefined ? "" : topicLine(openItem.text);
  if (request !== "") return { kind: "openItem", text: request };
  const title = topicLine(input.threadTitle ?? "");
  return title === "" ? { kind: "unknown" } : { kind: "thread", title };
}
