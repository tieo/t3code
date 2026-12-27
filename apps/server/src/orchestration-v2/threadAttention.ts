import { canonicalJsonDigest } from "@t3tools/contracts/canonicalDigest";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import type {
  ThreadAttention,
  ThreadAttentionDeclaration,
  ThreadAttentionMove,
} from "@t3tools/contracts/orchestrationV2";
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

export const ATTENTION_TURN_CHANGED_MESSAGE =
  "The turn changed before its attention status could be recorded.";

export function decideThreadAttention(input: {
  readonly runId: RunId;
  readonly completedAtMs?: number;
  readonly human: boolean;
  readonly text: string;
  readonly hasOutput: boolean;
  readonly declaration?: typeof ThreadAttentionDeclaration.Type | undefined;
  readonly feedback?: { readonly move: ThreadAttentionMove; readonly pattern: string } | undefined;
  readonly previous?: ThreadAttention | undefined;
}): ThreadAttention {
  const { runId, human, previous } = input;
  if (previous?.runId === runId) return previous;
  const text = input.text.trim();
  const vote = input.declaration?.runId === runId ? input.declaration.vote : undefined;
  const receipt = !text || routineReceipt.test(text);
  // Learn only identical short replies in this thread. A shared suffix on two long reports
  // is insufficient evidence, and a user visit is never training data.
  const pattern =
    text && text.length < 400 && !input.hasOutput
      ? canonicalJsonDigest([human, vote, text])
      : undefined;
  const current = (kind: ThreadAttention["kind"]): ThreadAttention => ({
    runId,
    sourceRunId: runId,
    ...(input.completedAtMs === undefined ? {} : { sourceCompletedAtMs: input.completedAtMs }),
    kind,
    ...(pattern ? { pattern } : {}),
  });
  if (isDecisionQuestion(text) || vote === "input") return current("input");
  // A later automated receipt cannot acknowledge the user's earlier request or result.
  if (!human && previous?.kind === "input") return { ...previous, runId };
  const correction =
    pattern && input.feedback?.pattern === pattern ? input.feedback.move : undefined;
  if (input.hasOutput || (!correction && needsReview({ latestAssistantTextTail: text })))
    return current("result");
  if (!human && previous?.kind === "result" && (vote !== "result" || receipt))
    return { ...previous, runId };
  if (correction) return current(correction.to);
  if (vote === "result") return current(receipt ? "maybe" : "result");
  // A pre-upgrade turn or a missing provider call expresses no disagreement. Preserve
  // its place without giving an automatic receipt a new Done badge.
  if (vote === undefined) return current(human && text ? "result" : "unclassified");
  if (vote === "nothing" && receipt && !human && previous?.kind !== "maybe")
    return current("routine");
  return current("maybe");
}
