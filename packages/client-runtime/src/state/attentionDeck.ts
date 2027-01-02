import { scopedProjectKey } from "../environment/scoped.ts";
import { msg } from "gt-i18n";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import type { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as DateTime from "effect/DateTime";
import type { ThreadGuestMessage, ThreadGuestShare } from "@t3tools/contracts/guestShare";
import { reportMissingAttentionCardBody } from "../errorReporting.ts";
import type { EnvironmentThreadShell, EnvironmentThreadStructure } from "./models.ts";
import type { PendingThreadRequests } from "./threadRequests.ts";
import { effectiveSnoozed } from "./threadSettled.ts";

export interface AttentionCard extends ScopedThreadRef {
  readonly thread: EnvironmentThreadShell;
  readonly key: string;
  readonly title: string;
  readonly preview: string;
  readonly snoozed: boolean;
  readonly kind: "question" | "approval" | "input" | "result" | "plan" | "guest";
  readonly requestId: RuntimeRequestId | null;
  readonly reviewSource?: { readonly id: string; readonly questionId: string | undefined };
  readonly questionIndex: number;
  readonly guest?: { message: ThreadGuestMessage; name: string | null };
  readonly requests: PendingThreadRequests | null;
}

export interface AttentionDeck {
  readonly items: readonly AttentionCard[];
  readonly loading: boolean;
  readonly submitting?: boolean;
}

function plainPreviewText(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/(\*\*|__|~~)(.*?)\1/g, "$2")
    .replace(/(^|\s)\*([^*]+)\*(?=\s|$|[.,;:!?])/g, "$1$2")
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, "")
    .replace(/^[ \t]*(?:>|-|\*)[ \t]+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function attentionCardPreview(card: AttentionCard) {
  return plainPreviewText(card.preview);
}

export const cardKinds = {
  question: { label: msg("Question"), symbol: "questionmark.bubble" },
  approval: { label: msg("Approval"), symbol: "checkmark.shield" },
  result: { label: msg("Result"), symbol: "checkmark.circle" },
  input: { label: msg("Input"), symbol: "keyboard" },
  plan: { label: msg("Proposed plan"), symbol: "doc.text" },
  guest: { label: msg("Guest"), symbol: "person.crop.circle" },
} as const;

export function attentionCardLabel(card: AttentionCard) {
  const full = attentionCardPreview(card);
  const text =
    card.kind === "result"
      ? full.replace(/ \([0-9a-f]{7,40}(?: on [0-9a-f]{7,40})?\)\.?$/i, "")
      : full;
  const limit = 80;
  if (text.length <= limit) return text || card.title;
  const boundary = text.lastIndexOf(" ", limit);
  if (boundary > limit / 2) return text.slice(0, boundary) + "…";
  const prefix = Array.from(text.slice(0, limit * 2));
  return prefix.length <= limit ? text : prefix.slice(0, limit).join("") + "…";
}

export function attentionDeck(
  threads: readonly EnvironmentThreadShell[],
  read: (ref: ScopedThreadRef) => PendingThreadRequests | null,
  now: string,
  scope?: ScopedThreadRef,
  readGuest?: (
    ref: ScopedThreadRef,
  ) => Pick<ThreadGuestShare, "guestName" | "messages"> | null | undefined,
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
    if (
      !pending &&
      !thread.hasPendingUserInput &&
      !thread.pendingGuestMessageCount &&
      !thread.hasActionableProposedPlan &&
      thread.settledOverride === "settled"
    )
      continue;
    const requests = pending ? read({ environmentId, threadId }) : null;
    if (pending && !requests) loading = true;
    const snoozed = effectiveSnoozed(thread, { now });
    const add = (
      kind: AttentionCard["kind"],
      preview: string,
      details: Partial<Pick<AttentionCard, "requestId" | "questionIndex" | "guest">> & {
        questionId?: string;
      } = {},
    ) => {
      const { requestId = null, questionIndex = 0, questionId, guest } = details;
      const key = JSON.stringify([
        environmentId,
        threadId,
        kind,
        guest?.message.id ?? requestId ?? latestRun?.runId,
        questionId,
      ]);
      if (seen.has(key)) return;
      seen.add(key);
      const reviewSourceId =
        guest?.message.id ??
        requestId ??
        (kind === "input" || kind === "result"
          ? (source.attention?.sourceRunId ?? source.attention?.runId)
          : undefined) ??
        latestRun?.runId;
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
        ...(reviewSourceId ? { reviewSource: { id: reviewSourceId, questionId } } : {}),
        ...(guest ? { guest } : {}),
      });
    };
    for (const request of requests?.userInputs ?? []) {
      request.questions.forEach((question, index) =>
        add("question", question.question, {
          requestId: request.requestId,
          questionIndex: index,
          questionId: question.id,
        }),
      );
    }
    for (const approval of requests?.approvals ?? [])
      add("approval", approval.detail ?? approval.reason ?? approval.requestKind, {
        requestId: approval.requestId,
      });
    const preview = source.latestVisibleMessage?.text ?? thread.title;
    const waits = thread.pendingBackgroundTasks.filter((task) => task.needsUserAction);
    for (const task of waits)
      add("input", task.description ?? preview, { questionId: task.taskId });
    if (thread.pendingGuestMessageCount) {
      const share = readGuest?.({ environmentId, threadId });
      const messages = share?.messages.filter((message) => message.status === "pending") ?? [];
      if (messages.length < thread.pendingGuestMessageCount) loading = true;
      for (const message of messages)
        add("guest", message.text || message.attachments?.[0]?.name || thread.title, {
          guest: { message, name: share?.guestName ?? null },
        });
    }
    if (thread.hasActionableProposedPlan) add("plan", preview);
    if (thread.settledOverride === "settled") continue;
    // Failed prompts stay in thread recovery. Cards require a request or result for the user.
    if (source.attention && source.attention.runId === latestRun?.runId) {
      const carried = source.attention.sourceRunId !== latestRun.runId;
      const attentionPreview =
        source.attention.summary?.trim() || (carried ? thread.title : preview);
      if (source.attention.kind === "result") add("result", attentionPreview);
      if (
        source.attention.kind === "input" &&
        (latestRun.status === "completed" || (latestRun.status === "failed" && carried)) &&
        source.pendingRuntimeRequest?.kind !== "user_input" &&
        waits.length === 0 &&
        !thread.hasActionableProposedPlan
      )
        add("input", attentionPreview);
    }
  }
  return { items, loading };
}

