import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import {
  fileBackend,
  make,
  makeStore,
  memoryBackend,
  PendingApplyError,
  REVISION_AT_TURN_END,
  type PendingApplyBackend,
  type PendingApplyEntry,
  type PendingApplyPorts,
} from "./PendingApply.ts";
import { ThreadId } from "@t3tools/contracts/baseSchemas";

const threadId = ThreadId.make("thread_pending");

function harness(
  backend: PendingApplyBackend,
  overrides: Partial<PendingApplyPorts> & {
    running?: { value: boolean };
    revision?: { value: string };
  } = {},
) {
  const applied: PendingApplyEntry[] = [];
  const running = overrides.running ?? { value: false };
  const revision = overrides.revision ?? { value: "r1" };
  const interrupted: string[] = [];
  const ports: PendingApplyPorts = {
    isTurnRunning: () => Effect.sync(() => running.value),
    interruptTurn: (id) =>
      Effect.sync(() => {
        interrupted.push(id);
        running.value = false;
      }),
    currentRevision: () => Effect.sync(() => revision.value),
    apply: (entry) => Effect.sync(() => void applied.push(entry)),
    now: () => 1_000,
    ...overrides,
  };
  const service = Effect.gen(function* () {
    const store = yield* makeStore(backend);
    return { store, service: make(store, ports) };
  });
  return { service, applied, running, revision, interrupted };
}

it.effect("waits during the turn and writes once when it ends", () =>
  Effect.gen(function* () {
    const h = harness(memoryBackend());
    h.running.value = true;
    const { service } = yield* h.service;
    const armed = yield* service.arm({
      threadId,
      mode: "after_turn",
      changes: ["c1"],
      baseRevision: "r1",
    });
    assert.equal(armed._tag, "Armed");
    assert.equal(h.applied.length, 0);
    h.running.value = false;
    // The turn-end event fires twice, as duplicate events do.
    yield* Effect.all([service.onTurnEnded(threadId), service.onTurnEnded(threadId)], {
      concurrency: "unbounded",
    });
    yield* service.onTurnEnded(threadId);
    assert.equal(h.applied.length, 1);
    assert.deepEqual(h.applied[0]?.changes, ["c1"]);
    assert.equal(yield* service.get(threadId), null);
  }),
);

it.effect("changes armed during a turn apply although the turn changed the file", () =>
  Effect.gen(function* () {
    const h = harness(memoryBackend());
    h.running.value = true;
    const { service } = yield* h.service;
    yield* service.arm({
      threadId,
      mode: "after_turn",
      changes: ["c1"],
      baseRevision: REVISION_AT_TURN_END,
    });
    h.running.value = false;
    h.revision.value = "r2";
    yield* service.onTurnEnded(threadId);
    assert.equal(h.applied.length, 1);
  }),
);

it.effect("a stale device cannot overwrite a pending batch it never saw", () =>
  Effect.gen(function* () {
    const h = harness(memoryBackend());
    h.running.value = true;
    const { service } = yield* h.service;
    const request = {
      threadId,
      mode: "after_turn" as const,
      changes: ["old"],
      baseRevision: "r1",
      expectedArmId: null,
    };
    const first = yield* service.arm(request);
    const stale = yield* Effect.result(service.arm({ ...request, changes: ["other device"] }));
    assert.equal(stale._tag, "Failure");
    assert.equal((yield* service.get(threadId))?.armId, first.armId);
    yield* service.arm({ ...request, expectedArmId: first.armId, changes: ["replacement"] });
    h.running.value = false;
    yield* service.onTurnEnded(threadId);
    assert.deepEqual(
      h.applied.map((entry) => entry.changes),
      [["replacement"]],
    );
  }),
);

it.effect("a second arm replaces the first", () =>
  Effect.gen(function* () {
    const h = harness(memoryBackend());
    h.running.value = true;
    const { service } = yield* h.service;
    yield* service.arm({ threadId, mode: "after_turn", changes: ["old"], baseRevision: "r1" });
    yield* service.arm({ threadId, mode: "after_turn", changes: ["new"], baseRevision: "r1" });
    h.running.value = false;
    yield* service.onTurnEnded(threadId);
    assert.deepEqual(
      h.applied.map((entry) => entry.changes),
      [["new"]],
    );
  }),
);

it.effect("apply now interrupts the running turn, then writes", () =>
  Effect.gen(function* () {
    const h = harness(memoryBackend());
    h.running.value = true;
    const { service } = yield* h.service;
    const outcome = yield* service.arm({
      threadId,
      mode: "now",
      changes: ["c"],
      baseRevision: "r1",
    });
    assert.equal(outcome._tag, "Fired");
    assert.deepEqual(h.interrupted, [threadId]);
    assert.equal(h.applied.length, 1);
  }),
);

it.effect(
  "never applies into a running turn: a turn started in between refuses and keeps the changes",
  () =>
    Effect.gen(function* () {
      const h = harness(memoryBackend());
      h.running.value = true;
      const { service } = yield* h.service;
      yield* service.arm({ threadId, mode: "after_turn", changes: ["c"], baseRevision: "r1" });
      // The turn-end event arrives but a new turn is already running.
      yield* service.onTurnEnded(threadId);
      assert.equal(h.applied.length, 0);
      const kept = yield* service.get(threadId);
      assert.equal(kept?.state, "refused");
      assert.deepEqual(kept?.changes, ["c"]);
    }),
);

it.effect("refuses on a conflict and keeps the changes", () =>
  Effect.gen(function* () {
    const h = harness(memoryBackend());
    const { service } = yield* h.service;
    h.revision.value = "r2";
    const outcome = yield* service.arm({
      threadId,
      mode: "after_turn",
      changes: ["c"],
      baseRevision: "r1",
    });
    assert.equal(outcome._tag, "Refused");
    assert.equal(h.applied.length, 0);
    assert.deepEqual((yield* service.get(threadId))?.changes, ["c"]);
  }),
);

