import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";

import { isBufferedProviderNotification } from "./NotificationMailbox.ts";

// Stored queue positions only order runs within one of these lanes; nothing keeps them comparable
// across lanes, so each lane is ordered by itself.
const LANES = ["completion", "notification", "message"] as const;

function queueLane(
  message: Pick<OrchestrationV2ConversationMessage, "delegatedCompletion" | "notification">,
): (typeof LANES)[number] {
  if (message.delegatedCompletion !== undefined) return "completion";
  return message.notification === undefined ? "message" : "notification";
}

/** A delegated completion or wake notification: delivered in request order, never moved by hand. */
export function isAutomaticCompletionRun(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  run: OrchestrationV2Run,
): boolean {
  return projection.messages.some(
    (message) => message.id === run.userMessageId && queueLane(message) !== "message",
  );
}

// Positions are sort keys. A promoted run keeps its own in case its steer comes back, so nothing may
// number the queue from 1 again while a steer is out. Each run ordinal has room for a million moves
// and then for every steer of a turn, whose items are numbered from `run ordinal * 1_000_000`.
const QUEUE_GAP = 2_000_000;

/** The place behind everything sent so far. */
export const lastQueuePosition = (runOrdinal: number): number => runOrdinal * QUEUE_GAP;

/** The place of a steer that was never queued: behind the runs queued before it, in send order. */
export const steerQueuePosition = (afterRunOrdinal: number, itemOrdinal: number): number =>
  (afterRunOrdinal + 0.5) * QUEUE_GAP + (itemOrdinal % 1_000_000);

const positionOf = (run: OrchestrationV2Run): number => run.queuePosition ?? run.ordinal;

const byQueuePosition = (left: OrchestrationV2Run, right: OrchestrationV2Run): number =>
  positionOf(left) - positionOf(right) || left.ordinal - right.ordinal;

/** Moves a run in front of `next` (`"first"` for the front, `undefined` for the end). Returns changed runs. */
export function moveQueuedRun(
  runs: ReadonlyArray<OrchestrationV2Run>,
  moving: OrchestrationV2Run,
  next: OrchestrationV2Run | "first" | undefined,
): ReadonlyArray<OrchestrationV2Run> {
  const others = runs
    .filter((run) => run.id !== moving.id && (run.status === "queued" || run.queuePosition != null))
    .toSorted(byQueuePosition);
  const index =
    next === "first"
      ? 0
      : next === undefined
        ? others.length
        : others.findIndex((run) => run.id === next.id);
  // Right before `next`, so a steer that is out between `next` and the run ahead of it stays ahead.
  const target = next === "first" || next === undefined ? 0 : positionOf(next) - 1;
  let previous = 0;
  return others.toSpliced(index, 0, moving).flatMap((run) => {
    previous = Math.max(run === moving ? target : positionOf(run), previous + 1);
    return run.queuePosition === previous ? [] : [{ ...run, queuePosition: previous }];
  });
}

/**
 * Runs a person placed in the queue by hand: a move renumbers queue positions, so position
 * order no longer follows the ordinal order a plain dispatch produces. Explicit placements
 * (manual reorders, promoted steers) keep the order they were given.
 */
function hasExplicitQueuePlacement(queued: ReadonlyArray<OrchestrationV2Run>): boolean {
  return queued.some((run, index) => index > 0 && run.ordinal < queued[index - 1]!.ordinal);
}

