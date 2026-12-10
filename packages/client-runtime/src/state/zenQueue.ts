import type {
  EnvironmentId,
  OpenItemId,
  OrchestratorMcpOpenItem,
  RuntimeRequestId,
  ScopedThreadRef,
  ThreadDigest,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import type { ClientInfoItem } from "./infoItems.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { effectiveSnoozed } from "./threadSettled.ts";
import { toSortableTimestamp } from "./threadSort.ts";
import { hasUnseenCompletion } from "./threadStatus.ts";

/** What an item asks of the user: answer a request, read a reply, or follow a request of theirs. */
export type ZenItemKind = "approval" | "question" | "reply" | "openItem";

/** A request the user made that a thread still owes an answer on. */
export interface ZenOpenItem {
  readonly environmentId: EnvironmentId;
  readonly itemId: OpenItemId;
  readonly text: string;
  readonly askerThreadId: ThreadId;
  readonly blockedOnThreadId: ThreadId | null;
  readonly createdAt: string;
  readonly lastProgressAt: string | null;
  readonly lastNote: string | null;
  readonly waitUntil: string | null;
  readonly waitingFor: string | null;
  /** Earlier waits a later progress replaced or cleared, newest first. */
  readonly waitHistory?: OrchestratorMcpOpenItem["waitHistory"];
}

/** An open item from the server's live list, as Zen holds it. */
export const zenOpenItemFromWire = (
  environmentId: EnvironmentId,
  item: OrchestratorMcpOpenItem,
): ZenOpenItem => ({
  environmentId,
  itemId: item.itemId,
  text: item.text,
  askerThreadId: item.askerThreadId,
  blockedOnThreadId: item.blockedOnThreadId,
  createdAt: item.createdAt,
  lastProgressAt: item.lastProgressAt,
  lastNote: item.lastNote,
  waitUntil: item.waitUntil ?? null,
  waitingFor: item.waitingFor ?? null,
  ...(item.waitHistory === undefined ? {} : { waitHistory: item.waitHistory }),
});

/**
 * How much an item matters, 1 first: it needs him (a request, a decision, a question or a todo in
 * the reply), it answers a message of his, or it carries a result or failure to read. What only
 * reports state has no rank and is left out of the queue.
 */
export type ZenRank = 1 | 2 | 3;

export interface ZenItem {
  /** Stable across queue changes, so the item in view stays in view while others come and go. */
  readonly key: string;
  readonly kind: ZenItemKind;
  /** The request the thread's shell shows, for a question or approval when the server names it. */
  readonly requestId: RuntimeRequestId | null;
  readonly thread: ScopedThreadRef;
  /** When the item started waiting, in epoch milliseconds. */
  readonly since: number;
  /** The user wrote in the thread after the question without answering it. */
  readonly repliedWithoutAnswer: boolean;
  /** The user's own requests this item is about, oldest first. */
  readonly openItems: ReadonlyArray<ZenOpenItem>;
  readonly rank: ZenRank;
  /**
   * The digest of the reply this item shows. Null when none has arrived or it belongs to an
   * earlier run; a card then shows the message's first line with an unknown mark.
   */
  readonly digest: ThreadDigest | null;
  /** Changes whenever the thread's waiting state does, so a step taken on the item can tell it landed. */
  readonly revision: string;
}

export type ZenQueueThread = Pick<
  EnvironmentThreadShell,
  | "environmentId"
  | "id"
  | "lineage"
  | "archivedAt"
  | "deletedAt"
  | "settledOverride"
  | "snoozedUntil"
  | "snoozeWakesOnRequest"
  | "snoozedAt"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingUserInputAt"
  | "pendingSubagentRequest"
  | "pendingGuestMessageCount"
  | "latestUserAuthoredMessageAt"
  | "latestUserMessageAt"
  | "lastVisitedAt"
  | "latestRun"
  | "runtime"
  | "updatedAt"
> & {
  readonly source?: Pick<EnvironmentThreadShell["source"], "pendingRuntimeRequest">;
};

const threadKeyOf = (environmentId: string, threadId: string) => `${environmentId}:${threadId}`;

const revisionOf = (thread: ZenQueueThread) =>
  JSON.stringify([
    thread.updatedAt,
    thread.snoozedUntil,
    thread.snoozeWakesOnRequest,
    thread.lastVisitedAt,
    thread.source?.pendingRuntimeRequest?.id ?? null,
    thread.pendingSubagentRequest ?? null,
    thread.pendingGuestMessageCount,
    thread.hasPendingApprovals,
    thread.hasPendingUserInput,
  ]);

function requestSince(thread: ZenQueueThread): number {
  const request = thread.source?.pendingRuntimeRequest;
  if (request != null) return DateTime.toEpochMillis(request.createdAt);
  return (
    toSortableTimestamp(thread.pendingUserInputAt ?? undefined) ??
    toSortableTimestamp(thread.updatedAt) ??
    0
  );
}

function kindOf(thread: ZenQueueThread): ZenItemKind | null {
  if (thread.hasPendingApprovals) return "approval";
  if (thread.hasPendingUserInput) return "question";
  // A subagent's finished turn is read by the thread that started it, not by the user.
  if (thread.lineage.relationshipToParent === "subagent") return null;
  if (thread.settledOverride === "settled") return null;
  return hasUnseenCompletion(thread) ? "reply" : null;
}

function repliedWithoutAnswer(thread: ZenQueueThread): boolean {
  if (!thread.hasPendingUserInput) return false;
  const askedAt = toSortableTimestamp(thread.pendingUserInputAt ?? undefined);
  // Null means he never typed in the thread; only a server that lacks the field falls back.
  const wroteAt = toSortableTimestamp(
    (thread.latestUserAuthoredMessageAt === undefined
      ? thread.latestUserMessageAt
      : thread.latestUserAuthoredMessageAt) ?? undefined,
  );
  return askedAt !== null && wroteAt !== null && wroteAt > askedAt;
}

type ItemDraft = Omit<ZenItem, "rank" | "digest">;

/** The parts of a reply's digest that decide where it ranks; pending, failed or stale ones have none. */
type DigestRank = ZenRank | "quiet";

function rankDigest(digest: ThreadDigest | null): DigestRank {
  // An unknown is never hidden: no digest, a pending one or a failed one ranks with the results.
  // A run held by a usage limit is paused and resumes by itself: no card, the board shows it quietly.
  if (digest?.runFailure?.kind === "usageLimit") return "quiet";
  if (digest === null || digest.status !== "ready") return 3;
  const kinds = new Set(digest.parts.map((part) => part.kind));
  if (kinds.has("question") || kinds.has("todo")) return 1;
  if (digest.parts.some((part) => part.answers !== null)) return 2;
  // Only state parts that are still working, with nothing for him to do, hold nothing he has to
  // take in: a finished one is news. An empty digest told nothing, never a quiet one.
  // The model's label alone never hides a card: a turn his own message started, or one whose
  // origin the digest does not say, is shown whatever the parts claim.
  const onlyQuietState =
    digest.startedByHim === false &&
    digest.parts.length > 0 &&
    digest.parts.every(
      (part) => part.kind === "state" && part.state === "working" && part.user_action === null,
    );
  return onlyQuietState ? "quiet" : 3;
}

/** The digest of the run an item shows; a digest of an earlier run is stale and left out. */
function digestOf(
  thread: ZenQueueThread | undefined,
  digest: ThreadDigest | undefined,
): ThreadDigest | null {
  if (digest === undefined) return null;
  const runId = thread?.latestRun?.runId;
  return runId !== undefined && runId !== null && runId !== digest.runId ? null : digest;
}

/** The order of the queue: the rank, then oldest first for what needs him, newest first below. */
function compareItems(left: ZenItem, right: ZenItem): number {
  // A question the user talked past waits behind everything else.
  const leftLast = left.repliedWithoutAnswer ? 1 : 0;
  const rightLast = right.repliedWithoutAnswer ? 1 : 0;
  return (
    leftLast - rightLast ||
    left.rank - right.rank ||
    (left.rank === 1 || leftLast === 1 ? left.since - right.since : right.since - left.since) ||
    left.key.localeCompare(right.key)
  );
}

/**
 * Everything that waits on the user, across machines, in Zen's order: rank 1 oldest first, ranks 2
 * and 3 newest first, a question he talked past last. `quiet` holds replies that only report
 * state, kept out of the queue for the board; `left` counts the queue.
 */
export function deriveZenQueueView(input: {
  readonly threads: ReadonlyArray<ZenQueueThread>;
  readonly openItems: ReadonlyArray<ZenOpenItem>;
  /** What agents told him; an open decide, act or secret puts its thread at rank 1. */
  readonly infoItems?: ReadonlyArray<
    Pick<ClientInfoItem, "environmentId" | "kind" | "state" | "threadId" | "about">
  >;
  /** The latest digest of each thread, keyed `environmentId:threadId`. */
  readonly digests?: ReadonlyMap<string, ThreadDigest>;
  readonly now: string;
}): { readonly items: ZenItem[]; readonly quiet: ZenItem[]; readonly left: number } {
  const drafts: ItemDraft[] = [];
  const byThread = new Map<string, number>();
  const threads = new Map<string, ZenQueueThread>();
  for (const thread of input.threads) {
    threads.set(threadKeyOf(thread.environmentId, thread.id), thread);
    if (thread.archivedAt != null || thread.deletedAt != null) continue;
    if (effectiveSnoozed(thread, { now: input.now })) continue;
    const kind = kindOf(thread);
    if (kind === null) continue;
    const key = threadKeyOf(thread.environmentId, thread.id);
    byThread.set(key, drafts.length);
    drafts.push({
      // A reply is named by its run, so Done on it never hides the thread's later replies. A
      // thread that asks keeps one key whatever it asks next; marks name the request answered.
      key:
        kind === "reply" ? `reply:${key}:${thread.latestRun?.completedAt ?? ""}` : `request:${key}`,
      kind,
      requestId:
        kind === "question" || kind === "approval"
          ? (thread.source?.pendingRuntimeRequest?.id ?? null)
          : null,
      thread: { environmentId: thread.environmentId, threadId: thread.id },
      since:
        kind === "reply"
          ? (toSortableTimestamp(thread.latestRun?.completedAt ?? undefined) ?? 0)
          : requestSince(thread),
      repliedWithoutAnswer: kind === "question" && repliedWithoutAnswer(thread),
      openItems: [],
      revision: revisionOf(thread),
    });
  }
  const openItems = [...input.openItems].sort(
    (left, right) =>
      (toSortableTimestamp(left.createdAt) ?? 0) - (toSortableTimestamp(right.createdAt) ?? 0),
  );
  for (const openItem of openItems) {
    const ownerId = openItem.blockedOnThreadId ?? openItem.askerThreadId;
    const key = threadKeyOf(openItem.environmentId, ownerId);
    const owner = threads.get(key);
    if (owner?.deletedAt != null) continue;
    // A snoozed owner keeps its requests out of view with it.
    if (owner !== undefined && effectiveSnoozed(owner, { now: input.now })) continue;
    const index = byThread.get(key);
    if (index !== undefined) {
      const item = drafts[index]!;
      drafts[index] = { ...item, openItems: [...item.openItems, openItem] };
      continue;
    }
    drafts.push({
      key: `open:${openItem.environmentId}:${openItem.itemId}`,
      kind: "openItem",
      requestId: null,
      thread: { environmentId: openItem.environmentId, threadId: ownerId },
      since: toSortableTimestamp(openItem.createdAt) ?? 0,
      repliedWithoutAnswer: false,
      openItems: [openItem],
      revision: JSON.stringify([
        openItem.lastProgressAt,
        owner === undefined ? null : revisionOf(owner),
      ]),
    });
  }

  const needsThreads = new Set<string>();
  const needsOpenItems = new Set<string>();
  const resultOpenItems = new Set<string>();
  for (const info of input.infoItems ?? []) {
    if (info.state === "done") continue;
    const open = info.kind === "decide" || info.kind === "act" || info.kind === "secret";
    if (open && info.threadId !== null) {
      needsThreads.add(threadKeyOf(info.environmentId, info.threadId));
    }
    if (info.about === undefined) continue;
    const about = `${info.environmentId}:${info.about}`;
    if (open) needsOpenItems.add(about);
    else if (info.kind === "result" || info.kind === "failure") resultOpenItems.add(about);
  }
  const aboutAny = (draft: ItemDraft, set: ReadonlySet<string>) =>
    draft.openItems.some((item) => set.has(`${item.environmentId}:${item.itemId}`));

  const items: ZenItem[] = [];
  const quiet: ZenItem[] = [];
  for (const draft of drafts) {
    const key = threadKeyOf(draft.thread.environmentId, draft.thread.threadId);
    const digest =
      draft.kind === "reply"
        ? digestOf(threads.get(key), input.digests?.get(key))
        : (input.digests?.get(key) ?? null);
    let rank: DigestRank;
    if (draft.kind === "approval" || draft.kind === "question") rank = 1;
    else if (needsThreads.has(key) || aboutAny(draft, needsOpenItems)) rank = 1;
    else if (draft.kind === "reply") rank = rankDigest(digest);
    // His own request is what he asked for, so it ranks with the answers to his messages.
    else rank = 2;
    // His own request is never hidden, and a result on it reads as news.
    if (rank !== 1 && aboutAny(draft, resultOpenItems)) rank = 2;
    if (rank === "quiet" && draft.openItems.length > 0) rank = 3;
    if (rank === "quiet") quiet.push({ ...draft, rank: 3, digest });
    else items.push({ ...draft, rank, digest });
  }
  items.sort(compareItems);
  return { items, quiet, left: items.length };
}

/** The queue alone; see `deriveZenQueueView`. */
export function deriveZenQueue(input: Parameters<typeof deriveZenQueueView>[0]): ZenItem[] {
  return deriveZenQueueView(input).items;
}

/** What one machine's open-request stream holds right now. */
export type ZenOpenItemsResult =
  | {
      readonly _tag: "loaded";
      readonly items: ReadonlyArray<ZenOpenItem>;
      /** False when the machine sent only part of its open requests. */
      readonly complete: boolean;
    }
  | { readonly _tag: "waiting" }
  | { readonly _tag: "failed" };

/**
 * Open requests across machines. A machine that is reconnecting keeps its last known requests, so
 * nothing on screen reads as answered elsewhere meanwhile. A connected machine whose stream has
 * not answered, or sent only part of its requests, is unknown: it never counts as having none.
 */
export function readZenOpenItems(input: {
  readonly machines: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly connected: boolean;
    readonly result: ZenOpenItemsResult;
  }>;
  readonly lastKnown: ReadonlyMap<EnvironmentId, ReadonlyArray<ZenOpenItem>>;
}) {
  const lastKnown = new Map<EnvironmentId, ReadonlyArray<ZenOpenItem>>();
  const unknown: EnvironmentId[] = [];
  const items: ZenOpenItem[] = [];
  for (const machine of input.machines) {
    const known =
      machine.result._tag === "loaded"
        ? machine.result.items
        : input.lastKnown.get(machine.environmentId);
    if (machine.connected && (machine.result._tag !== "loaded" || !machine.result.complete))
      unknown.push(machine.environmentId);
    if (known === undefined) continue;
    lastKnown.set(machine.environmentId, known);
    items.push(...known);
  }
  return { items, unknown, lastKnown };
}
