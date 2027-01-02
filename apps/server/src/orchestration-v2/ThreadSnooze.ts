import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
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
      > & { readonly hasActionableProposedPlan?: boolean })
    | null,
): boolean {
  return (
    thread?.pendingRuntimeRequest != null ||
    (thread?.pendingGuestMessageCount ?? 0) > 0 ||
    backgroundWorkNeedsUserAction(thread?.pendingBackgroundTasks ?? []) ||
    (thread?.attention?.kind === "input" && thread.attention.runId === thread.latestRunId) ||
    thread?.hasActionableProposedPlan === true
  );
}
