import { canonicalJsonDigest } from "@t3tools/contracts/canonicalDigest";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import type {
  ThreadAttention,
  ThreadAttentionDeclaration,
  ThreadAttentionMove,
} from "@t3tools/contracts/orchestrationV2";
import { isDecisionQuestion } from "./decisionQuestion.ts";

// Silence about review is not evidence that a result is disposable. Match the entire
// receipt so a second sentence describing a change still reaches the user.
export const routineReceipt =
  /^(?:ok|acknowledged|no (?:new )?(?:action (?:taken|needed|required)|changes?|findings?)|(?:health )?checks? passed|all checks passed)[.!]?$/iu;

export function protectsReview(attention: ThreadAttention | undefined) {
  return attention?.kind === "input" || attention?.kind === "result" || attention?.kind === "maybe";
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
