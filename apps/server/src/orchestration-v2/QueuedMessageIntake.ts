import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  RunId,
  ThreadId,
} from "@t3tools/contracts";

const MAX_INTAKE_THREADS = 512;
const MAX_INTAKE_IDS = 3;

export const isUnheldQueuedRun = (run: OrchestrationV2Run): boolean =>
  run.status === "queued" && run.queueHeld !== true && run.queueHoldReason === undefined;

export const isIntakeMessage = (message: OrchestrationV2ConversationMessage): boolean =>
  message.role === "user" &&
  message.notification === undefined &&
  message.delegatedCompletion === undefined &&
  message.scheduledTaskId === undefined &&
  message.idleCompaction === undefined &&
  message.workflowScript !== true &&
  message.senderThreadId !== message.threadId &&
  (message.linkedSender !== undefined || message.creationSource !== "provider") &&
  ((message.createdBy === "user" && message.creationSource !== "server") ||
    (message.createdBy === "agent" &&
      (message.senderThreadId !== undefined || message.linkedSender !== undefined)));

export function makeQueuedMessageIntake() {
  // The pending hints are disposable. The committed runs remain the source of truth.
  const pending = new Map<ThreadId, ReadonlyArray<RunId>>();
  return {
    observe(events: ReadonlyArray<OrchestrationV2DomainEvent>) {
      let queued: Map<RunId, OrchestrationV2Run> | undefined;
      for (const event of events) {
        if (event.type === "run.created" && isUnheldQueuedRun(event.payload)) {
          (queued ??= new Map()).set(event.payload.id, event.payload);
        } else if (event.type === "run.updated" && !isUnheldQueuedRun(event.payload)) {
          queued?.delete(event.payload.id);
          const threadId = event.payload.threadId;
          const previous = pending.get(threadId);
          if (previous === undefined || !previous.includes(event.payload.id)) continue;
          const remaining = previous.filter((id) => id !== event.payload.id);
          if (remaining.length === 0) pending.delete(threadId);
          else pending.set(threadId, remaining);
        }
      }
      if (queued === undefined || queued.size === 0) return;
      for (const event of events) {
        if (event.type !== "message.updated") continue;
        const message = event.payload;
        if (message.runId === null || !isIntakeMessage(message)) continue;
        const run = queued.get(message.runId);
        if (run?.userMessageId !== message.id || run.threadId !== message.threadId) continue;
        const threadId = message.threadId;
        const previous = pending.get(threadId) ?? [];
        if (previous.includes(run.id)) continue;
        pending.delete(threadId);
        pending.set(threadId, [...previous, run.id].slice(-MAX_INTAKE_IDS));
        if (pending.size > MAX_INTAKE_THREADS) {
          const oldest = pending.keys().next().value;
          if (oldest !== undefined) pending.delete(oldest);
        }
      }
    },
    take(threadId: ThreadId, acknowledged?: ReadonlyArray<RunId>): ReadonlyArray<RunId> {
      const ids = pending.get(threadId) ?? [];
      if (acknowledged === undefined) {
        pending.delete(threadId);
        return ids;
      }
      const acknowledgedSet = new Set(acknowledged);
      const taken = ids.filter((id) => acknowledgedSet.has(id));
      const remaining = ids.filter((id) => !acknowledgedSet.has(id));
      if (remaining.length === 0) pending.delete(threadId);
      else pending.set(threadId, remaining);
      return taken;
    },
  };
}
