import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import type { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";
import * as DateTime from "effect/DateTime";
import type { EnvironmentThreadShell } from "./models.ts";
import type { PendingThreadRequests } from "./threadRequests.ts";
import { effectiveSnoozed } from "./threadSettled.ts";

export interface AttentionCard extends ScopedThreadRef {
  readonly thread: EnvironmentThreadShell;
  readonly key: string;
  readonly title: string;
  readonly preview: string;
  readonly snoozed: boolean;
  readonly kind: "question" | "approval" | "input" | "result" | "failure" | "plan" | "guest";
  readonly requestId: RuntimeRequestId | null;
  readonly questionIndex: number;
  readonly requests: PendingThreadRequests | null;
}

export interface AttentionDeck {
  readonly items: readonly AttentionCard[];
  readonly loading: boolean;
}

export function attentionDeck(
  threads: readonly EnvironmentThreadShell[],
  read: (ref: ScopedThreadRef) => PendingThreadRequests | null,
  now: string,
  scope?: ScopedThreadRef,
): AttentionDeck {
  const items: AttentionCard[] = [];
  const seen = new Set<string>();
  let loading = false;
  for (const thread of threads) {
    const { environmentId, id: threadId, latestRun, source } = thread;
    if (
      thread.archivedAt ||
      thread.deletedAt ||
      thread.handoff?.state === "departed" ||
      (scope && (environmentId !== scope.environmentId || threadId !== scope.threadId))
    )
      continue;
    // A turn asking for a reply also sets hasPendingUserInput without a runtime request.
    const pending =
      thread.hasPendingApprovals || source.pendingRuntimeRequest?.kind === "user_input";
    if (!pending && !thread.hasPendingUserInput && thread.settledOverride === "settled") continue;
    const requests = pending ? read({ environmentId, threadId }) : null;
    if (pending && !requests) loading = true;
    const snoozed = effectiveSnoozed(thread, { now });
    const add = (
      kind: AttentionCard["kind"],
      preview: string,
      requestId: RuntimeRequestId | null = null,
      questionIndex = 0,
      questionId?: string,
    ) => {
      const key = JSON.stringify([
        environmentId,
        threadId,
        kind,
        requestId ?? latestRun?.runId,
        questionId,
      ]);
      if (seen.has(key)) return;
      seen.add(key);
      items.push({
        key,
        kind,
        preview,
        thread,
        environmentId,
        threadId,
        title: thread.title,
        snoozed,
        requestId,
        questionIndex,
        requests,
      });
    };
    for (const request of requests?.userInputs ?? []) {
      request.questions.forEach((question, index) =>
        add("question", question.question, request.requestId, index, question.id),
      );
    }
    for (const approval of requests?.approvals ?? [])
      add(
        "approval",
        approval.detail ?? approval.reason ?? approval.requestKind,
        approval.requestId,
      );
    const preview = source.latestVisibleMessage?.text ?? thread.title;
    const waits = thread.pendingBackgroundTasks.filter((task) => task.needsUserAction);
    for (const task of waits) add("input", task.description ?? preview, null, 0, task.taskId);
    if (thread.pendingGuestMessageCount) add("guest", preview);
    if (thread.hasActionableProposedPlan) add("plan", preview);
    if (thread.settledOverride === "settled") continue;
    if (
      latestRun?.status === "failed" &&
      thread.runtime?.lastErrorClass !== "usage_limit" &&
      thread.runtime?.lastErrorClass !== "seat_unavailable"
    ) {
      add("failure", thread.runtime?.lastError ?? preview);
    } else if (source.attention && source.attention.runId === latestRun?.runId) {
      if (source.attention.kind === "result") add("result", preview);
      if (
        source.attention.kind === "input" &&
        latestRun.status === "completed" &&
        !pending &&
        waits.length === 0 &&
        !thread.hasActionableProposedPlan &&
        !thread.pendingGuestMessageCount
      )
        add("input", preview);
    }
  }
  return { items, loading };
}

// Subscribe only while the deck is mounted. A shell summarizes just the first request.
export function createAttentionDeckAtom(input: {
  readonly threadShellsAtom: Atom.Atom<readonly EnvironmentThreadShell[]>;
  readonly pendingRequestsAtom: (ref: ScopedThreadRef) => Atom.Atom<PendingThreadRequests | null>;
  readonly scope?: ScopedThreadRef;
}) {
  return Atom.make((get) =>
    attentionDeck(
      get(input.threadShellsAtom),
      (ref) => get(input.pendingRequestsAtom(ref)),
      DateTime.formatIso(DateTime.nowUnsafe()),
      input.scope,
    ),
  ).pipe(Atom.setIdleTTL(0), Atom.withLabel("attention-deck"));
}

export function attentionPage(
  deck: AttentionDeck,
  key: string | null,
  snoozed: boolean,
  previousIndex = 0,
) {
  const items = deck.items.filter((item) => item.snoozed === snoozed);
  const found = items.findIndex((item) => item.key === key);
  // A resolved card leaves its successor at the same position. Keep the current
  // question pinned by id when a different thread adds an earlier card.
  const index = found >= 0 ? found : Math.max(0, Math.min(previousIndex, items.length - 1));
  return {
    items,
    index,
    card: items[index] ?? null,
    snoozedCount: snoozed ? items.length : deck.items.length - items.length,
  };
}

// A short shell preview may belong to a later receipt. Read just the selected run's answer.
export function createAttentionTextAtom(
  card: AttentionCard,
  details: {
    readonly visibleTurnItemsAtom: (
      ref: ScopedThreadRef,
    ) => Atom.Atom<OrchestrationV2ThreadProjection["visibleTurnItems"]>;
  },
) {
  if (card.kind !== "input" && card.kind !== "result") return Atom.make(card.preview);
  if (
    card.kind === "input" &&
    card.thread.pendingBackgroundTasks.some((task) => task.needsUserAction)
  )
    return Atom.make(card.preview);
  const attention = card.thread.source.attention;
  const runId = attention?.sourceRunId ?? attention?.runId;
  return Atom.make((get) => {
    const row = get(details.visibleTurnItemsAtom(card)).findLast(
      ({ item }) =>
        item.runId === runId &&
        item.type === "assistant_message" &&
        item.status === "completed" &&
        item.text.trim().length > 0,
    );
    return row?.item.type === "assistant_message" ? row.item.text : card.preview;
  }).pipe(Atom.setIdleTTL(0));
}
