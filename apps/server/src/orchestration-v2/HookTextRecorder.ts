import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { hookTextFields, type HookTextRecord } from "@t3tools/provider-core/server/hookText";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { CommandId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";

export interface HookTextEntry extends HookTextRecord {
  readonly threadId: ThreadId;
  /** The run the text went into; unset, the thread's active run. */
  readonly runId?: RunId | undefined;
}

/**
 * Records every hook text T3 itself puts in front of a model as a `hook_text` turn item, for
 * every provider. Telemetry: a failed write is logged and never changes what the hook did.
 */
export class HookTextRecorder extends Context.Service<
  HookTextRecorder,
  { readonly record: (entry: HookTextEntry) => Effect.Effect<void> }
>()("t3/orchestration-v2/HookTextRecorder") {}

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const count = yield* Ref.make(0);

  const record = Effect.fn("HookTextRecorder.record")(
    function* (entry: HookTextEntry) {
      const records = yield* projections.getThreadRecords(entry.threadId, ["runs"]);
      const run =
        entry.runId === undefined
          ? records.runs.findLast(
              (candidate) =>
                (candidate.status === "running" || candidate.status === "waiting") &&
                candidate.providerThreadId !== null,
            )
          : records.runs.find((candidate) => candidate.id === entry.runId);
      if (run === undefined) return;
      const now = yield* DateTime.now;
      const fields = yield* hookTextFields(entry);
      const n = yield* Ref.updateAndGet(count, (value) => value + 1);
      const signal = `hook-text:${fields.hookEvent}:${fields.textSha256.slice(0, 12)}:${DateTime.toEpochMillis(now)}:${n}`;
      yield* eventSink.write({
        events: [
          {
            id: yield* ids.allocate.event({
              threadId: entry.threadId,
              commandId: CommandId.make(`command:hook-text:${run.id}:${signal}`),
            }),
            type: "turn-item.updated",
            threadId: entry.threadId,
            runId: run.id,
            ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: {
              id: ids.derive.runSignalTurnItem({ runId: run.id, signal }),
              threadId: entry.threadId,
              runId: run.id,
              nodeId: run.rootNodeId,
              providerThreadId: run.providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              // EventSink allocates the real position.
              ordinal: 0,
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "hook_text",
              ...fields,
            },
          },
        ],
      });
    },
    (effect, entry) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("hook text not recorded", {
            threadId: entry.threadId,
            hookEvent: entry.hookEvent,
            cause,
          }),
        ),
      ),
  );

  return HookTextRecorder.of({ record });
});

export const layer = Layer.effect(HookTextRecorder, make);
