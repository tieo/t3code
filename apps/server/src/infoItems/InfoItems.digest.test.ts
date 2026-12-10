import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { MessageId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as OpenItems from "../openItems/OpenItems.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as InfoItems from "./InfoItems.ts";

const layer = InfoItems.layer.pipe(
  Layer.provideMerge(OpenItems.layer),
  Layer.provideMerge(Layer.mergeAll(SqlitePersistence.layerMemory, NodeCrypto.layer)),
);

const digestBody = {
  asks: [{ id: "U1", messageId: MessageId.make("m-typed") }],
  parts: [],
  blocks: [],
};

it.effect(
  "a digest is pending until its run's answer lands, and only the newest run's is kept",
  () =>
    Effect.gen(function* () {
      const infos = yield* InfoItems.InfoItems;
      const thread = ThreadId.make("thread-digest");
      const begin = (run: string, endedAt: string) =>
        infos.beginDigest({
          threadId: thread,
          runId: run,
          endedAt,
          messageIds: [MessageId.make(`m-${run}`)],
        });
      const held = Effect.map(infos.listLive(), (list) =>
        list.digests?.map((digest) => [digest.runId as string, digest.status] as const),
      );
      assert.isTrue(yield* begin("run-a", "2026-12-10T10:00:00.000Z"));
      assert.deepStrictEqual(yield* held, [["run-a", "pending"]]);
      // The same run twice is recorded once.
      assert.isFalse(yield* begin("run-a", "2026-12-10T10:00:00.000Z"));
      // A newer run completes while the first digest is still being made.
      assert.isTrue(yield* begin("run-b", "2026-12-10T10:05:00.000Z"));
      // The first run's late answer is dropped; the newest run's answer is kept, once.
      assert.isFalse(
        yield* infos.finishDigest({
          runId: "run-a",
          status: "ready",
          model: "m",
          digest: digestBody,
        }),
      );
      assert.isTrue(
        yield* infos.finishDigest({
          runId: "run-b",
          status: "ready",
          model: "haiku",
          digest: digestBody,
        }),
      );
      assert.isFalse(yield* infos.finishDigest({ runId: "run-b", status: "failed" }));
      assert.deepStrictEqual(yield* held, [["run-b", "ready"]]);
      // A run that completed earlier than the held one never replaces it.
      assert.isFalse(yield* begin("run-old", "2026-12-10T09:00:00.000Z"));
      assert.deepStrictEqual(yield* held, [["run-b", "ready"]]);
    }).pipe(Effect.provide(layer)),
);

it.effect("a skipped turn is recorded with its run, and a newer run's digest replaces it", () =>
  Effect.gen(function* () {
    const infos = yield* InfoItems.InfoItems;
    const thread = ThreadId.make("thread-digest-skipped");
    const held = Effect.map(infos.listLive(), (list) =>
      list.digests
        ?.filter((digest) => digest.threadId === thread)
        .map((digest) => [digest.runId as string, digest.status] as const),
    );
    assert.isTrue(
      yield* infos.skipDigest({
        threadId: thread,
        runId: "run-s1",
        endedAt: "2026-12-10T10:00:00.000Z",
      }),
    );
    assert.deepStrictEqual(yield* held, [["run-s1", "skipped"]]);
    // The same run twice, and an older run, change nothing.
    assert.isFalse(
      yield* infos.skipDigest({
        threadId: thread,
        runId: "run-s1",
        endedAt: "2026-12-10T10:00:00.000Z",
      }),
    );
    assert.isFalse(
      yield* infos.skipDigest({
        threadId: thread,
        runId: "run-s0",
        endedAt: "2026-12-10T09:00:00.000Z",
      }),
    );
    // A later run that is digested takes the thread.
    assert.isTrue(
      yield* infos.beginDigest({
        threadId: thread,
        runId: "run-s2",
        endedAt: "2026-12-10T11:00:00.000Z",
        messageIds: [],
      }),
    );
    assert.deepStrictEqual(yield* held, [["run-s2", "pending"]]);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "a digest without an answer is stored failed, and a deleted thread loses its digest",
  () =>
    Effect.gen(function* () {
      const infos = yield* InfoItems.InfoItems;
      const thread = ThreadId.make("thread-digest-failed");
      yield* infos.beginDigest({
        threadId: thread,
        runId: "run-f",
        endedAt: "2026-12-10T10:00:00.000Z",
        messageIds: [],
      });
      assert.isTrue(yield* infos.finishDigest({ runId: "run-f", status: "failed" }));
      const digest = (yield* infos.listLive()).digests?.find((entry) => entry.threadId === thread);
      assert.deepStrictEqual([digest?.status, digest?.parts], ["failed", []]);
      yield* infos.endThread(thread, "deleted");
      assert.isUndefined(
        (yield* infos.listLive()).digests?.find((entry) => entry.threadId === thread),
      );
    }).pipe(Effect.provide(layer)),
);

it.effect("a live stream carries a digest once pending and again once ready", () =>
  Effect.gen(function* () {
    const infos = yield* InfoItems.InfoItems;
    const thread = ThreadId.make("thread-digest-stream");
    const events = yield* infos.subscribeLive({ digests: true }).pipe(
      Stream.takeUntil((event) =>
        (event.digests ?? []).some((d) => d.threadId === thread && d.status === "ready"),
      ),
      Stream.runCollect,
      Effect.forkChild,
    );
    yield* Effect.yieldNow;
    yield* infos.beginDigest({
      threadId: thread,
      runId: "run-s",
      endedAt: "2026-12-10T10:00:00.000Z",
      messageIds: [],
    });
    yield* Effect.yieldNow;
    yield* infos.finishDigest({ runId: "run-s", status: "ready", model: "m", digest: digestBody });
    const got = Array.from(yield* Fiber.join(events));
    const statuses = got.flatMap((event) =>
      (event.digests ?? []).filter((d) => d.threadId === thread).map((d) => d.status),
    );
    assert.strictEqual(statuses.at(-1), "ready");
    assert.isTrue(statuses.length <= 2);
  }).pipe(Effect.provide(layer)),
);

it.effect("a ready digest keeps its title and a question's ask and options through storage", () =>
  Effect.gen(function* () {
    const infos = yield* InfoItems.InfoItems;
    const thread = ThreadId.make("thread-digest-question");
    yield* infos.beginDigest({
      threadId: thread,
      runId: "run-q",
      endedAt: "2026-12-10T10:00:00.000Z",
      messageIds: [],
    });
    const part = {
      kind: "question" as const,
      answers: null,
      topic: "SSD rule",
      headline: "Allow a PCIe 3.0 drive?",
      blocks: [],
      focus: null,
      facts: [],
      state: "waiting_on_user" as const,
      user_action: null,
      ask: "Should I allow a PCIe 3.0 drive?",
      options: [
        { label: "Allow it", detail: "Lets cheaper drives through", recommended: false },
        { label: "Keep the rule", detail: null, recommended: true },
      ],
    };
    yield* infos.finishDigest({
      runId: "run-q",
      status: "ready",
      model: "m",
      digest: { ...digestBody, title: "One decision: the SSD rule", parts: [part] },
    });
    const digest = (yield* infos.listLive()).digests?.find((entry) => entry.threadId === thread);
    assert.strictEqual(digest?.title, "One decision: the SSD rule");
    assert.deepStrictEqual(digest?.parts, [part]);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "digests ride the live stream only for a subscriber that asks, and only once changed",
  () =>
    Effect.gen(function* () {
      const infos = yield* InfoItems.InfoItems;
      const thread = ThreadId.make("thread-digest-flag");
      const take = (digests: boolean, count: number) =>
        infos
          .subscribeLive({ digests })
          .pipe(Stream.take(count), Stream.runCollect, Effect.forkChild);
      yield* infos.beginDigest({
        threadId: thread,
        runId: "run-flag",
        endedAt: "2026-12-10T10:00:00.000Z",
        messageIds: [],
      });
      const asking = yield* take(true, 3);
      const quiet = yield* take(false, 2);
      yield* Effect.yieldNow;
      yield* infos.tell({ threadId: null, input: { kind: "failure", key: "k", text: "slot" } });
      yield* infos.finishDigest({
        runId: "run-flag",
        status: "ready",
        model: "m",
        digest: digestBody,
      });
      const events = Array.from(yield* Fiber.join(asking));
      const plain = Array.from(yield* Fiber.join(quiet));
      assert.deepStrictEqual(
        plain.flatMap((event) => event.digests ?? []).map((digest) => digest.threadId),
        [],
      );
      assert.deepStrictEqual(
        events.map((event) => [event.kind, (event.digests ?? []).map((digest) => digest.status)]),
        [
          ["snapshot", ["pending"]],
          // The item change alone does not resend the digest; its finish does, once.
          ["delta", []],
          ["delta", ["ready"]],
        ],
      );
    }).pipe(Effect.provide(layer)),
);

it.effect("an archived thread loses its digest, and a digest older than 7 days is pruned", () =>
  Effect.gen(function* () {
    const infos = yield* InfoItems.InfoItems;
    const begin = (id: string, endedAt: string) =>
      infos.beginDigest({
        threadId: ThreadId.make(id),
        runId: `run-${id}`,
        endedAt,
        messageIds: [],
      });
    const held = Effect.map(infos.listLive(), (list) =>
      (list.digests ?? []).map((digest) => digest.threadId as string).toSorted(),
    );
    yield* begin("archived", "1970-01-09T00:00:00.000Z");
    yield* begin("old", "1970-01-02T00:00:00.000Z");
    yield* begin("fresh", "1970-01-09T00:00:00.000Z");
    yield* infos.endThread(ThreadId.make("archived"), "archived");
    assert.deepStrictEqual(yield* held, ["fresh", "old"]);
    // Ten days in: "old" ended 8 days ago, "fresh" 1 day ago.
    yield* TestClock.adjust("10 days");
    yield* infos.prune();
    assert.deepStrictEqual(yield* held, ["fresh"]);
  }).pipe(Effect.provide(layer)),
);

it.effect("a digest deleted with its thread is sent as removed in the next delta", () =>
  Effect.gen(function* () {
    const infos = yield* InfoItems.InfoItems;
    const thread = ThreadId.make("thread-digest-removed");
    yield* infos.beginDigest({
      threadId: thread,
      runId: "run-removed",
      endedAt: "2026-12-10T10:00:00.000Z",
      messageIds: [],
    });
    const events = yield* infos
      .subscribeLive({ digests: true })
      .pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);
    yield* Effect.yieldNow;
    yield* infos.endThread(thread, "archived");
    const [snapshot, delta] = Array.from(yield* Fiber.join(events));
    assert.deepStrictEqual(
      snapshot?.digests?.map((entry) => entry.threadId),
      [thread],
    );
    assert.deepStrictEqual(delta?.kind === "delta" ? delta.removedDigests : undefined, [thread]);
  }).pipe(Effect.provide(layer)),
);
