import { canonicalJsonDigest } from "@t3tools/contracts/canonicalDigest";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import type {
  ThreadAttention,
  ThreadAttentionDeclaration,
  ThreadAttentionMove,
} from "@t3tools/contracts/orchestrationV2";
import { extractMarkdownLinkHrefs, parseMarkdownFileLink } from "@t3tools/shared/markdownLinks";
import * as DateTime from "effect/DateTime";
import { isDecisionQuestion } from "./decisionQuestion.ts";

// Silence about review is not evidence that a result is disposable. Match the entire
// receipt so a second sentence describing a change still reaches the user.
export const routineReceipt =
  /^(?:ok|acknowledged|no (?:new )?(?:action (?:taken|needed|required)|changes?|findings?)|(?:health )?checks? passed|all checks passed)[.!]?$/iu;

export function protectsReview(attention: ThreadAttention | undefined) {
  return attention?.kind === "input" || attention?.kind === "result" || attention?.kind === "maybe";
}

// Long enough that the thread the user is still reading does not move away under them.
const READ_RESULT_GRACE_MS = 60 * 60 * 1_000;

/**
 * When the latest turn's result counts as read, or null while it has to stay. Only an open the
 * server timed counts: a client's visit time is the thread's `updatedAt`, and a screen left open
 * moves it for results nobody looked at.
 */
export function resultReadDueAt(input: {
  readonly attention: ThreadAttention | undefined;
  readonly runId: string | null;
  readonly completedAt: DateTime.Utc | null | undefined;
  readonly lastVisitedAt: DateTime.Utc | null | undefined;
  readonly openedAt: number | undefined;
  readonly wokeAtMs: number;
  readonly text?: string | undefined;
}) {
  const { attention, completedAt, lastVisitedAt, openedAt, text = "" } = input;
  if (attention?.kind !== "result" || attention.runId !== input.runId) return null;
  // A result carried over a later receipt may hold an ask that only the earlier turn states.
  if ((attention.sourceRunId ?? attention.runId) !== attention.runId) return null;
  if (completedAt == null || lastVisitedAt == null || openedAt === undefined) return null;
  const completedMs = DateTime.toEpochMillis(completedAt);
  // Mark unread rewinds the visit to before the completion.
  if (DateTime.toEpochMillis(lastVisitedAt) < completedMs) return null;
  if (openedAt < completedMs || openedAt < input.wokeAtMs) return null;
  if (text.includes("?") || needsReview({ latestAssistantTextTail: text })) return null;
  return openedAt + READ_RESULT_GRACE_MS;
}

export function needsReview(thread: {
  readonly latestAssistantTextTail?: string | undefined;
  readonly hasReviewOutput?: boolean | undefined;
  readonly latestRunQuiet?: boolean | undefined;
}) {
  const reply = thread.latestAssistantTextTail ?? "";
  return (
    (thread.hasReviewOutput === true && thread.latestRunQuiet !== true) ||
    isDecisionQuestion(reply) ||
    /\?\s*[*_]*$|\b(?:for (?:your )?review|ready (?:for you|to (?:try|test|review|verify))|please (?:review|check|verify|try|test)|you (?:can|should|need to|must) (?:review|check|verify|try|test|approve|sign in)|your (?:input|approval|decision)|action required)\b/iu.test(
      reply.trim(),
    )
  );
}

const readyForReview =
  /\bis ready for (?:your )?(?:review|discussion)\b(?!\s+(?:if|once|when|after|pending|subject to)\b)/iu;
const verificationPending =
  /\b(?:validation|verification) (?:is )?(?:still )?pending\b|\b(?:is|remains) unverified\b/iu;

