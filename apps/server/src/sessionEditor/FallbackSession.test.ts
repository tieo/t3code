import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import {
  changeRoute,
  FallbackPortError,
  make,
  type EditedMessage,
  type FallbackPorts,
  type FallbackThreadState,
} from "./FallbackSession.ts";
import { ThreadId } from "@t3tools/contracts/baseSchemas";

const threadId = ThreadId.make("thread_fallback");
const edited: ReadonlyArray<EditedMessage> = [
  { role: "user", text: "Use pnpm, not npm." },
  { role: "assistant", text: "Understood, pnpm." },
];

function harness(overrides: Partial<FallbackPorts> = {}, state?: () => FallbackThreadState) {
  const calls: string[] = [];
  const ports: FallbackPorts = {
    threadState: () =>
      Effect.sync(() => state?.() ?? { turnRunning: false, activeSessionId: "old" }),
    startSeededSession: () =>
      Effect.sync(() => {
        calls.push("start");
        return { sessionId: "new" };
      }),
    awaitFirstAnswer: () => Effect.sync(() => void calls.push("answered")),
    commitSwitch: ({ from, to }) => Effect.sync(() => void calls.push(`commit ${from}>${to}`)),
    discardSession: ({ sessionId }) => Effect.sync(() => void calls.push(`discard ${sessionId}`)),
    ...overrides,
  };
  return { ports, calls };
}

it.effect("routes Claude in place and other providers by the fallback", () =>
  Effect.sync(() => {
    assert.equal(changeRoute("claudeAgent"), "in_place");
    assert.equal(changeRoute("acp"), "fallback");
    assert.equal(changeRoute("muse"), "fallback");
    assert.equal(changeRoute("antigravity"), "fallback");
    assert.equal(changeRoute("opencode"), "fallback");
  }),
);

it.effect("switches only after the new session answered once, in that order", () =>
  Effect.gen(function* () {
    const { ports, calls } = harness();
    const service = yield* make(ports);
    const outcome = yield* service.applyViaFallback(threadId, edited);
    assert.deepEqual(outcome, { _tag: "Applied", sessionId: "new" });
    assert.deepEqual(calls, ["start", "answered", "commit old>new"]);
  }),
);

it.effect("keeps the old session and shows the failure when the new one never answers", () =>
  Effect.gen(function* () {
    const { ports, calls } = harness({
      awaitFirstAnswer: () => Effect.fail(new FallbackPortError({ message: "provider exited" })),
    });
    const service = yield* make(ports);
    const outcome = yield* service.applyViaFallback(threadId, edited);
    assert.deepEqual(outcome, { _tag: "Failed", message: "provider exited" });
    assert.deepEqual(calls, ["start", "discard new"]);
  }),
);

it.effect("times out a seed that never answers and keeps the old session", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const { ports, calls } = harness({
      awaitFirstAnswer: () =>
        Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
    });
    const service = yield* make(ports);
    const fiber = yield* Effect.forkChild(service.applyViaFallback(threadId, edited));
    yield* Deferred.await(entered);
    yield* TestClock.adjust("181 seconds");
    const outcome = yield* Fiber.join(fiber);
    assert.equal(outcome._tag, "Failed");
    assert.deepEqual(calls, ["start", "discard new"]);
  }),
);

it.effect("refuses while a turn runs in the old session, before starting anything", () =>
  Effect.gen(function* () {
    const { ports, calls } = harness({}, () => ({ turnRunning: true, activeSessionId: "old" }));
    const outcome = yield* (yield* make(ports)).applyViaFallback(threadId, edited);
    assert.deepEqual(outcome, { _tag: "Refused", reason: "turn_running" });
    assert.deepEqual(calls, []);
  }),
);

it.effect("refuses and discards when a turn started in the old session during the load", () =>
  Effect.gen(function* () {
    let reads = 0;
    const { ports, calls } = harness({}, () => ({
      turnRunning: ++reads > 1,
      activeSessionId: "old",
    }));
    const outcome = yield* (yield* make(ports)).applyViaFallback(threadId, edited);
    assert.deepEqual(outcome, { _tag: "Refused", reason: "turn_running" });
    assert.deepEqual(calls, ["start", "answered", "discard new"]);
  }),
);

it.effect("refuses over the handoff budget with the size, starting nothing", () =>
  Effect.gen(function* () {
    const { ports, calls } = harness();
    const service = yield* make(ports, { tokenCap: 1_024 });
    const big: ReadonlyArray<EditedMessage> = [{ role: "user", text: "x".repeat(10_000) }];
    const outcome = yield* service.applyViaFallback(threadId, big);
    assert.equal(outcome._tag, "Refused");
    if (outcome._tag !== "Refused" || outcome.reason !== "over_budget") throw new Error("kind");
    assert.isAbove(outcome.bytes, outcome.budget);
    assert.equal(outcome.budget, 4_096);
    assert.deepEqual(calls, []);
  }),
);

it.effect("refuses an empty conversation", () =>
  Effect.gen(function* () {
    const { ports, calls } = harness();
    const outcome = yield* (yield* make(ports)).applyViaFallback(threadId, []);
    assert.deepEqual(outcome, { _tag: "Refused", reason: "empty" });
    assert.deepEqual(calls, []);
  }),
);

it.effect("starts one new session for the same apply twice", () =>
  Effect.gen(function* () {
    const { ports, calls } = harness();
    const service = yield* make(ports);
    yield* service.applyViaFallback(threadId, edited);
    const again = yield* service.applyViaFallback(threadId, edited);
    assert.deepEqual(again, { _tag: "AlreadyApplied", sessionId: "new" });
    assert.equal(calls.filter((call) => call === "start").length, 1);
  }),
);

it.effect("refuses a second apply that arrives while the first loads", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<void>();
    const entered = yield* Deferred.make<void>();
    const { ports, calls } = harness({
      awaitFirstAnswer: () =>
        Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(gate))),
    });
    const service = yield* make(ports);
    const first = yield* Effect.forkChild(service.applyViaFallback(threadId, edited));
    yield* Deferred.await(entered);
    const second = yield* service.applyViaFallback(threadId, [
      ...edited,
      { role: "user", text: "more" },
    ]);
    assert.deepEqual(second, { _tag: "Refused", reason: "busy" });
    yield* Deferred.succeed(gate, undefined);
    assert.equal((yield* Fiber.join(first))._tag, "Applied");
    assert.equal(calls.filter((call) => call === "start").length, 1);
  }),
);
