import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { CommandId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";

interface RunStopNotice {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  /** Names the notice among the run's signals, so it is written once per run. */
  readonly signal: string;
  readonly title: string;
  readonly message: string;
}

/**
 * Writes a notice under a run after which T3 stopped working the thread on its own. A notice is
 * no prompt, so it starts no turn on the provider that just failed; a message would, and its
 * failure would post the notice again. Returns whether it wrote one.
 */
export const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  return Effect.fn("RunStopNotice.record")(function* (notice: RunStopNotice) {
    const id = ids.derive.runSignalTurnItem({ runId: notice.runId, signal: notice.signal });
    const records = yield* projections.getThreadRecords(notice.threadId, ["runs", "turnItems"], {
      runIds: [notice.runId],
      turnItemRunIds: [notice.runId],
      turnItemTypes: ["system_notice"],
    });
    const run = records.runs.find((candidate) => candidate.id === notice.runId);
    if (run === undefined || records.turnItems.some((item) => item.id === id)) return false;
    const now = yield* DateTime.now;
    const commandId = CommandId.make(`command:run-stop-notice:${notice.signal}:${notice.runId}`);
    yield* eventSink.write({
      events: [
        {
          id: yield* ids.allocate.event({ threadId: notice.threadId, commandId }),
          type: "turn-item.updated",
          threadId: notice.threadId,
          runId: run.id,
          ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: {
            id,
            threadId: notice.threadId,
            runId: run.id,
            nodeId: run.rootNodeId,
            providerThreadId: run.providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            // EventSink allocates the real position.
            ordinal: 0,
            status: "completed",
            type: "system_notice",
            level: "warning",
            title: notice.title,
            message: notice.message,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          },
        },
      ],
    });
    return true;
  });
});
