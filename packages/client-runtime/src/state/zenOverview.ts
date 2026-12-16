import type {
  EnvironmentId,
  InfoItem,
  InfoItemEtaKind,
  InfoItemStep,
  OrchestrationV2PendingRuntimeRequestSummary,
  ProjectId,
  RuntimeRequestId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { hostFilterAdmits, isHostReachable, type HostFilterOption } from "./hostFilter.ts";
import type { ClientInfoItem, ClientTurnEnd } from "./infoItems.ts";
import { type EnvironmentThreadShell, threadRuntimeIsActive } from "./models.ts";
import { effectiveSnoozed } from "./threadSettled.ts";
import { hasUnseenCompletion } from "./threadStatus.ts";
import type { ZenOpenItem, ZenQueueThread } from "./zenQueue.ts";

export function zenSourceContent(text: string, item?: ClientInfoItem) {
  const images: Array<{ name: string; attachmentId: string | null }> = [];
  const words = text.replace(
    /\[Image: ([^\]\n]+?); ref=(image_[\w-]+)\]/g,
    (_, name: string, id: string) => {
      const matches = item?.sourceImages?.filter((image) => image.contextId === id);
      images.push({ name, attachmentId: matches?.length === 1 ? matches[0]!.attachmentId : null });
      return name;
    },
  );
  return { words, images };
}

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
  /** What a row may answer in place, read from the thread's shell. */
  readonly inlineAnswer?: OrchestrationV2PendingRuntimeRequestSummary["inlineAnswer"];
  readonly infoItem?: ClientInfoItem;
  readonly openItem?: ZenOpenItem;
  readonly sourceText?: string;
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
  /** The subagent that holds the item, when it is not the row's session itself. */
  readonly subagent?: { readonly thread: ScopedThreadRef; readonly title: string | null };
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
  readonly history?: readonly ZenRowItem[];
  /** The types of the row's other items, in the order they rank. */
  readonly marks: ReadonlyArray<ZenItemType>;
  /** Every item of the row, the top one first. */
  readonly items: ReadonlyArray<ZenRowItem>;
  readonly activity: ZenRowActivity;
  /** A snoozed session shows here only while its agent is blocked on the user. */
  readonly snoozed: boolean;
  /** The session was archived or deleted while it still owes the user: its requests stay. */
  readonly sessionEnded: "archived" | "deleted" | null;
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
    ...(request?.inlineAnswer === undefined ? {} : { inlineAnswer: request.inlineAnswer }),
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

/** An approval, question or live sign-in: the agent waits in its turn until the user answers. */
const blocksAgent = (item: ZenRowItem) =>
  item.open &&
  (item.type === "approval" ||
    item.type === "question" ||
    (item.type === "secret" && item.infoItem === undefined));