it.effect("keeps the changes when apply fails or never answers", () =>
  Effect.gen(function* () {
    const failing = harness(memoryBackend(), {
      apply: () => Effect.fail(new PendingApplyError({ message: "disk full" })),
    });
    const a = (yield* failing.service).service;
    const failed = yield* a.arm({ threadId, mode: "now", changes: ["c"], baseRevision: "r1" });
    assert.deepEqual(failed, { _tag: "Refused", armId: failed.armId, reason: "disk full" });
    assert.equal((yield* a.get(threadId))?.state, "refused");

    const entered = yield* Deferred.make<void>();
    const hanging = harness(memoryBackend(), {
      apply: () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
    });
    const b = (yield* hanging.service).service;
    const fiber = yield* Effect.forkChild(
      b.arm({ threadId, mode: "now", changes: ["c"], baseRevision: "r1" }),
    );
    yield* Deferred.await(entered);
    yield* TestClock.adjust("181 seconds");
    const outcome = yield* Fiber.join(fiber);
    assert.equal(outcome._tag, "Refused");
    assert.equal((yield* b.get(threadId))?.state, "refused");
  }),
);

it.effect("a second arm while the first is being written is refused, not interleaved", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<void>();
    const entered = yield* Deferred.make<void>();
    const h = harness(memoryBackend(), {
      apply: () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(gate))),
    });
    const { service } = yield* h.service;
    const first = yield* Effect.forkChild(
      service.arm({ threadId, mode: "now", changes: ["a"], baseRevision: "r1" }),
    );
    yield* Deferred.await(entered);
    const second = yield* service.arm({
      threadId,
      mode: "now",
      changes: ["b"],
      baseRevision: "r1",
    });
    assert.equal(second._tag, "Refused");
    yield* Deferred.succeed(gate, undefined);
    assert.equal((yield* Fiber.join(first))._tag, "Fired");
  }),
);

it.layer(NodeServices.layer)("restart", (it) => {
  it.effect("an armed apply survives a restart and fires once", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "pending-" });
      const file = path.join(dir, "pending.json");
      const open = fileBackend(file).pipe(Effect.provideService(HostProcess.Platform, "linux"));
      const before = harness(yield* open);
      before.running.value = true;
      const first = (yield* before.service).service;
      yield* first.arm({ threadId, mode: "after_turn", changes: ["kept"], baseRevision: "r1" });

      // New process: fresh store and service over the same file, turn no longer running.
      const after = harness(yield* open);
      const second = (yield* after.service).service;
      yield* second.recover();
      yield* second.recover();
      assert.deepEqual(
        after.applied.map((entry) => entry.changes),
        [["kept"]],
      );
      assert.equal(before.applied.length, 0);
    }),
  );
});

it.effect(
  "an apply cut off by a restart is shown as refused with its changes, never fired again",
  () =>
    Effect.gen(function* () {
      const backend = memoryBackend();
      yield* backend.save([
        {
          threadId,
          changes: ["half"],
          mode: "now",
          armId: "a",
          armedAt: 1,
          baseRevision: "r1",
          state: "firing",
        },
      ]);
      const h = harness(backend);
      const { service } = yield* h.service;
      yield* service.recover();
      assert.equal(h.applied.length, 0);
      const kept = yield* service.get(threadId);
      assert.equal(kept?.state, "refused");
      assert.deepEqual(kept?.changes, ["half"]);
    }),
);

it.effect("disarm drops an armed apply so nothing fires", () =>
  Effect.gen(function* () {
    const h = harness(memoryBackend());
    h.running.value = true;
    const { service } = yield* h.service;
    yield* service.arm({ threadId, mode: "after_turn", changes: ["c"], baseRevision: "r1" });
    assert.equal(yield* service.disarm(threadId), true);
    h.running.value = false;
    yield* service.onTurnEnded(threadId);
    assert.equal(h.applied.length, 0);
  }),
);

it.effect(
  "apply now writes against the file as the stopped turn left it, not the client's older revision",
  () =>
    Effect.gen(function* () {
      const running = { value: true };
      const revision = { value: "r1" };
      const h = harness(memoryBackend(), {
        running,
        revision,
        interruptTurn: () =>
          Effect.sync(() => {
            // the stopped turn appended to the file
            revision.value = "r2";
            running.value = false;
          }),
      });
      const { service } = yield* h.service;
      const outcome = yield* service.arm({
        threadId,
        mode: "now",
        changes: ["c"],
        baseRevision: "r1",
      });
      assert.equal(outcome._tag, "Fired");
      assert.equal(h.applied.length, 1);
      assert.equal(h.applied[0]!.baseRevision, REVISION_AT_TURN_END);
    }),
);

it.effect("cancelling while stop is in flight cannot resurrect the apply", () =>
  Effect.gen(function* () {
    const stopping = yield* Deferred.make<void>();
    const stopped = yield* Deferred.make<void>();
    const running = { value: true };
    const h = harness(memoryBackend(), {
      running,
      interruptTurn: () =>
        Effect.gen(function* () {
          yield* Deferred.succeed(stopping, undefined);
          yield* Deferred.await(stopped);
          running.value = false;
        }),
    });
    const { service } = yield* h.service;
    const arm = yield* service
      .arm({ threadId, mode: "now", changes: ["old"], baseRevision: "r1" })
      .pipe(Effect.forkChild);
    yield* Deferred.await(stopping);
    assert.isTrue(yield* service.disarm(threadId));
    yield* Deferred.succeed(stopped, undefined);
    yield* Fiber.join(arm);
    assert.deepEqual(h.applied, []);
  }),
);
