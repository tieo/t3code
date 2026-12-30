import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

import { writeReasoningDispatch } from "./reasoningDispatch.ts";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { RunAttemptId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";

it.effect("separates linked dispatch, blocked dispatch and opaque native child effort", () =>
  Effect.gen(function* () {
    const records = yield* Ref.make<ReadonlyArray<unknown>>([]);
    const logger = {
      filePath: "fixture",
      write: (event: unknown) => Ref.update(records, (values) => [...values, event]),
      close: () => Effect.void,
    };
    const identity = {
      driver: ProviderDriverKind.make("codex"),
      threadId: ThreadId.make("thread:fixture"),
      runId: RunId.make("run:fixture"),
      attemptId: RunAttemptId.make("attempt:fixture"),
      operation: "start" as const,
    };
    yield* writeReasoningDispatch(logger, {
      ...identity,
      entryPath: "linked-worker",
      boundary: "submitted",
      requested: "Low",
      resolved: "medium",
    });
    yield* writeReasoningDispatch(logger, {
      ...identity,
      entryPath: "root",
      boundary: "provider-reported",
      requested: "medium",
      resolved: "low",
      result: "blocked",
    });
    yield* writeReasoningDispatch(logger, {
      ...identity,
      entryPath: "native-child",
      boundary: "provider-reported",
      nativeChildId: "native-fixture",
      resolved: "provider configuration that must stay private",
    });
    const [linked, blocked, child] = yield* Ref.get(records);
    assert.include(linked as object, {
      entryPath: "linked-worker",
      result: "clamped",
      requested: "low",
      resolved: "medium",
    });
    assert.include(blocked as object, { result: "blocked", resolved: "low" });
    assert.include(child as object, {
      nativeChildId: "native-fixture",
      result: "dispatched",
      requested: "unavailable",
      resolved: "unavailable",
    });
  }),
);
