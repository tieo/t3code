import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

export const PressureHoldTime = Context.Reference<Effect.Effect<number | undefined>>(
  "t3/scheduling/PressureHoldTime",
  { defaultValue: () => Effect.undefined },
);

export const layerPressure = Layer.effect(
  PressureHoldTime,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return fs.stat("/run/agent-pressure/hold").pipe(
      Effect.map((file) => (file.mtime._tag === "Some" ? file.mtime.value.getTime() : undefined)),
      Effect.catch((error) =>
        error.reason._tag === "NotFound"
          ? Effect.undefined
          : Effect.logWarning("Cannot read the host pressure signal", { error }).pipe(
              Effect.as(undefined),
            ),
      ),
    );
  }),
);

export const underPressure = Effect.fn("RunPlacement.underPressure")(function* (
  time: Effect.Effect<number | undefined>,
) {
  const updated = yield* time;
  if (updated === undefined) return false;
  const age = (yield* Clock.currentTimeMillis) - updated;
  return age >= 0 && age <= 15_000;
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