function sectionOf(top: ZenRowItem | null, activity: ZenRowActivity, snoozed: boolean) {
  if (snoozed && (top === null || !blocksAgent(top))) return "quiet";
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
 * need: something waits on the user. res: a result not seen yet. owed: the user's open requests.
 * run: a status with an eta, or a turn at work. quiet: the rest, and a snoozed session unless its
 * agent is blocked on the user.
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
  const known = new Map(
    input.threads.map((thread) => [threadKey(thread.environmentId, thread.id), thread]),
  );
  const ended = new Map<string, "archived" | "deleted">();
  const rowItems = new Map<string, { thread: ScopedThreadRef; items: ZenRowItem[] }>();
  /** A subagent's work reaches the user through the top-level session that started it. */
  const ownerOf = (thread: ScopedThreadRef) => {
    let current = known.get(threadKey(thread.environmentId, thread.threadId));
    const seen = new Set<string>();
    while (
      current !== undefined &&
      current.lineage.relationshipToParent === "subagent" &&
      current.lineage.parentThreadId != null &&
      !seen.has(current.id)
    ) {
      seen.add(current.id);
      const parentId = current.lineage.parentThreadId;
      const parent = known.get(threadKey(thread.environmentId, parentId));
      if (parent === undefined) return { environmentId: thread.environmentId, threadId: parentId };
      current = parent;
    }
    return current === undefined
      ? thread
      : { environmentId: current.environmentId, threadId: current.id };
  };
  const add = (holder: ScopedThreadRef, item: ZenRowItem, keepWhenEnded = false) => {
    const thread = ownerOf(holder);
    const key = threadKey(thread.environmentId, thread.threadId);
    if (ended.has(key) && !keepWhenEnded) return;
    const entry = rowItems.get(key) ?? { thread, items: [] };
    entry.items.push(
      thread.threadId === holder.threadId
        ? item
        : {
            ...item,
            subagent: {
              thread: holder,
              title: known.get(threadKey(holder.environmentId, holder.threadId))?.title ?? null,
            },
          },
    );
    rowItems.set(key, entry);
  };

  for (const thread of input.threads) {
    const key = threadKey(thread.environmentId, thread.id);
    if (thread.lineage.relationshipToParent === "subagent") continue;
    if (thread.archivedAt != null || thread.deletedAt != null) {
      ended.set(key, thread.deletedAt != null ? "deleted" : "archived");
      threads.set(key, thread);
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
  const sources = new Map(
    input.openItems.map((item) => [JSON.stringify([item.environmentId, item.itemId]), item.text]),
  );
  for (const item of input.infoItems) {
    // A tracking link or an inferred turn summary alone says nothing about relevance.
    if (
      (item.kind === "result" || item.kind === "failure") &&
      item.zenContext === undefined &&
      item.threadId !== null
    )
      continue;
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
    if (item.state === "done" && !(item.kind === "decide" && item.answer !== undefined)) continue;
    const sourceText =
      item.zenContext ??
      (item.about === undefined
        ? undefined
        : sources.get(JSON.stringify([item.environmentId, item.about])));
    const report = fromInfo(item, now);
    add(
      { environmentId: item.environmentId, threadId: item.threadId },
      sourceText === undefined ? report : { ...report, sourceText },
    );
  }
  // What a session still owes stays after it is archived or deleted, so no request vanishes.
  for (const item of input.openItems) {
    add(
      { environmentId: item.environmentId, threadId: item.blockedOnThreadId ?? item.askerThreadId },
      fromOpenItem(item, now),
      true,
    );
  }
  const turnEnds = new Map(
    input.turnEnds.map((end) => [threadKey(end.environmentId, end.threadId), end]),
  );

  const sections = new Map<ZenSectionId, ZenOverviewRow[]>(ZEN_SECTION_ORDER.map((id) => [id, []]));
  for (const [key, entry] of rowItems) {
    const thread = threads.get(key);
    const history = entry.items.filter((item) => item.tick === "answered").sort(byNewest);
    const items = entry.items.filter((item) => item.tick !== "answered").sort(compareItems);
    const top = items[0] ?? null;
    const sessionEnded = ended.get(key) ?? null;
    const activity = sessionEnded === null ? activityOf(thread) : activityOf(undefined);
    const snoozed =
      sessionEnded === null && thread !== undefined && effectiveSnoozed(thread, { now: input.now });
    const section = sectionOf(top, activity, snoozed);
    sections.get(section)!.push({
      key,
      thread: entry.thread,
      title: thread?.title ?? top?.subagent?.title ?? null,
      projectId: thread?.projectId ?? null,
      section,
      top,
      ...(history.length ? { history } : {}),
      marks: items.slice(1).map((item) => item.type),
      items,
      activity,
      snoozed,
      sessionEnded,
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

function sameItem(left: ZenRowItem, right: ZenRowItem): boolean {
  return (
    left.key === right.key &&
    left.type === right.type &&
    left.text === right.text &&
    left.at === right.at &&
    left.tick === right.tick &&
    left.open === right.open &&
    left.url === right.url &&
    left.step === right.step &&
    left.requestId === right.requestId &&
    JSON.stringify(left.inlineAnswer) === JSON.stringify(right.inlineAnswer) &&
    left.eta === right.eta &&
    left.etaKind === right.etaKind &&
    left.overdueMinutes === right.overdueMinutes &&
    left.seenAt === right.seenAt &&
    left.progress === right.progress &&
    left.owedMinutes === right.owedMinutes &&
    left.stale === right.stale &&
    left.subagent?.thread.threadId === right.subagent?.thread.threadId &&
    left.subagent?.title === right.subagent?.title &&
    (left.options ?? []).join("\n") === (right.options ?? []).join("\n") &&
    left.sourceText === right.sourceText &&
    JSON.stringify(left.infoItem?.sourceImages) === JSON.stringify(right.infoItem?.sourceImages) &&
    left.infoItem?.about === right.infoItem?.about &&
    left.infoItem?.answer === right.infoItem?.answer &&
    JSON.stringify(left.infoItem?.earlier) === JSON.stringify(right.infoItem?.earlier) &&
    (left.infoItem?.etaHistory?.length ?? 0) === (right.infoItem?.etaHistory?.length ?? 0) &&
    left.openItem?.lastProgressAt === right.openItem?.lastProgressAt &&
    (left.openItem?.waitHistory?.length ?? 0) === (right.openItem?.waitHistory?.length ?? 0)
  );
}

function sameRow(left: ZenOverviewRow, right: ZenOverviewRow): boolean {
  return (
    left.key === right.key &&
    left.section === right.section &&
    left.title === right.title &&
    left.projectId === right.projectId &&
    left.snoozed === right.snoozed &&
    left.sessionEnded === right.sessionEnded &&
    left.activity.kind === right.activity.kind &&
    left.activity.since === right.activity.since &&
    left.turnEnd?.endedAt === right.turnEnd?.endedAt &&
    left.turnEnd?.lastMessage === right.turnEnd?.lastMessage &&
    left.marks.join() === right.marks.join() &&
    left.history?.length === right.history?.length &&
    (left.history ?? []).every((item, i) => sameItem(item, right.history![i]!)) &&
    left.items.length === right.items.length &&
    left.items.every((item, index) => sameItem(item, right.items[index]!))
  );
}

/**
 * The next overview with every row that did not change kept as the same object, and the whole
 * overview kept when nothing changed, so an event of one session re-renders one row.
 */
export function stabilizeZenOverview(previous: ZenOverview | null, next: ZenOverview): ZenOverview {
  if (previous === null) return next;
  const rows = new Map(
    previous.sections.flatMap((section) => section.rows.map((row) => [row.key, row] as const)),
  );
  let changed = previous.start !== next.start;
  const sections = next.sections.map((section, index) => {
    const before = previous.sections[index];
    const kept = section.rows.map((row) => {
      const old = rows.get(row.key);
      return old !== undefined && sameRow(old, row) ? old : row;
    });
    const same =
      before !== undefined &&
      before.id === section.id &&
      before.rows.length === kept.length &&
      before.rows.every((row, rowIndex) => row === kept[rowIndex]);
    if (!same) changed = true;
    return same ? before : { ...section, rows: kept };
  });
  const sameLimits =
    previous.limits.length === next.limits.length &&
    previous.limits.every(
      (limit, index) =>
        limit.key === next.limits[index]!.key &&
        limit.eta === next.limits[index]!.eta &&
        limit.provider === next.limits[index]!.provider,
    );
  const sameGlobal =
    previous.global.length === next.global.length &&
    previous.global.every(
      (item, index) =>
        item.itemId === next.global[index]!.itemId && item.state === next.global[index]!.state,
    );
  if (!changed && sameLimits && sameGlobal) return previous;
  return {
    sections,
    limits: sameLimits ? previous.limits : next.limits,
    global: sameGlobal ? previous.global : next.global,
    start: next.start,
  };
}

type ZenOverviewInput = Parameters<typeof deriveZenOverview>[0] & {
  /** The hosts the host filter shows; empty shows every host. */
  readonly shown: ReadonlyArray<EnvironmentId>;
};

/** The overview of the shown hosts only; the same object when every row is on a shown host. */
function zenOverviewForHosts(
  overview: ZenOverview,
  shown: ReadonlyArray<EnvironmentId>,
): ZenOverview {
  const admits = (environmentId: EnvironmentId) => hostFilterAdmits(shown, environmentId);
  if (
    overview.sections.every((section) =>
      section.rows.every((row) => admits(row.thread.environmentId)),
    ) &&
    overview.limits.every((limit) => admits(limit.environmentId)) &&
    overview.global.every((item) => admits(item.environmentId))
  ) {
    return overview;
  }
  const sections = overview.sections.map((section) => ({
    ...section,
    rows: section.rows.filter((row) => admits(row.thread.environmentId)),
  }));
  return {
    sections,
    limits: overview.limits.filter((limit) => admits(limit.environmentId)),
    global: overview.global.filter((item) => admits(item.environmentId)),
    start: sections
      .filter((section) => section.id === "need" || section.id === "res")
      .reduce((count, section) => count + section.rows.length, 0),
  };
}

/**
 * Derives the overview once per change of its inputs (each compared by identity, the shown hosts
 * by value) and keeps what did not change as the same objects. Every reader of one client shares
 * one deriver, so a badge and the overview never derive it twice.
 */
export function createZenOverviewDeriver(): (input: ZenOverviewInput) => ZenOverview {
  let derived: {
    readonly input: ZenOverviewInput;
    readonly overview: ZenOverview;
  } | null = null;
  let narrowed: {
    readonly from: ZenOverview;
    readonly shown: string;
    readonly overview: ZenOverview;
  } | null = null;
  return (input) => {
    if (
      derived === null ||
      derived.input.threads !== input.threads ||
      derived.input.openItems !== input.openItems ||
      derived.input.infoItems !== input.infoItems ||
      derived.input.turnEnds !== input.turnEnds ||
      derived.input.now !== input.now
    ) {
      derived = {
        input,
        overview: stabilizeZenOverview(derived?.overview ?? null, deriveZenOverview(input)),
      };
    }
    const shown = input.shown.join("\n");
    if (narrowed === null || narrowed.from !== derived.overview || narrowed.shown !== shown) {
      const overview = zenOverviewForHosts(derived.overview, input.shown);
      narrowed = {
        from: derived.overview,
        shown,
        overview:
          narrowed !== null && overview !== derived.overview
            ? stabilizeZenOverview(narrowed.overview, overview)
            : overview,
      };
    }
    return narrowed.overview;
  };
}

/**
 * Hosts the overview shows whose sessions it cannot know now, in the host list's order: their
 * items have not loaded, or the host cannot be reached. A hidden host is never listed.
 */
export function zenUnknownHosts(input: {
  readonly notLoaded: ReadonlyArray<EnvironmentId>;
  readonly options: ReadonlyArray<HostFilterOption>;
  readonly shown: ReadonlyArray<EnvironmentId>;
}): ReadonlyArray<EnvironmentId> {
  const notLoaded = new Set(input.notLoaded);
  const listed = new Set(input.options.map((option) => option.environmentId));
  return [
    ...input.options
      .filter(
        (option) => notLoaded.has(option.environmentId) || !isHostReachable(option.connectionState),
      )
      .map((option) => option.environmentId),
    ...input.notLoaded.filter((id) => !listed.has(id)),
  ].filter((id) => hostFilterAdmits(input.shown, id));
}

/** Outstanding decisions and actions for this thread, oldest first. */
export function zenThreadPins(input: {
  readonly items: ReadonlyArray<ClientInfoItem>;
  readonly thread: ScopedThreadRef;
  readonly now: string;
}): ReadonlyArray<ZenRowItem> {
  const now = Date.parse(input.now);
  return input.items
    .filter(
      (item) =>
        item.environmentId === input.thread.environmentId &&
        item.threadId === input.thread.threadId &&
        item.state !== "done" &&
        (item.kind === "decide" || item.kind === "act"),
    )
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
    .map((item) => fromInfo(item, now));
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

export interface ZenPinPage {
  readonly item: ZenRowItem;
  /** Position of `item` in the pins, 0-based. */
  readonly index: number;
  readonly total: number;
}

/**
 * The one pin a thread's dock shows. The user's pick (`selectedKey`) stays while it is pinned,
 * so a new arrival never takes the card from under their thumb. Once it is gone (answered,
 * dismissed) the pin that now sits at its old place shows, which is the next one; past the end
 * the last one shows.
 */
export function zenPinPage(
  pins: ReadonlyArray<ZenRowItem>,
  selected: { readonly key: string | null; readonly index: number },
): ZenPinPage | null {
  if (pins.length === 0) return null;
  const kept = selected.key === null ? -1 : pins.findIndex((item) => item.key === selected.key);
  const index = kept >= 0 ? kept : Math.min(Math.max(selected.index, 0), pins.length - 1);
  return { item: pins[index]!, index, total: pins.length };
}

/** The pin `delta` places from `page`, or null at either end. */
export function zenPinStep(
  pins: ReadonlyArray<ZenRowItem>,
  page: ZenPinPage,
  delta: number,
): ZenRowItem | null {
  return pins[page.index + delta] ?? null;
}

export function zenActionCount(sections: ZenOverview["sections"], later: ReadonlySet<string>) {
  let count = 0;
  for (const section of sections) {
    for (const row of section.rows) {
      for (const item of row.items) {
        if (
          item.open &&
          !later.has(item.key) &&
          sectionOf(item, row.activity, row.snoozed) === "need"
        )
          count++;
      }
    }
  }
  return count;
}

/** One focus target per report or request, even when several share a session. */
export function zenTopics(
  sections: ZenOverview["sections"],
  options?: { history: boolean },
): ZenOverviewRow[] {
  const topics: ZenOverviewRow[] = sections.flatMap(({ rows }) =>
    rows.flatMap((row) => {
      return row.items
        .filter((top) => top.open || top.type === "result" || top.type === "failure")
        .map((top) => ({
          ...row,
          key: top.key,
          top,
          marks: [],
          section: top === row.top ? row.section : sectionOf(top, row.activity, row.snoozed),
        }));
    }),
  );
  if (options?.history) {
    for (const { rows } of sections) {
      for (const row of rows) {
        for (const top of row.history ?? []) {
          topics.push({ ...row, key: "history:" + top.key, top, marks: [], section: "quiet" });
        }
      }
    }
  }
  return topics.sort(
    (a, b) =>
      ZEN_SECTION_ORDER.indexOf(a.section) - ZEN_SECTION_ORDER.indexOf(b.section) ||
      compareRows(a.section)(a, b),
  );
}

export interface ZenCursor {
  readonly key: string | null;
  readonly later: readonly string[];
}

export function zenFocus(topics: readonly ZenOverviewRow[], cursor: ZenCursor) {
  const selected = topics.find((row) => row.key === cursor.key);
  if (selected) return selected;
  const deferred = new Set(cursor.later);
  return (
    topics.find(
      (row) => !deferred.has(row.key) && (row.section === "need" || row.section === "res"),
    ) ?? null
  );
}

export function zenDeck(
  topics: readonly ZenOverviewRow[],
  current: ZenOverviewRow,
  deferred: ReadonlySet<string>,
) {
  const reviewing = current.top?.tick === "answered";
  return topics.filter(
    (row) =>
      row.key === current.key ||
      (!deferred.has(row.key) &&
        (row.top?.tick === "answered") === reviewing &&
        (row.section === current.section ||
          (["need", "res"].includes(current.section) && ["need", "res"].includes(row.section)))),
  );
}

export function zenMove(
  topics: readonly ZenOverviewRow[],
  cursor: ZenCursor,
  action: "next" | "previous" | "later" | "undo" | "resume",
): ZenCursor {
  const current = zenFocus(topics, cursor);
  if (action === "undo") {
    const key = cursor.later.findLast((id) => topics.some((row) => row.key === id));
    return key === undefined ? cursor : { key, later: cursor.later.filter((id) => id !== key) };
  }
  if (!current) return cursor;
  if (action === "resume")
    return { key: current.key, later: cursor.later.filter((id) => id !== current.key) };
  const deferred = new Set(cursor.later);
  const deck = zenDeck(topics, current, deferred);
  const next =
    deck[(deck.indexOf(current) + (action === "previous" ? -1 : 1) + deck.length) % deck.length]!;
  if (action === "later") deferred.add(current.key);
  return { key: action === "later" && next === current ? null : next.key, later: [...deferred] };
}

type AgendaSelection =
  | "all"
  | "project"
  | "thread"
  | Pick<EnvironmentThreadShell, "environmentId" | "projectId">;
interface ZenReading {
  readonly agendaScope?: AgendaSelection;
  readonly agendaHost?: EnvironmentId | null;
  readonly agendaDigest?: boolean;
  readonly replies?: Readonly<Record<string, string>>;
  readonly delivery?: Readonly<Record<string, { option: string; state: "unconfirmed" | "failed" }>>;
  readonly viewed?: readonly string[];
  readonly cursor: ZenCursor;
  readonly choices: Readonly<Record<string, string>>;
}

/** Native list cells are recycled. Keep drafts by topic outside the cell, with writes in order. */
export function createZenReadingStore(
  read: () => Promise<string | null | undefined>,
  write: (value: string) => Promise<unknown>,
) {
  let value: ZenReading = { cursor: { key: null, later: [] }, choices: {} };
  const subscribers = new Set<() => void>();
  const notify = () => {
    for (const listener of subscribers) listener();
  };
  let writes: Promise<void> | undefined;
  const early: ((previous: ZenReading) => ZenReading)[] = [];
  let loaded = false;
  const report = (error: unknown) =>
    Effect.runSync(Effect.logError("Could not persist Zen reading state", error));
  const load = () =>
    (writes ??= read()
      .then((raw) => {
        if (!raw) return;
        const saved = JSON.parse(raw) as ZenReading;
        if (
          !Array.isArray(saved.cursor.later) ||
          !saved.cursor.later.every((key) => typeof key === "string") ||
          (saved.viewed !== undefined && !Array.isArray(saved.viewed)) ||
          !saved.choices
        )
          throw new Error("Invalid Zen cursor");
        value = early.reduce((previous, update) => update(previous), saved);
        notify();
      })
      .catch(report)
      .finally(() => {
        loaded = true;
        early.length = 0;
      }));
  function change(update: (previous: ZenReading) => ZenReading) {
    const before = load();
    if (!loaded) early.push(update);
    value = update(value);
    notify();
    writes = before
      .then(async () => {
        await write(JSON.stringify(value));
      })
      .catch(report);
  }
  return {
    subscribe(listener: () => void) {
      subscribers.add(listener);
      void load();
      return () => {
        subscribers.delete(listener);
      };
    },
    snapshot: () => value,
    setAgendaHost: (agendaHost: EnvironmentId | null) =>
      change((state) => ({ ...state, agendaHost })),
    setAgendaDigest: (agendaDigest: boolean) => change((state) => ({ ...state, agendaDigest })),
    setAgendaScope: (agendaScope: AgendaSelection) =>
      change((state) => ({ ...state, agendaScope })),
    reply: (key: string, text: string) =>
      change((state) => {
        const replies = { ...state.replies };
        if (text === "") delete replies[key];
        else replies[key] = text;
        return { ...state, replies };
      }),
    move: (cursor: ZenCursor) => change((state) => ({ ...state, cursor })),
    viewed: (key: string) =>
      change((state) => ({
        ...state,
        viewed: [...(state.viewed ?? []).filter((id) => id !== key).slice(-499), key],
      })),
    recordDelivery: (key: string, option: string, state: "unconfirmed" | "failed" | "sent") =>
      change((previous) => {
        const delivery = { ...previous.delivery };
        if (state === "sent") delete delivery[key];
        else delivery[key] = { option, state };
        const choices = { ...previous.choices };
        if (state === "sent" && choices[key] === option) delete choices[key];
        return { ...previous, delivery, choices };
      }),
    choose: (key: string, option: string | null) =>
      change((state) => {
        const choices = { ...state.choices };
        if (option === null) delete choices[key];
        else choices[key] = option;
        return { ...state, choices };
      }),
  };
}

export function zenContext(row: ZenOverviewRow) {
  const top = row.top;
  if (!top || top.type === "secret") return [];
  const about = top.infoItem?.about ?? top.openItem?.itemId;
  const related =
    about === undefined
      ? []
      : [...row.items, ...(row.history ?? [])]
          .filter(
            (item) =>
              item.key !== top.key && item.type !== "secret" && item.infoItem?.about === about,
          )
          .map((item) => ({ key: item.key, text: item.text, answer: item.infoItem?.answer }));
  return [
    ...related,
    ...(top.infoItem?.earlier ?? [])
      .filter((item) => item.kind !== "secret")
      .map((item, index) => ({
        key: top.key + ":" + item.at + ":" + index,
        text: item.text,
        answer: undefined,
      })),
  ];
}

export function zenNarration(row: ZenOverviewRow): string[] {
  const item = row.top;
  if (!item || item.type === "secret") return [];
  const about = item.infoItem?.about;
  const request =
    item.sourceText ??
    (about === undefined
      ? undefined
      : row.items.find((candidate) => candidate.openItem?.itemId === about)?.text);
  if (item.infoItem?.answer !== undefined)
    return [request, item.text, item.infoItem.answer].filter((line): line is string =>
      Boolean(line),
    );
  const options =
    item.inlineAnswer?.kind === "pick"
      ? item.inlineAnswer.options.map((option) => option.label)
      : (item.options ?? []);
  return [request, item.text, item.progress, ...options].filter((line): line is string =>
    Boolean(line),
  );
}

export function zenTranscript(row: ZenOverviewRow) {
  const passages: Array<{ start: number; text: string }> = [];
  let markdown = "";
  for (const text of zenNarration(row)) {
    if (markdown) markdown += "\n\n";
    passages.push({ start: markdown.length, text });
    markdown += text;
  }
  return { markdown, passages, responseAt: row.top?.sourceText ? passages[1]?.start : undefined };
}

export function zenTopicSections(
  topics: readonly ZenOverviewRow[],
  cursor: ZenCursor,
  focus: ZenOverviewRow | null,
) {
  const later = new Set(cursor.later);
  const sections: Array<{ id: ZenSectionId | "later" | "history"; rows: ZenOverviewRow[] }> =
    ZEN_SECTION_ORDER.map((id) => ({ id, rows: [] }));
  sections.push({ id: "later", rows: [] }, { id: "history", rows: [] });
  for (const topic of focus ? [focus] : topics) {
    const section =
      topic.top?.tick === "answered" ? "history" : later.has(topic.key) ? "later" : topic.section;
    sections.find((candidate) => candidate.id === section)!.rows.push(topic);
  }
  return sections.filter((section) => section.rows.length > 0);
}