// A shell summarizes just the first request, so the toolbar and the deck need the same data.
export function createAttentionDeckAtom(input: {
  readonly threadShellsAtom: Atom.Atom<readonly EnvironmentThreadShell[]>;
  readonly pendingRequestsAtom: (ref: ScopedThreadRef) => Atom.Atom<PendingThreadRequests | null>;
  readonly quietThreadAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadStructure | null>;
  readonly scope?: ScopedThreadRef | undefined;
  readonly filter?: AttentionDeckFilter | undefined;
}) {
  const environments =
    input.filter?.environmentIds == null ? null : new Set(input.filter.environmentIds);
  const projects = input.filter?.projectKeys == null ? null : new Set(input.filter.projectKeys);
  return Atom.make((get) => {
    const threads = get(input.threadShellsAtom);
    return attentionDeck(
      input.scope || (environments === null && projects === null)
        ? threads
        : threads.filter(
            (thread) =>
              (environments === null || environments.has(thread.environmentId)) &&
              (projects === null ||
                projects.has(
                  scopedProjectKey({
                    environmentId: thread.environmentId,
                    projectId: thread.projectId,
                  }),
                )),
          ),
      (ref) => get(input.pendingRequestsAtom(ref)),
      DateTime.formatIso(DateTime.nowUnsafe()),
      input.scope,
      (ref) => get(input.quietThreadAtom(ref))?.projection.thread.guestShare,
    );
  }).pipe(Atom.setIdleTTL(0), Atom.withLabel("attention-deck"));
}

