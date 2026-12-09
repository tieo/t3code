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

/** One slot of the status strip: a keyed state, newest item of its key. */
export interface StatusChip {
  readonly environmentId: EnvironmentId;
  readonly key: string;
  readonly item: ClientInfoItem;
  /** Past its eta and not ended: the state took longer than it said. */
  readonly overdue: boolean;
}

/** The strip's slots, the ones needing attention first: failures and overdue, then by eta. */
export function deriveStatusChips(
  items: ReadonlyArray<ClientInfoItem>,
  now: number,
): Array<StatusChip> {
  const chips = items
    .filter((item) => item.key !== undefined && item.kind !== "decide" && item.kind !== "act")
    .map((item): StatusChip => ({
      environmentId: item.environmentId,
      key: item.key!,
      item,
      overdue: item.eta !== undefined && Date.parse(item.eta) < now,
    }));
  const weight = (chip: StatusChip) => (chip.overdue ? 0 : chip.item.kind === "failure" ? 1 : 2);
  return chips.sort(
    (left, right) =>
      weight(left) - weight(right) ||
      (left.item.eta === undefined ? 1 : 0) - (right.item.eta === undefined ? 1 : 0) ||
      (left.item.eta ?? "").localeCompare(right.item.eta ?? "") ||
      left.key.localeCompare(right.key),
  );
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

/** Items about no request and no key: results to read and decisions or actions to do. */
export function loneItems(items: ReadonlyArray<ClientInfoItem>): {
  readonly needs: ReadonlyArray<ClientInfoItem>;
  readonly results: ReadonlyArray<ClientInfoItem>;
} {
  const lone = items.filter((item) => item.about === undefined && item.key === undefined);
  return {
    needs: lone.filter((item) => item.kind === "decide" || item.kind === "act"),
    results: lone.filter((item) => item.kind === "result" || item.kind === "failure"),
  };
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

/**
 * What a status slot is titled. A T3 `limit:<provider>` slot carries the provider name as its
 * text; any other key reads as words (`deploy:staging` is "deploy staging").
 */
export function statusChipTitle(
  chip: Pick<StatusChip, "key" | "item">,
):
  | { readonly kind: "limit"; readonly provider: string }
  | { readonly kind: "key"; readonly text: string } {
  if (chip.item.source === "t3" && chip.key.startsWith("limit:")) {
    return { kind: "limit", provider: chip.item.text };
  }
  return { kind: "key", text: chip.key.replace(/[:._/@-]+/g, " ").trim() };
}

/** The open request a Requests card shows, as much of it as the card needs. */
export interface RequestsViewOpenItem {
  readonly environmentId: EnvironmentId;
  readonly itemId: OpenItemId;
  readonly askerThreadId: ThreadId;
  readonly blockedOnThreadId: ThreadId | null;
  readonly createdAt: string;
  readonly lastProgressAt: string | null;
}

export type RequestsEntry<Request extends RequestsViewOpenItem = RequestsViewOpenItem> =
  | {
      readonly kind: "request";
      readonly key: string;
      readonly request: Request;
      readonly ownerThreadId: ThreadId;
      readonly info: RequestInfo;
    }
  | { readonly kind: "item"; readonly key: string; readonly item: ClientInfoItem };

/** Whether the user has yet to read what an entry reports. */
export function entryHasNewResult(entry: RequestsEntry): boolean {
  const result = entry.kind === "request" ? entry.info.result : entry.item;
  return (
    result !== null &&
    (result.kind === "result" || result.kind === "failure") &&
    (result.state === "stored" || result.state === "delivered")
  );
}

/**
 * The Requests view: requests and items needing the user first, then the open requests, newest
 * activity first, then results about no open request. An item about a request that is no longer
 * open stays visible on its own instead of leaving with the request.
 */
export function requestsView<Request extends RequestsViewOpenItem>(input: {
  readonly openItems: ReadonlyArray<Request>;
  readonly items: ReadonlyArray<ClientInfoItem>;
  readonly turnEnds: ReadonlyArray<ClientTurnEnd>;
}) {
  const open = new Set(input.openItems.map((item) => `${item.environmentId}\n${item.itemId}`));
  const requests = input.openItems.map((request): RequestsEntry<Request> & { kind: "request" } => {
    const ownerThreadId = request.blockedOnThreadId ?? request.askerThreadId;
    const info = requestInfo({
      environmentId: request.environmentId,
      itemId: request.itemId,
      ownerThreadId,
      lastActivityAt: request.lastProgressAt ?? request.createdAt,
      items: input.items,
      turnEnds: input.turnEnds,
    });
    return {
      kind: "request",
      key: `request:${request.environmentId}:${request.itemId}`,
      request,
      ownerThreadId,
      info,
    };
  });
  const activity = (entry: RequestsEntry<Request> & { kind: "request" }) =>
    [
      entry.request.lastProgressAt ?? entry.request.createdAt,
      entry.info.result?.createdAt ?? "",
      entry.info.turnEnded?.endedAt ?? "",
    ]
      .sort()
      .at(-1)!;
  const lone = loneItems(
    input.items.map((item) =>
      item.about !== undefined &&
      item.key === undefined &&
      !open.has(`${item.environmentId}\n${item.about}`)
        ? { ...item, about: undefined }
        : item,
    ),
  );
  const itemEntry = (item: ClientInfoItem): RequestsEntry<Request> => ({
    kind: "item",
    key: `item:${item.environmentId}:${item.itemId}`,
    item,
  });
  const needs: RequestsEntry<Request>[] = [
    ...requests.filter((entry) => entry.info.needs.length > 0),
    ...lone.needs
      .filter((item) => item.state !== "done")
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
      .map(itemEntry),
  ];
  const openEntries = requests
    .filter((entry) => entry.info.needs.length === 0)
    .sort((left, right) => activity(right).localeCompare(activity(left)));
  const results = [...lone.results]
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
    .map(itemEntry);
  return {
    needs,
    open: openEntries,
    results,
    newResults: [...openEntries, ...needs, ...results].filter(entryHasNewResult).length,
  };
}
