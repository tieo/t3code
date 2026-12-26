import type { ThreadStructureVisibleTurnItem } from "@t3tools/client-runtime/state/models";
import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";

export function handsFreeReply(
  messageId: MessageId,
  runs: readonly OrchestrationV2Run[],
  rows: readonly ThreadStructureVisibleTurnItem[],
) {
  const run = runs.findLast((item) => item.userMessageId === messageId);
  if (!run) return undefined;
  if (run.status !== "completed") {
    return run.status === "failed" ||
      run.status === "cancelled" ||
      run.status === "interrupted" ||
      run.status === "rolled_back"
      ? null
      : undefined;
  }
  return rows.findLast(
    ({ item }) => item.type === "assistant_message" && !item.streaming && item.runId === run.id,
  )?.item.id;
}