const negativeResult =
  /^no (?:[\p{L}\p{N}'’-]+\s+){1,6}(?:qualified|met (?:the |all )?(?:criteria|requirements))\./iu;

function hasMatchingNegativeResult(text: string, summary: string): boolean {
  const claimed = summary.match(negativeResult)?.[0];
  return (
    claimed !== undefined &&
    text
      .replace(/^[*_]+/u, "")
      .toLowerCase()
      .startsWith(claimed.toLowerCase())
  );
}

function hasLinkedReviewDeliverable(text: string, summary: string): boolean {
  return (
    (readyForReview.test(summary) || hasMatchingNegativeResult(text, summary)) &&
    !verificationPending.test(text) &&
    extractMarkdownLinkHrefs(text).some((href) => parseMarkdownFileLink(href)?.path.startsWith("/"))
  );
}

export const ATTENTION_TURN_CHANGED_MESSAGE =
  "The turn changed before its attention status could be recorded.";

export function decideThreadAttention(input: {
  readonly runId: RunId;
  readonly completedAtMs?: number;
  readonly human: boolean;
  readonly hasHumanParticipation?: boolean | undefined;
  readonly text: string;
  readonly hasOutput: boolean;
  readonly declaration?: typeof ThreadAttentionDeclaration.Type | undefined;
  readonly feedback?: { readonly move: ThreadAttentionMove; readonly pattern: string } | undefined;
  readonly previous?: ThreadAttention | undefined;
}): ThreadAttention {
  const { runId, human, previous } = input;
  // Preserve an explicit user move on this run; otherwise re-evaluate so stricter rules
  // clear stale carried input/result badges on the next sweep after an upgrade.
  if (previous?.runId === runId && input.feedback?.move.runId === runId) return previous;
  const text = input.text.trim();
  const vote = input.declaration?.runId === runId ? input.declaration.vote : undefined;
  const declaredSummary =
    input.declaration?.runId === runId ? input.declaration.summary?.trim() || undefined : undefined;
  const receipt = !text || routineReceipt.test(text);
  // Learn only identical short replies in this thread. A shared suffix on two long reports
  // is insufficient evidence, and a user visit is never training data.
  const pattern =
    text && text.length < 400 && !input.hasOutput
      ? canonicalJsonDigest([human, vote, text])
      : undefined;
  const current = (kind: ThreadAttention["kind"], summary?: string): ThreadAttention => ({
    runId,
    sourceRunId: runId,
    ...(input.completedAtMs === undefined ? {} : { sourceCompletedAtMs: input.completedAtMs }),
    kind,
    ...(pattern ? { pattern } : {}),
    ...(summary ? { summary } : {}),
  });

  // Explicit `nothing` declares the thread leaves nothing for the human now. It clears
  // earlier non-card input/result instead of carrying them forward across agent turns.
  if (vote === "nothing") {
    if (human && isDecisionQuestion(text)) return current("input");
    // An automated run's own declaration that nothing is left for the human is
    // final: a substantive receipt/report text must not resurrect it as maybe.
    if (!human) return current("routine");
    return current(receipt && previous?.kind !== "maybe" ? "routine" : "maybe");
  }

  // Input requires a structured ask (`summary`) or a real decision question in the text.
  if (vote === "input" && declaredSummary) return current("input", declaredSummary);
  if (isDecisionQuestion(text)) return current("input", declaredSummary);

  // An unvoted pure routine receipt preserves a prior structured ask on an automated turn.
  if (!human && vote === undefined && receipt && previous?.kind === "input" && previous.summary) {
    return { ...previous, runId };
  }

  const correction =
    pattern && input.feedback?.pattern === pattern ? input.feedback.move : undefined;
  if (correction) {
    return current(correction.to, correction.to === "result" ? declaredSummary : undefined);
  }

  if (vote === "result") {
    if (receipt) return current("maybe");
    if (human || input.hasOutput) return current("result", declaredSummary);
    // Automated/inter-agent turns without review output collapse into Maybe unless
    // the thread has human participation and the reply requests review or links a
    // deliverable whose declaration gives its readiness or a matching negative result.
    if (
      input.hasHumanParticipation !== false &&
      declaredSummary &&
      (needsReview({ latestAssistantTextTail: text }) ||
        hasLinkedReviewDeliverable(text, declaredSummary))
    ) {
      return current("result", declaredSummary);
    }
    return current("maybe");
  }

  if (human) {
    if (input.hasOutput || needsReview({ latestAssistantTextTail: text }) || text) {
      return current("result");
    }
  }

  // An unvoted automated receipt preserves a prior structured result.
  if (!human && vote === undefined && receipt && previous?.kind === "result" && previous.summary) {
    return { ...previous, runId };
  }

  // Unvoted automated turns (probes, relays) stay unclassified so the client collapses them.
  if (vote === undefined) return current("unclassified");
  return current("maybe");
}
