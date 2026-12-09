import type {
  InfoItem,
  InfoItemEtaKind,
  InfoItemStep,
  ProjectId,
  RuntimeRequestId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import type { ClientInfoItem, ClientTurnEnd } from "./infoItems.ts";
import { type EnvironmentThreadShell, threadRuntimeIsActive } from "./models.ts";
import { effectiveSnoozed } from "./threadSettled.ts";
import { hasUnseenCompletion } from "./threadStatus.ts";
import type { ZenOpenItem, ZenQueueThread } from "./zenQueue.ts";

/**
 * Every type of item a session can hold. Questions and approvals are read from the thread shell;
 * owed items are the user's open requests; the rest are info items.
 */
export type ZenItemType =
  | "question"
  | "approval"
  | "secret"
  | "decide"
  | "act"
  | "result"
  | "failure"
  | "owed"
  | "status";

export type ZenSectionId = "need" | "res" | "owed" | "run" | "quiet";
const ZEN_SECTION_ORDER: ReadonlyArray<ZenSectionId> = ["need", "res", "owed", "run", "quiet"];

/** How far an item got with the user; null where T3 does not track it (a provider's request). */
export type ZenTick = "stored" | "delivered" | "seen" | "answered" | "done";

export interface ZenRowItem {
  /** Stable across updates: the info item, open item or runtime request it reads. */
  readonly key: string;
  readonly type: ZenItemType;
  /** The item's text; for an owed item the user's own words. */
  readonly text: string;
  readonly at: string;
  readonly tick: ZenTick | null;
  /** Waits on the user: an unanswered question, approval, sign-in, decision or action. */
  readonly open: boolean;
  readonly options?: ReadonlyArray<string>;
  readonly url?: string;
  /** phone: the user acts on their phone and the session ends the item; it has no Done. */
  readonly step?: InfoItemStep;
  /** The request to answer, for a question, approval or live sign-in card. */
  readonly requestId?: RuntimeRequestId;
  readonly infoItem?: ClientInfoItem;
  readonly openItem?: ZenOpenItem;
  readonly eta?: string;
  readonly etaKind?: InfoItemEtaKind;
  /** Minutes past an eta the session set itself; absent while it holds or T3 read it. */
  readonly overdueMinutes?: number;
  readonly seenAt?: string;
  /** Owed: the last progress line. */
  readonly progress?: string;
  /** Owed: minutes since the user asked. */
  readonly owedMinutes?: number;
  /** Owed: a day or more without progress. */
  readonly stale?: boolean;
}

/** What a row with no item shows: a turn at work, a reply not read yet, or the last activity. */
export type ZenRowActivity =
  | { readonly kind: "working"; readonly since: string | null }
  | { readonly kind: "waiting"; readonly since: string }
  | { readonly kind: "idle"; readonly since: string | null };

export interface ZenOverviewRow {
  readonly key: string;
  readonly thread: ScopedThreadRef;
  /** Null for a session this client does not hold, such as one an owed request names. */
  readonly title: string | null;
  readonly projectId: ProjectId | null;
  readonly section: ZenSectionId;
  readonly top: ZenRowItem | null;
  /** The types of the row's other items, in the order they rank. */
  readonly marks: ReadonlyArray<ZenItemType>;
  /** Every item of the row, the top one first. */
  readonly items: ReadonlyArray<ZenRowItem>;
  readonly activity: ZenRowActivity;
  readonly snoozed: boolean;
  /** The session's latest turn ended telling the user nothing. */
  readonly turnEnd: ClientTurnEnd | null;
}

/** A provider usage limit: the one kind of item that belongs to no session. */
export interface ZenLimitPill {
  readonly environmentId: ClientInfoItem["environmentId"];
  readonly key: string;
  readonly provider: string;
  readonly eta?: string;
  readonly etaKind?: InfoItemEtaKind;
  readonly item: ClientInfoItem;
}

export interface ZenOverview {
  /** All five sections in order; an empty one has no rows. */
  readonly sections: ReadonlyArray<{
    readonly id: ZenSectionId;
    readonly rows: ReadonlyArray<ZenOverviewRow>;
  }>;
  readonly limits: ReadonlyArray<ZenLimitPill>;
  /** Other items of no session (a paused result check), so none is dropped unseen. */
  readonly global: ReadonlyArray<ClientInfoItem>;
  /** Rows Zen walks through on start: needs and new results. */
  readonly start: number;
}

export type ZenOverviewThread = ZenQueueThread &
  Pick<EnvironmentThreadShell, "projectId" | "title">;

const MINUTE = 60_000;
const STALE_MINUTES = 24 * 60;
const NEED_TYPES: ReadonlySet<ZenItemType> = new Set([
  "question",
  "approval",
  "secret",
  "decide",
  "act",
]);

const threadKey = (environmentId: string, threadId: string) => `${environmentId}:${threadId}`;
const iso = (value: DateTime.Utc) => DateTime.formatIso(value);
const minutesPast = (from: string, now: number) => Math.floor((now - Date.parse(from)) / MINUTE);

/** Minutes past an eta the session set; T3's own readings (a limit reset) are never late. */
function overdueOf(eta: string | undefined, setBySession: boolean, now: number) {
  if (eta === undefined || !setBySession) return undefined;
  const late = minutesPast(eta, now);
  return late > 0 ? late : undefined;
}

function tickOf(item: ClientInfoItem): ZenTick {
  if (item.kind === "decide" && item.answer !== undefined) return "answered";
  return item.state;
}

function fromInfo(item: ClientInfoItem, now: number): ZenRowItem {
  const overdueMinutes =
    item.kind === "status" ? overdueOf(item.eta, item.source !== "t3", now) : undefined;
  return {
    key: `info:${item.environmentId}:${item.itemId}`,
    type: item.kind,
    text: item.text,
    at: item.createdAt,
    tick: tickOf(item),
    open: NEED_TYPES.has(item.kind) && item.state !== "done",
    ...(item.options === undefined ? {} : { options: item.options }),
    ...(item.url === undefined ? {} : { url: item.url }),
    ...(item.step === undefined ? {} : { step: item.step }),
    infoItem: item,
    ...(item.eta === undefined || item.etaKind === undefined
      ? {}
      : { eta: item.eta, etaKind: item.etaKind }),
    ...(overdueMinutes === undefined ? {} : { overdueMinutes }),
    ...(item.seenAt === undefined ? {} : { seenAt: item.seenAt }),
  };
}

function fromOpenItem(item: ZenOpenItem, now: number): ZenRowItem {
  const overdueMinutes = overdueOf(item.waitUntil ?? undefined, true, now);
  return {
    key: `open:${item.environmentId}:${item.itemId}`,
    type: "owed",
    text: item.text,
    at: item.createdAt,
    tick: null,
    open: false,
    openItem: item,
    // A waitUntil is the agent's own guess at when it answers.
    ...(item.waitUntil === null ? {} : { eta: item.waitUntil, etaKind: "estimate" as const }),
    ...(overdueMinutes === undefined ? {} : { overdueMinutes }),
    ...(item.lastNote === null ? {} : { progress: item.lastNote }),
    owedMinutes: minutesPast(item.createdAt, now),
    stale: minutesPast(item.lastProgressAt ?? item.createdAt, now) >= STALE_MINUTES,
  };
}

/** The question, approval or sign-in card the thread's provider holds open now. */
function fromShell(thread: ZenOverviewThread): ZenRowItem | null {
  const request = thread.source?.pendingRuntimeRequest ?? null;
  const type: ZenItemType | null = thread.hasPendingApprovals
    ? "approval"
    : thread.hasPendingUserInput
      ? request?.userOnly === true
        ? "secret"
        : "question"
      : null;
  if (type === null) return null;
  const at =
    (type === "question" || type === "secret" ? thread.pendingUserInputAt : null) ??
    (request === null ? thread.updatedAt : iso(request.createdAt));
  return {
    key: `request:${thread.environmentId}:${thread.id}:${request?.id ?? type}`,
    type,
    text: request?.prompt ?? "",
    at,
    tick: null,
    open: true,
    ...(request === null ? {} : { requestId: request.id }),
  };
}

/** need, then new results, owed, a status, then results already seen. */
function rankOf(item: ZenRowItem): number {
  if (item.open) return 0;
  if (item.type === "result" || item.type === "failure") {
    return item.tick === "stored" || item.tick === "delivered" ? 1 : 4;
  }
  return item.type === "owed" ? 2 : 3;
}

const byOldest = (left: ZenRowItem, right: ZenRowItem) => left.at.localeCompare(right.at);
const byNewest = (left: ZenRowItem, right: ZenRowItem) => right.at.localeCompare(left.at);

function compareItems(left: ZenRowItem, right: ZenRowItem): number {
  const rank = rankOf(left) - rankOf(right);
  if (rank !== 0) return rank;
  switch (rankOf(left)) {
    case 0:
      return byOldest(left, right);
    case 2:
      return (
        (right.overdueMinutes ?? -1) - (left.overdueMinutes ?? -1) ||
        Number(right.stale === true) - Number(left.stale === true) ||
        byOldest(left, right)
      );
    default:
      return byNewest(left, right);
  }
}

function activityOf(thread: ZenOverviewThread | undefined): ZenRowActivity {
  if (thread === undefined) return { kind: "idle", since: null };
  if (threadRuntimeIsActive(thread.runtime)) {
    return {
      kind: "working",
      since: thread.runtime?.activityStartedAt ?? thread.latestRun?.startedAt ?? null,
    };
  }
  const completedAt = thread.latestRun?.completedAt ?? null;
  if (completedAt !== null && hasUnseenCompletion(thread)) {
    return { kind: "waiting", since: completedAt };
  }
  const since = [completedAt, thread.updatedAt]
    .filter((value) => value !== null)
    .sort()
    .at(-1);
  return { kind: "idle", since: since ?? null };
}

function sectionOf(top: ZenRowItem | null, activity: ZenRowActivity, snoozed: boolean) {
  if (snoozed) return "quiet";
  if (top !== null) {
    if (top.open) return "need";
    if (rankOf(top) === 1) return "res";
    if (top.type === "owed") return "owed";
    if (top.type === "status" && top.eta !== undefined) return "run";
  }
  return activity.kind === "working" ? "run" : "quiet";
}

function compareRows(section: ZenSectionId) {
  return (left: ZenOverviewRow, right: ZenOverviewRow): number => {
    const a = left.top;
    const b = right.top;
    const order = (() => {
      switch (section) {
        case "need":
        case "owed":
          return a === null || b === null ? 0 : compareItems(a, b);
        case "res":
          return a === null || b === null ? 0 : byNewest(a, b);
        case "run":
          return (
            (b?.overdueMinutes ?? -1) - (a?.overdueMinutes ?? -1) ||
            (a?.eta === undefined ? 1 : 0) - (b?.eta === undefined ? 1 : 0) ||
            (a?.eta ?? "").localeCompare(b?.eta ?? "") ||
            (right.activity.since ?? "").localeCompare(left.activity.since ?? "")
          );
        case "quiet":
          return (right.activity.since ?? "").localeCompare(left.activity.since ?? "");
      }
    })();
    return order || left.key.localeCompare(right.key);
  };
}

/**
 * The Zen overview: every session as one row, in the section its strongest item puts it in.
 * need: a question, approval, sign-in, decision or action waits on the user. res: a result or
 * failure not seen yet. owed: the user's open requests. run: a status with an eta, or a turn at
 * work. quiet: everything else, seen results included. A snoozed session stays quiet.
 */
export function deriveZenOverview(input: {
  readonly threads: ReadonlyArray<ZenOverviewThread>;
  readonly openItems: ReadonlyArray<ZenOpenItem>;
  readonly infoItems: ReadonlyArray<ClientInfoItem>;
  readonly turnEnds: ReadonlyArray<ClientTurnEnd>;
  readonly now: string;
}): ZenOverview {
  const now = Date.parse(input.now);
  const threads = new Map<string, ZenOverviewThread>();
  const hidden = new Set<string>();
  const rowItems = new Map<string, { thread: ScopedThreadRef; items: ZenRowItem[] }>();
  const add = (thread: ScopedThreadRef, item: ZenRowItem) => {
    const key = threadKey(thread.environmentId, thread.threadId);
    if (hidden.has(key)) return;
    const entry = rowItems.get(key) ?? { thread, items: [] };
    entry.items.push(item);
    rowItems.set(key, entry);
  };

  for (const thread of input.threads) {
    const key = threadKey(thread.environmentId, thread.id);
    // A subagent's work reaches the user through the session that started it.
    if (
      thread.archivedAt != null ||
      thread.deletedAt != null ||
      thread.lineage.relationshipToParent === "subagent"
    ) {
      hidden.add(key);
      continue;
    }
    threads.set(key, thread);
    rowItems.set(key, {
      thread: { environmentId: thread.environmentId, threadId: thread.id },
      items: [],
    });
    const request = fromShell(thread);
    if (request !== null)
      add({ environmentId: thread.environmentId, threadId: thread.id }, request);
  }

  const limits: ZenLimitPill[] = [];
  const global: ClientInfoItem[] = [];
  for (const item of input.infoItems) {
    if (item.threadId === null) {
      if (item.source === "t3" && item.key?.startsWith("limit:") === true) {
        limits.push({
          environmentId: item.environmentId,
          key: item.key,
          provider: item.text,
          ...(item.eta === undefined ? {} : { eta: item.eta }),
          ...(item.etaKind === undefined ? {} : { etaKind: item.etaKind }),
          item,
        });
      } else {
        global.push(item);
      }
      continue;
    }
    // Done items left the session; an answered decision lives on as what it became.
    if (item.state === "done") continue;
    add({ environmentId: item.environmentId, threadId: item.threadId }, fromInfo(item, now));
  }
  for (const item of input.openItems) {
    add(
      { environmentId: item.environmentId, threadId: item.blockedOnThreadId ?? item.askerThreadId },
      fromOpenItem(item, now),
    );
  }
  const turnEnds = new Map(
    input.turnEnds.map((end) => [threadKey(end.environmentId, end.threadId), end]),
  );

  const sections = new Map<ZenSectionId, ZenOverviewRow[]>(ZEN_SECTION_ORDER.map((id) => [id, []]));
  for (const [key, entry] of rowItems) {
    const thread = threads.get(key);
    const items = [...entry.items].sort(compareItems);
    const top = items[0] ?? null;
    const activity = activityOf(thread);
    const snoozed = thread !== undefined && effectiveSnoozed(thread, { now: input.now });
    const section = sectionOf(top, activity, snoozed);
    sections.get(section)!.push({
      key,
      thread: entry.thread,
      title: thread?.title ?? null,
      projectId: thread?.projectId ?? null,
      section,
      top,
      marks: items.slice(1).map((item) => item.type),
      items,
      activity,
      snoozed,
      turnEnd: turnEnds.get(key) ?? null,
    });
  }
  const ordered = ZEN_SECTION_ORDER.map((id) => ({
    id,
    rows: [...sections.get(id)!].sort(compareRows(id)),
  }));
  return {
    sections: ordered,
    limits: [...limits].sort((left, right) => left.key.localeCompare(right.key)),
    global,
    start: ordered
      .filter((section) => section.id === "need" || section.id === "res")
      .reduce((count, section) => count + section.rows.length, 0),
  };
}

/**
 * What a session's thread pins above its composer: decisions and actions still waiting on the
 * user, oldest first, then results and failures not read yet, newest first. `keep` holds items
 * read while the thread is open, so they stay until it closes.
 */
export function zenThreadPins(input: {
  readonly items: ReadonlyArray<ClientInfoItem>;
  readonly thread: ScopedThreadRef;
  readonly keep: ReadonlySet<string>;
  readonly now: string;
}): ReadonlyArray<ZenRowItem> {
  const now = Date.parse(input.now);
  const own = input.items.filter(
    (item) =>
      item.environmentId === input.thread.environmentId &&
      item.threadId === input.thread.threadId &&
      item.state !== "done",
  );
  const needs = own
    .filter((item) => item.kind === "decide" || item.kind === "act")
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  const results = own
    .filter(
      (item) =>
        (item.kind === "result" || item.kind === "failure") &&
        (item.state !== "seen" || input.keep.has(item.itemId)),
    )
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  return [...needs, ...results].map((item) => fromInfo(item, now));
}

export interface ZenEtaHistoryEntry {
  readonly text: string;
  /** When the session said it. */
  readonly at: string;
  readonly eta: string | null;
  readonly etaKind: InfoItemEtaKind | null;
  /** When the next status replaced it; null for the current one. */
  readonly endedAt: string | null;
  /** met: replaced before its eta. missed: replaced after it, or still on past it. */
  readonly outcome: "met" | "missed" | "open" | "none";
  readonly lateMinutes: number | null;
}

/**
 * A status's eta history for the sheet and popover: the current status, then each earlier one
 * newest first, with the eta it stated and whether the next one came in time.
 */
export function zenEtaHistory(
  item: Pick<InfoItem, "text" | "createdAt" | "eta" | "etaKind"> & {
    /** Each earlier step ends where the next one starts unless it names its own end. */
    readonly earlier?:
      | ReadonlyArray<{
          readonly text: string;
          readonly at: string;
          readonly eta?: string | undefined;
          readonly etaKind?: InfoItemEtaKind | undefined;
          readonly endedAt?: string | undefined;
        }>
      | undefined;
  },
  now: number,
): Array<ZenEtaHistoryEntry> {
  const steps = [
    { text: item.text, at: item.createdAt, eta: item.eta, etaKind: item.etaKind },
    ...(item.earlier ?? []),
  ];
  return steps.map((step, index) => {
    const endedAt =
      index === 0
        ? null
        : "endedAt" in step && step.endedAt !== undefined
          ? step.endedAt
          : steps[index - 1]!.at;
    const eta = step.eta ?? null;
    if (eta === null) {
      return {
        text: step.text,
        at: step.at,
        eta,
        etaKind: null,
        endedAt,
        outcome: "none",
        lateMinutes: null,
      };
    }
    const late = minutesPast(eta, endedAt === null ? now : Date.parse(endedAt));
    const outcome = late > 0 ? "missed" : endedAt === null ? "open" : "met";
    return {
      text: step.text,
      at: step.at,
      eta,
      etaKind: step.etaKind ?? null,
      endedAt,
      outcome,
      lateMinutes: late > 0 ? late : null,
    };
  });
}

/**
 * An owed request's eta history: its last word with the wait it holds now, then each wait a later
 * progress replaced or cleared, met when replaced before its eta.
 */
export function zenOwedEtaHistory(item: ZenOpenItem, now: number): Array<ZenEtaHistoryEntry> {
  return zenEtaHistory(
    {
      text: item.lastNote ?? item.text,
      createdAt: item.lastProgressAt ?? item.createdAt,
      // A waitUntil is the agent's own guess at when it answers.
      ...(item.waitUntil === null ? {} : { eta: item.waitUntil, etaKind: "estimate" as const }),
      earlier: (item.waitHistory ?? []).map((wait) => ({
        text: wait.note || item.text,
        at: wait.statedAt,
        eta: wait.eta,
        etaKind: "estimate" as const,
        endedAt: wait.replacedAt,
      })),
    },
    now,
  );
}

/** The eta history a row item opens: a status's statuses or an owed request's waits. */
export function zenRowEtaHistory(item: ZenRowItem, now: number): Array<ZenEtaHistoryEntry> {
  if (item.infoItem !== undefined) return zenEtaHistory(item.infoItem, now);
  if (item.openItem !== undefined) return zenOwedEtaHistory(item.openItem, now);
  return zenEtaHistory(
    {
      text: item.progress ?? item.text,
      createdAt: item.at,
      ...(item.eta === undefined ? {} : { eta: item.eta }),
      ...(item.etaKind === undefined ? {} : { etaKind: item.etaKind }),
    },
    now,
  );
}