export interface AttentionDeckFilter {
  readonly environmentIds?: readonly ScopedThreadRef["environmentId"][] | null | undefined;
  readonly projectKeys?: readonly string[] | null | undefined;
}

export function attentionDeckFilter(
  environmentIds: AttentionDeckFilter["environmentIds"],
  projectRefs: readonly ScopedProjectRef[] | null,
): AttentionDeckFilter | undefined {
  return environmentIds == null && projectRefs === null
    ? undefined
    : { environmentIds, projectKeys: projectRefs?.map(scopedProjectKey) };
}

export function createAttentionCountAtom(deckAtom: Atom.Atom<AttentionDeck>) {
  return Atom.make((get) => {
    const deck = get(deckAtom);
    return deck.loading ? null : attentionPage(deck, null, false).items.length;
  }).pipe(Atom.setIdleTTL(0));
}

export function createCardsAtoms(
  sources: Omit<Parameters<typeof createAttentionDeckAtom>[0], "scope" | "filter"> &
    Parameters<typeof createAttentionBodyAtom>[1],
) {
  const globalDeck = createAttentionDeckAtom(sources);
  return {
    cardsCountAtom: createAttentionCountAtom(globalDeck),
    cardReviewDeckAtom: globalDeck,
    cardsFilteredCountAtom: (filter: AttentionDeckFilter) =>
      createAttentionCountAtom(createAttentionDeckAtom({ ...sources, filter })),
    cardsDeckAtom: (scope?: ScopedThreadRef, filter?: AttentionDeckFilter) => {
      const source =
        scope || filter ? createAttentionDeckAtom({ ...sources, scope, filter }) : globalDeck;
      // Only an open deck needs to load answers missing from the sidebar summary.
      return Atom.make((get) => {
        const deck = get(source);
        const submitting = get(submittingCardAnswersAtom);
        const visible =
          submitting.size === 0
            ? deck.items
            : deck.items.filter(
                (card) => card.kind !== "question" || !submitting.has(cardRequestKey(card)),
              );
        const items = visible.map((card) => {
          if ((card.kind !== "result" && card.kind !== "input") || card.preview !== card.title)
            return card;
          const answer = completedAnswer(
            card,
            get(sources.visibleTurnItemsAtom(card)),
            get(sources.quietThreadAtom(card))?.projection.messages,
          );
          const preview = answer?.trim().split(/\n\s*\n/, 1)[0];
          return preview ? { ...card, preview } : card;
        });
        return { ...deck, items, submitting: visible.length !== deck.items.length };
      }).pipe(Atom.setIdleTTL(0));
    },
  };
}

export function attentionPage(
  deck: AttentionDeck,
  key: string | null,
  snoozed: boolean,
  previous?: AttentionDeck,
) {
  const items = deck.items.filter((item) => item.snoozed === snoozed);
  let index = items.findIndex((item) => item.key === key);
  // A single answer can retire a whole request. Follow the first surviving
  // successor, then fall back to the nearest surviving predecessor.
  if (index < 0 && key && previous) {
    const before = previous.items;
    const at = before.findIndex((item) => item.key === key);
    if (at >= 0) {
      const indices = new Map(items.map((item, i) => [item.key, i]));
      for (let i = at + 1; i < before.length && index < 0; i++)
        index = indices.get(before[i]!.key) ?? -1;
      for (let i = at - 1; i >= 0 && index < 0; i--) index = indices.get(before[i]!.key) ?? -1;
    }
  }
  index = Math.max(0, index);
  return {
    items,
    index,
    card: items[index] ?? null,
    snoozedCount: snoozed ? items.length : deck.items.length - items.length,
  };
}

export interface AttentionCardBody {
  readonly text: string;
  readonly status: "ready" | "loading" | "missing";
}

