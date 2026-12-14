import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";

import { isBufferedProviderNotification } from "./NotificationMailbox.ts";

export function isAutomaticCompletionRun(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  run: OrchestrationV2Run,
): boolean {
  return projection.messages.some(
    (message) => message.id === run.userMessageId && message.delegatedCompletion !== undefined,
  );
}

export function queuedRunsInDeliveryOrder(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
): ReadonlyArray<OrchestrationV2Run> {
  const automaticCompletionMessageIds = new Set(
    projection.messages
      .filter((message) => message.delegatedCompletion !== undefined)
      .map((message) => message.id),
  );
  const providerWakeMessageIds = new Set(
    projection.messages.filter(isBufferedProviderNotification).map((message) => message.id),
  );
  const sorted = projection.runs
    .filter((run) => run.status === "queued")
    .toSorted(
      (left, right) =>
        (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal) ||
        left.ordinal - right.ordinal,
    );
  // The provider already runs a turn it started by itself; anything T3 prompts waits behind it there.
  const providerWakes = sorted.filter((run) => providerWakeMessageIds.has(run.userMessageId));
  const queued = sorted.filter((run) => !providerWakeMessageIds.has(run.userMessageId));
  const completions = queued.filter((run) => automaticCompletionMessageIds.has(run.userMessageId));
  const messages = queued.filter((run) => !automaticCompletionMessageIds.has(run.userMessageId));
  // Completions and messages each keep their queue order and interleave by request time,
  // so neither kind can hold the other back while more of it keeps arriving.
  const ordered: Array<OrchestrationV2Run> = [];
  let completionIndex = 0;
  let messageIndex = 0;
  for (;;) {
    const completion = completions[completionIndex];
    const message = messages[messageIndex];
    if (completion === undefined || message === undefined) {
      const queue = [
        ...providerWakes,
        ...ordered,
        ...completions.slice(completionIndex),
        ...messages.slice(messageIndex),
      ];
      return prioritizeCardAnswers(queue, projection.messages);
    }
    if (
      DateTime.toEpochMillis(completion.requestedAt) <= DateTime.toEpochMillis(message.requestedAt)
    ) {
      ordered.push(completion);
      completionIndex += 1;
    } else {
      ordered.push(message);
      messageIndex += 1;
    }
  }
}

function prioritizeCardAnswers(
  queue: readonly OrchestrationV2Run[],
  messages: readonly OrchestrationV2ConversationMessage[],
) {
  if (!queue.some((run) => run.userMessageId.startsWith("message:info-answer:"))) return queue;
  const byId = new Map(messages.map((entry) => [entry.id, entry]));
  const result: OrchestrationV2Run[] = [];
  const receipts: OrchestrationV2Run[] = [];
  // A failure or explicit queue move separates batches. Never cross an earlier user message.
  for (const run of queue) {
    const entry = byId.get(run.userMessageId);
    if (jobReceipt(run, entry)?.outcome === "completed") {
      receipts.push(run);
      continue;
    }
    if (
      receipts.length &&
      entry?.createdBy === "user" &&
      entry.creationSource === "server" &&
      entry.id.startsWith("message:info-answer:") &&
      entry.runId === run.id &&
      entry.threadId === run.threadId &&
      !run.queueHeld &&
      !run.explicitQueue &&
      !run.queueHoldReason &&
      !run.steerWhenReadyRunId &&
      run.startedAt === null &&
      receipts.every(
        (receipt) =>
          receipt.ordinal < run.ordinal &&
          receipt.providerInstanceId === run.providerInstanceId &&
          modelSelectionsEqual(receipt.modelSelection, run.modelSelection),
      )
    ) {
      result.push(run);
      continue;
    }
    result.push(...receipts, run);
    receipts.length = 0;
  }
  return result.concat(receipts);
}

function jobReceipt(
  run: OrchestrationV2Run,
  message: OrchestrationV2ConversationMessage | undefined,
) {
  if (
    !message ||
    message.runId !== run.id ||
    message.threadId !== run.threadId ||
    !/^message:t3-job:t3job-[a-f0-9]{12}$/.test(message.id) ||
    message.creationSource !== "server" ||
    message.createdBy !== "agent" ||
    message.notification?.source.kind !== "command" ||
    message.notification.detail !== message.text ||
    (message.notification.outcome !== "completed" && message.notification.outcome !== "failed") ||
    message.context ||
    message.attachments.length ||
    message.editedAt ||
    message.senderThreadId ||
    run.status !== "queued" ||
    run.queueHeld ||
    run.explicitQueue ||
    run.queueHoldReason ||
    run.startedAt !== null ||
    run.restartContinuationOfRunId ||
    run.manualContinuationOfRunId ||
    run.usageLimitContinuationOfRunId ||
    run.freshContext ||
    run.outputSchema ||
    run.modelPickBasis ||
    run.fullModelPick ||
    run.ignoredModelPick ||
    run.steerWhenReadyRunId
  )
    return undefined;
  return message.notification;
}

export function queuedJobBatch(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  head: OrchestrationV2Run,
  message: OrchestrationV2ConversationMessage,
) {
  const first = jobReceipt(head, message);
  if (!first) return undefined;
  const queue = queuedRunsInDeliveryOrder(projection);
  const start = queue.findIndex((run) => run.id === head.id);
  if (start < 0 || start + 1 === queue.length) return undefined;
  const messages = new Map(projection.messages.map((m) => [m.id, m]));
  const absorbed: OrchestrationV2Run[] = [];
  const texts = [message.text];
  let failed = first.outcome === "failed";
  let bytes = Buffer.byteLength(message.text);
  for (const run of queue.slice(start + 1)) {
    const next = messages.get(run.userMessageId);
    const receipt = jobReceipt(run, next);
    if (
      !next ||
      !receipt ||
      next.followsThreadSelection !== message.followsThreadSelection ||
      run.providerInstanceId !== head.providerInstanceId ||
      !modelSelectionsEqual(head.modelSelection, run.modelSelection)
    )
      break;
    // Split bursts at a receipt boundary so an oversized log is never truncated.
    bytes += 2 + Buffer.byteLength(next.text);
    if (bytes > 64 * 1024) break;
    texts.push(next.text);
    failed ||= receipt.outcome === "failed";
    absorbed.push(run);
  }
  if (!absorbed.length) return undefined;
  const text = texts.join("\n\n");
  const combined: OrchestrationV2ConversationMessage = {
    ...message,
    text,
    notification: {
      ...first,
      outcome: failed ? "failed" : "completed",
      summary: `${texts.length} T3 jobs ended`,
      detail: text,
    },
  };
  return { combined, absorbed };
}