export function queuedRunsInDeliveryOrder(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
): ReadonlyArray<OrchestrationV2Run> {
  const queued = projection.runs.filter((run) => run.status === "queued");
  if (queued.length < 2) return queued;

  const queuedIds = new Set(queued.map((run) => run.userMessageId));
  const laneByMessageId = new Map<MessageId, (typeof LANES)[number]>();
  const messageById = new Map<MessageId, OrchestrationV2ConversationMessage>();
  for (const message of projection.messages) {
    if (queuedIds.has(message.id)) {
      laneByMessageId.set(message.id, queueLane(message));
      messageById.set(message.id, message);
    }
  }
  queued.sort(byQueuePosition);
  const laneOf = (run: OrchestrationV2Run) => laneByMessageId.get(run.userMessageId) ?? "message";
  const providerWakeMessageIds = new Set(
    projection.messages.filter(isBufferedProviderNotification).map((message) => message.id),
  );
  // The provider already runs a turn it started by itself; anything T3 prompts waits behind it there.
  const providerWakes = queued.filter((run) => providerWakeMessageIds.has(run.userMessageId));
  const regularQueued = queued.filter((run) => !providerWakeMessageIds.has(run.userMessageId));
  let ordered: ReadonlyArray<OrchestrationV2Run>;
  if (regularQueued.every((run) => laneOf(run) === "message")) {
    ordered = [...providerWakes, ...regularQueued];
  } else {
    const lanes = LANES.map((lane) => ({
      runs: regularQueued.filter((run) => laneOf(run) === lane),
      index: 0,
    }));
    // Each lane keeps its queue order and the lanes interleave by request time, so no kind can
    // hold another back while more of it keeps arriving.
    const interleaved: OrchestrationV2Run[] = [...providerWakes];
    for (;;) {
      let next:
        | { readonly lane: (typeof lanes)[number]; readonly run: OrchestrationV2Run }
        | undefined;
      for (const lane of lanes) {
        const run = lane.runs[lane.index];
        if (
          run !== undefined &&
          (next === undefined ||
            DateTime.toEpochMillis(run.requestedAt) <
              DateTime.toEpochMillis(next.run.requestedAt) ||
            (DateTime.toEpochMillis(run.requestedAt) ===
              DateTime.toEpochMillis(next.run.requestedAt) &&
              run.ordinal < next.run.ordinal))
        ) {
          next = { lane, run };
        }
      }
      if (next === undefined) break;
      interleaved.push(next.run);
      next.lane.index += 1;
    }
    ordered = prioritizeCardAnswers(interleaved, projection.messages);
  }
  // A direct human message never waits behind queued agent runs: the person is in the room
  // now, and every automatic delivery behind them still arrives in its own turn afterwards.
  // Provider wakes keep the front (their turn already runs), leading job receipts stay ahead
  // of the first human message so jobResultStart carries them in the same turn, card answers
  // keep prioritizeCardAnswers's ordering, held/continuation runs never jump ahead, and a
  // queue placed by hand keeps that placement. Unheld human runs only pass non-user runs so
  // an earlier user message (even if held) is never overtaken by a later user message.
  if (hasExplicitQueuePlacement(queued)) return ordered;
  const wakeIds = new Set(providerWakes.map((run) => run.id));
  const isHumanRun = (run: OrchestrationV2Run) => {
    if (wakeIds.has(run.id)) return false;
    const message = messageById.get(run.userMessageId);
    return (
      message !== undefined &&
      message.createdBy === "user" &&
      message.notification === undefined &&
      message.delegatedCompletion === undefined &&
      message.scheduledTaskId === undefined &&
      !message.id.startsWith("message:info-answer:") &&
      run.queueHeld !== true &&
      run.explicitQueue !== true &&
      run.steerWhenReadyRunId === undefined &&
      run.restartContinuationOfRunId === undefined &&
      run.manualContinuationOfRunId === undefined &&
      run.usageLimitContinuationOfRunId === undefined &&
      run.freshContext !== true
    );
  };
  const isNonUserRun = (run: OrchestrationV2Run) => {
    const message = messageById.get(run.userMessageId);
    return message?.createdBy !== "user" || message.scheduledTaskId !== undefined;
  };
  if (!ordered.some(isHumanRun)) return ordered;
  const wakes = ordered.filter((run) => wakeIds.has(run.id));
  const nonWakes = ordered.filter((run) => !wakeIds.has(run.id));
  const leadingJobReceipts: OrchestrationV2Run[] = [];
  for (const run of nonWakes) {
    if (jobReceipt(run, messageById.get(run.userMessageId)) !== undefined) {
      leadingJobReceipts.push(run);
    } else {
      break;
    }
  }
  const leadingReceiptIds = new Set(leadingJobReceipts.map((run) => run.id));
  const prioritized = nonWakes.filter((run) => !leadingReceiptIds.has(run.id));
  for (let i = 0; i < prioritized.length; i += 1) {
    if (!isHumanRun(prioritized[i]!)) continue;
    let target = i;
    while (target > 0 && isNonUserRun(prioritized[target - 1]!)) {
      target -= 1;
    }
    if (target !== i) {
      const [run] = prioritized.splice(i, 1);
      prioritized.splice(target, 0, run!);
    }
  }
  return [...wakes, ...leadingJobReceipts, ...prioritized];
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

/** Standalone command receipts from Jobs, including shells inherited across a restart. */
export function isJobResultMessage(
  message: Pick<
    OrchestrationV2ConversationMessage,
    "creationSource" | "createdBy" | "notification" | "text" | "context" | "attachments"
  > & {
    readonly id?: OrchestrationV2ConversationMessage["id"];
    readonly messageId?: OrchestrationV2ConversationMessage["id"];
    readonly editedAt?: OrchestrationV2ConversationMessage["editedAt"];
    readonly senderThreadId?: OrchestrationV2ConversationMessage["senderThreadId"];
  },
): boolean {
  return (
    /^message:(?:t3-job:t3job-[a-f0-9]{12}|t3-handover:t3code-[a-zA-Z0-9_-]+-[a-f0-9]{8}\.scope)$/.test(
      message.id ?? message.messageId ?? "",
    ) &&
    message.creationSource === "server" &&
    message.createdBy === "agent" &&
    message.notification?.source.kind === "command" &&
    message.notification.detail === message.text &&
    (message.notification.outcome === "completed" || message.notification.outcome === "failed") &&
    !message.context &&
    message.attachments.length === 0 &&
    !message.editedAt &&
    !message.senderThreadId
  );
}

function jobReceipt(
  run: OrchestrationV2Run,
  message: OrchestrationV2ConversationMessage | undefined,
) {
  if (
    !message ||
    message.runId !== run.id ||
    message.threadId !== run.threadId ||
    !isJobResultMessage(message) ||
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
      summary: `${texts.length} background commands ended`,
      detail: text,
    },
  };
  return { combined, absorbed };
}