// A short shell preview may belong to a later receipt. Read just the selected run's answer,
// and distinguish loading vs genuinely missing bodies so blank cards never fail silently.
export function createAttentionBodyAtom(
  card: AttentionCard,
  details: {
    readonly quietThreadAtom: (
      ref: ScopedThreadRef,
    ) => Atom.Atom<EnvironmentThreadStructure | null>;
    readonly visibleTurnItemsAtom: (
      ref: ScopedThreadRef,
    ) => Atom.Atom<OrchestrationV2ThreadProjection["visibleTurnItems"]>;
  },
): Atom.Atom<AttentionCardBody> {
  if (card.kind !== "input" && card.kind !== "result") {
    return Atom.make<AttentionCardBody>({ text: card.preview, status: "ready" });
  }
  if (card.kind === "input") {
    if (card.thread.pendingBackgroundTasks.some((task) => task.needsUserAction)) {
      return Atom.make<AttentionCardBody>({ text: card.preview, status: "ready" });
    }
    const attention = card.thread.source.attention;
    const summary = attention?.kind === "input" ? attention.summary?.trim() : undefined;
    if (summary) return Atom.make<AttentionCardBody>({ text: summary, status: "ready" });
  }
  return Atom.make<AttentionCardBody>((get) => {
    const structure = get(details.quietThreadAtom(card));
    const messages = structure?.projection.messages;
    const items = get(details.visibleTurnItemsAtom(card));
    const resolved = completedAnswer(card, items, messages);
    if (resolved) return { text: resolved, status: "ready" };
    if (card.preview.trim().length > 0 && card.preview !== card.title) {
      return { text: card.preview, status: "ready" };
    }
    if (structure === null) return { text: "", status: "loading" };
    reportMissingAttentionCardBody({
      environmentId: card.environmentId,
      threadId: card.threadId,
      cardKey: card.key,
      cardKind: card.kind,
      hasSourceRunId:
        (card.thread.source.attention?.sourceRunId ?? card.thread.source.attention?.runId) !==
        undefined,
      messageCount: messages?.length ?? 0,
      visibleItemCount: items.length,
    });
    return { text: "", status: "missing" };
  }).pipe(Atom.setIdleTTL(0));
}

function completedAnswer(
  card: AttentionCard,
  items: OrchestrationV2ThreadProjection["visibleTurnItems"],
  messages?: OrchestrationV2ThreadProjection["messages"],
) {
  const attention = card.thread.source.attention;
  const runId = attention?.sourceRunId ?? attention?.runId;
  if (!runId) return null;
  const row = items.findLast(
    ({ item }) =>
      item.runId === runId &&
      item.type === "assistant_message" &&
      item.status === "completed" &&
      item.text.trim().length > 0,
  );
  if (row?.item.type === "assistant_message") return row.item.text;
  const message = messages?.findLast(
    (candidate) =>
      candidate.runId === runId &&
      candidate.role === "assistant" &&
      !candidate.streaming &&
      candidate.text.trim().length > 0,
  );
  return message ? message.text : null;
}

const submittingCardAnswersAtom = Atom.make(new Set<string>()).pipe(Atom.keepAlive);

function cardRequestKey(card: AttentionCard): string {
  return JSON.stringify([card.environmentId, card.threadId, card.requestId]);
}

export async function submitAttentionCardAnswer<Result>(
  registry: AtomRegistry.AtomRegistry,
  card: AttentionCard,
  submit: () => Promise<Result>,
): Promise<Result | undefined> {
  const key = cardRequestKey(card);
  const current = registry.get(submittingCardAnswersAtom);
  if (current.has(key)) return;
  registry.set(submittingCardAnswersAtom, new Set([...current, key]));
  try {
    return await submit();
  } finally {
    const remaining = new Set(registry.get(submittingCardAnswersAtom));
    remaining.delete(key);
    registry.set(submittingCardAnswersAtom, remaining);
  }
}
