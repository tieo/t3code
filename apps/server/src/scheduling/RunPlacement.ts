import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import type { ProjectionStoreV2Shape } from "../orchestration-v2/ProjectionStore.ts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

export const isFirstTurnUnbound = Effect.fn("RunPlacement.isFirstTurnUnbound")(function* (
  projections: Pick<ProjectionStoreV2Shape, "getThreadRecords">,
  threadId: ThreadId,
  run: OrchestrationV2Run | undefined,
) {
  if (run?.ordinal !== 1 || run.startedAt !== null) return false;
  if (run.providerThreadId === null) return true;
  const { providerThreads } = yield* projections.getThreadRecords(threadId, ["providerThreads"], {
    providerThreadIds: [run.providerThreadId],
  });
  const providerThread = providerThreads[0];
  return (
    providerThread?.status === "not_loaded" &&
    providerThread.appThreadId === threadId &&
    providerThread.ownerNodeId === null &&
    providerThread.nativeThreadRef === null &&
    providerThread.nativeConversationHeadRef === null &&
    providerThread.forkedFrom === null &&
    providerThread.handoffIds.length === 0
  );
});

export const PressureHoldTime = Context.Reference<Effect.Effect<number | undefined | null>>(
  "t3/scheduling/PressureHoldTime",
  { defaultValue: () => Effect.undefined },
);

const signalTime = Effect.fn("RunPlacement.signalTime")(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  return fs.stat(path).pipe(
    Effect.map((file) => (file.mtime._tag === "Some" ? file.mtime.value.getTime() : null)),
    Effect.catch((error) =>
      error.reason._tag === "NotFound"
        ? Effect.undefined
        : Effect.logWarning("Cannot read the host pressure signal", { error }).pipe(
            Effect.as(null),
          ),
    ),
  );
});

export class ConnectingTurns extends Context.Service<ConnectingTurns, Set<RunId>>()(
  "t3/scheduling/RunPlacement/ConnectingTurns",
) {}

export const layerPressure = Layer.mergeAll(
  Layer.sync(ConnectingTurns, () => new Set<RunId>()),
  Layer.effect(PressureHoldTime, signalTime("/run/agent-pressure/hold")),
);

type SignalTime = Effect.Effect<number | undefined | null>;

const fresh = (updated: number | null, now: number) =>
  updated !== null && now >= updated && now - updated <= 15_000;

export const underPressure = Effect.fn("RunPlacement.underPressure")(function* (time: SignalTime) {
  const updated = yield* time;
  return updated !== undefined && fresh(updated, yield* Clock.currentTimeMillis);
});

// The peer services depend on orchestration. Bind their admission hook once the
// routes exist, before activation lets the outbox claim starts.
export type PlaceRun = (
  threadId: ThreadId,
  runId: RunId,
  message: OrchestrationV2ConversationMessage,
  origin: "queued" | "immediate",
  retry: boolean,
) => Effect.Effect<boolean>;

export class RunPlacement extends Context.Service<RunPlacement, Deferred.Deferred<PlaceRun>>()(
  "t3/scheduling/RunPlacement",
) {}

export const layer = Layer.effect(RunPlacement, Deferred.make<PlaceRun>());