/**
 * Job results that reach an idle thread within this long of the first start one turn together.
 * A check run's jobs end seconds apart, and every turn re-reads the thread's whole context.
 */
export const JOB_RESULT_COALESCE_MS = 20_000;

/** A queued run as the job result rule reads it, in delivery order. */
export interface JobResultQueueEntry {
  readonly runId: OrchestrationV2Run["id"];
  readonly kind: "job_result" | "user_message" | "other";
  /** Set on a job result that reached an idle thread: it collects others until then. */
  readonly collectsUntilMs?: number | undefined;
}

export type JobResultStart =
  /** Start `runId`, with the job results `carries` in the same turn. */
  | {
      readonly type: "start";
      readonly runId: OrchestrationV2Run["id"];
      readonly carries: ReadonlyArray<OrchestrationV2Run["id"]>;
    }
  /** Start nothing before `untilMs`: more job results may still join the first. */
  | { readonly type: "wait"; readonly untilMs: number }
  /** Start the queue as usual; adjacent job results already share one turn there. */
  | { readonly type: "queue" };

/**
 * How a thread's queue starts while job results wait in it. A user's message never waits: it
 * starts at once and carries the results queued before it. Results that reached an idle thread
 * wait out their window; results queued behind a turn start when it ends.
 */
export function jobResultStart(
  queue: ReadonlyArray<JobResultQueueEntry>,
  nowMs: number,
): JobResultStart {
  const head = queue[0];
  if (head?.kind !== "job_result") return { type: "queue" };
  const leading = queue.findIndex((entry) => entry.kind !== "job_result");
  const results = leading === -1 ? queue : queue.slice(0, leading);
  const next = leading === -1 ? undefined : queue[leading];
  if (next?.kind === "user_message") {
    return { type: "start", runId: next.runId, carries: results.map((entry) => entry.runId) };
  }
  return head.collectsUntilMs !== undefined && nowMs < head.collectsUntilMs
    ? { type: "wait", untilMs: head.collectsUntilMs }
    : { type: "queue" };
}

/** When a job result reaching an idle thread starts: with the results already collecting. */
export function jobResultCollectsUntil(
  queue: ReadonlyArray<JobResultQueueEntry>,
  nowMs: number,
): number {
  return (
    queue.find((entry) => entry.kind === "job_result" && entry.collectsUntilMs !== undefined)
      ?.collectsUntilMs ?? nowMs + JOB_RESULT_COALESCE_MS
  );
}

/** The queue the job result rule reads: job results, plain user messages, and anything else. */
export function jobResultQueue(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
): ReadonlyArray<JobResultQueueEntry> {
  const messages = new Map(projection.messages.map((message) => [message.id, message]));
  return queuedRunsInDeliveryOrder(projection)
    .filter((run) => run.queueHeld !== true || run.queueHoldReason === "usageLimit")
    .map((run) => {
      const message = messages.get(run.userMessageId);
      return {
        runId: run.id,
        kind:
          jobReceipt(run, message) !== undefined
            ? ("job_result" as const)
            : isPlainUserMessage(run, message)
              ? ("user_message" as const)
              : ("other" as const),
        ...(run.collectsUntil === undefined
          ? {}
          : { collectsUntilMs: DateTime.toEpochMillis(run.collectsUntil) }),
      };
    });
}

function isPlainUserMessage(
  run: OrchestrationV2Run,
  message: OrchestrationV2ConversationMessage | undefined,
): boolean {
  return (
    message !== undefined &&
    message.runId === run.id &&
    message.createdBy === "user" &&
    message.notification === undefined &&
    message.delegatedCompletion === undefined &&
    message.scheduledTaskId === undefined &&
    run.queueHeld !== true &&
    run.explicitQueue !== true &&
    run.steerWhenReadyRunId === undefined &&
    run.restartContinuationOfRunId === undefined &&
    run.manualContinuationOfRunId === undefined &&
    run.usageLimitContinuationOfRunId === undefined &&
    run.freshContext !== true
  );
}
