import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { pendingTurnQuestion } from "@t3tools/shared/agentAwareness";
import { backgroundWorkNeedsUserAction } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

export function snoozeNeedsUser(
  thread:
    | (Pick<
        OrchestrationV2ThreadShell,
        | "pendingRuntimeRequest"
        | "pendingGuestMessageCount"
        | "pendingBackgroundTasks"
        | "attention"
        | "latestRunId"
        | "latestRunCompletedAt"
        | "status"
        | "settledOverride"
      > & { readonly hasActionableProposedPlan?: boolean })
    | null,
): boolean {
  return (
    thread?.pendingRuntimeRequest != null ||
    (thread?.pendingGuestMessageCount ?? 0) > 0 ||
    backgroundWorkNeedsUserAction(thread?.pendingBackgroundTasks ?? []) ||
    (thread !== null && pendingTurnQuestion(thread) !== null) ||
    thread?.hasActionableProposedPlan === true
  );
}
