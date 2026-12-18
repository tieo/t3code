import type {
  EnvironmentId,
  OpenItemId,
  OrchestratorMcpOpenItem,
  RuntimeRequestId,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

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
  readonly source?: Pick<EnvironmentThreadShell["source"], "pendingRuntimeRequest"> &
    Partial<Pick<EnvironmentThreadShell["source"], "latestRunQuiet">>;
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
  const wroteAt = toSortableTimestamp(
    thread.latestUserAuthoredMessageAt ?? thread.latestUserMessageAt ?? undefined,
  );
  return askedAt !== null && wroteAt !== null && wroteAt > askedAt;
}

const KIND_RANK: Record<ZenItemKind, number> = { approval: 0, question: 0, openItem: 1, reply: 2 };

function rank(item: ZenItem): number {
  // A question the user talked past waits behind everything else.
  return item.repliedWithoutAnswer ? 3 : KIND_RANK[item.kind];
}

/**
 * Everything that waits on the user, across every environment, in the order Zen shows it:
 * approvals and questions oldest first, then the user's open requests, then replies to read,
 * then questions the user replied to without answering.
 */
export function deriveZenQueue(input: {
  readonly threads: ReadonlyArray<ZenQueueThread>;
  readonly openItems: ReadonlyArray<ZenOpenItem>;
  readonly now: string;
}): ZenItem[] {
  const items: ZenItem[] = [];
  const byThread = new Map<string, number>();
  const threads = new Map<string, ZenQueueThread>();
  for (const thread of input.threads) {
    threads.set(threadKeyOf(thread.environmentId, thread.id), thread);
    if (thread.archivedAt != null || thread.deletedAt != null) continue;
    if (effectiveSnoozed(thread, { now: input.now })) continue;
    const kind = kindOf(thread);
    if (kind === null) continue;
    const key = threadKeyOf(thread.environmentId, thread.id);
    byThread.set(key, items.length);
    items.push({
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
      const item = items[index]!;
      items[index] = { ...item, openItems: [...item.openItems, openItem] };
      continue;
    }
    items.push({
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
  return items.sort(
    (left, right) =>
      rank(left) - rank(right) || left.since - right.since || left.key.localeCompare(right.key),
  );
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
