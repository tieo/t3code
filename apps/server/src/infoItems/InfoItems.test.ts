import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as OpenItems from "../openItems/OpenItems.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as InfoItems from "./InfoItems.ts";

const asker = ThreadId.make("thread-asker");
const worker = ThreadId.make("thread-worker");

const layer = InfoItems.layer.pipe(
  Layer.provideMerge(OpenItems.layer),
  Layer.provideMerge(Layer.mergeAll(SqlitePersistence.layerMemory, NodeCrypto.layer)),
);

/** What a sweep alerts: listed, then claimed as its alert went out. */
const takeOverdue = Effect.gen(function* () {
  const infos = yield* InfoItems.InfoItems;
  const { slots } = yield* infos.overdue();
  yield* infos.claimOverdue({ slots: slots.map((item) => item.itemId), owed: [] });
  return slots;
});
const takeOwedOverdue = Effect.gen(function* () {
  const infos = yield* InfoItems.InfoItems;
  const { owed } = yield* infos.overdue();
  yield* infos.claimOverdue({ slots: [], owed });
  return owed;
});

const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));
const inMinutes = (minutes: number) =>
  DateTime.now.pipe(Effect.map((now) => DateTime.formatIso(DateTime.add(now, { minutes }))));

it.layer(layer)("InfoItems", (it) => {
  it.effect("reads only the requested live decision without answering it", () =>
    Effect.gen(function* () {
      const infos = yield* InfoItems.InfoItems;
      const request = yield* (yield* OpenItems.OpenItems).create({
        text: "Move the waiting jobs",
        kind: "request",
        askerThreadId: asker,
      });
      const { itemId } = yield* infos.tell({
        threadId: asker,
        input: {
          kind: "decide",
          about: request.itemId,
          text: "Which queue?",
          options: ["Local", "Remote"],
        },
      });
      const separate = yield* infos.tell({
        threadId: asker,
        input: {
          kind: "decide",
          text: "Separate decision",
          options: ["Yes", "No"],
        },
      });
      const prompt = yield* infos.decisionPrompt(itemId);
      assert.include(prompt, "Move the waiting jobs");
      assert.include(prompt, "Which queue?");
      assert.include(prompt, "Remote");
      assert.notInclude(prompt, "Separate decision");
      yield* infos.decisionPrompt(itemId);
      yield* infos.markDone([itemId, separate.itemId]);
      yield* (yield* OpenItems.OpenItems).close({ itemId: request.itemId, resolution: "done" });
      const closed = yield* Effect.result(infos.decisionPrompt(itemId));
      assert.strictEqual(closed._tag === "Failure" && closed.failure._tag, "InfoItemRefusedError");
    }),
  );

  it.effect("a result lands on its request and goes stored, delivered, seen", () =>
    Effect.gen(function* () {
      const openItems = yield* OpenItems.OpenItems;
      const infos = yield* InfoItems.InfoItems;
      const requestText = "find what the server was doing";
      const request = yield* openItems.create({
        text: requestText,
        kind: "request",
        askerThreadId: asker,
        blockedOnThreadId: worker,
      });
      const told = yield* infos.tell({
        threadId: worker,
        input: {
          kind: "result",
          text: "Cause found.",
          zenContext: requestText,
          about: request.itemId,
        },
      });
      assert.strictEqual(told.state, "stored");
      assert.strictEqual(told.answers, request.itemId);

      yield* infos.markDelivered([told.itemId]);
      const delivered = (yield* infos.listLive()).items.find((item) => item.itemId === told.itemId);
      assert.strictEqual(delivered?.state, "delivered");
      assert.strictEqual(delivered?.about, request.itemId);
      assert.strictEqual(delivered?.zenContext, requestText);

      yield* infos.markSeen([told.itemId]);
      // Seen once is seen on every client: the state lives on the server.
      const seen = (yield* infos.listLive()).items.find((item) => item.itemId === told.itemId);
      assert.strictEqual(seen?.state, "seen");
      // A later delivery never moves it back.
      yield* infos.markDelivered([told.itemId]);
      const states = yield* infos.statesAbout([request.itemId]);
      assert.deepStrictEqual(
        states.get(request.itemId)?.map((state) => state.state),
        ["seen"],
      );
    }),
  );

  it.effect("refuses a result about an item that is closed or unknown", () =>
    Effect.gen(function* () {
      const infos = yield* InfoItems.InfoItems;
      const refused = yield* infos
        .tell({
          threadId: worker,
          input: { kind: "result", text: "Done.", about: "open-item:missing" as never },
        })
        .pipe(Effect.flip);
      assert.strictEqual(refused._tag, "InfoItemRefusedError");
    }),
  );

  it.effect("one slot per key: a newer item replaces the older and keeps its eta history", () =>
    Effect.gen(function* () {
      const infos = yield* InfoItems.InfoItems;
      const first = yield* infos.tell({
        threadId: worker,
        input: {
          kind: "result",
          key: "deploy:host-a",
          text: "Release building",
          eta: yield* inMinutes(60),
        },
      });
      yield* TestClock.adjust("10 minutes");
      const slipped = yield* inMinutes(120);
      const second = yield* infos.tell({
        threadId: worker,
        input: { kind: "result", key: "deploy:host-a", text: "Tests running", eta: slipped },
      });
      assert.deepStrictEqual(second.replaced, { itemId: first.itemId, state: "stored" });

      const live = (yield* infos.listLive()).items.filter((item) => item.key === "deploy:host-a");
      assert.strictEqual(live.length, 1);
      assert.strictEqual(live[0]?.text, "Tests running");
      assert.strictEqual(live[0]?.eta, slipped);
      assert.strictEqual(live[0]?.etaKind, "estimate");
      assert.deepStrictEqual(
        live[0]?.etaHistory?.map((change) => change.etaKind),
        ["estimate"],
      );
      assert.deepStrictEqual(
        live[0]?.earlier?.map((earlier) => earlier.text),
        ["Release building"],
      );

      // A step without an eta has none: an old eta is never carried into a state it may not fit.
      yield* TestClock.adjust("1 minute");
      yield* infos.tell({
        threadId: worker,
        input: { kind: "result", key: "deploy:host-a", text: "Uploading" },
      });
      const kept = (yield* infos.listLive()).items.find((item) => item.key === "deploy:host-a");
      assert.isUndefined(kept?.eta);

      yield* infos.tell({
        threadId: worker,
        input: { kind: "result", key: "deploy:host-a", text: "Live", ended: true },
      });
      const after = (yield* infos.listLive()).items.filter((item) => item.key === "deploy:host-a");
      assert.deepStrictEqual(after, []);
    }),
  );

  it.effect("a state T3 knows the end of takes that end, marked known", () =>
    Effect.gen(function* () {
      const infos = yield* InfoItems.InfoItems;
      const resetsAt = yield* inMinutes(300);
      const told = yield* infos.tell({
        threadId: worker,
        input: { kind: "failure", key: "limit:codex", text: "Codex usage limit" },
        knownEta: resetsAt,
      });
      assert.strictEqual(told.eta, resetsAt);
      assert.strictEqual(told.etaKind, "known");

      // An agent's own guess never reads as known.
      const guessed = yield* infos.tell({
        threadId: worker,
        input: { kind: "result", key: "crawl", text: "Crawling", eta: resetsAt },
      });
      assert.strictEqual(guessed.etaKind, "estimate");
    }),
  );

  it.effect("estimates the end of a keyed state from how long it took before", () =>
    Effect.gen(function* () {
      const infos = yield* InfoItems.InfoItems;
      for (const minutes of [20, 40]) {
        yield* infos.tell({
          threadId: worker,
          input: { kind: "result", key: "build", text: "Go" },
        });
        yield* TestClock.adjust(`${minutes} minutes`);
        yield* infos.tell({
          threadId: worker,
          input: { kind: "result", key: "build", text: "Built", ended: true },
        });
      }
      const started = yield* nowIso;
      const told = yield* infos.tell({
        threadId: worker,
        input: { kind: "result", key: "build", text: "Go" },
      });
      assert.strictEqual(told.etaKind, "estimate");
      // The median of 20 and 40 minutes.
      assert.strictEqual(
        told.eta,
        DateTime.formatIso(DateTime.add(DateTime.makeUnsafe(started), { minutes: 30 })),
      );
    }),
  );

  it.effect("a slot past its eta is overdue once, and that is a felt miss", () =>
    Effect.gen(function* () {
      const infos = yield* InfoItems.InfoItems;
      yield* infos.tell({
        threadId: worker,
        input: { kind: "result", key: "seat:work", text: "Resets", eta: yield* inMinutes(5) },
        model: "model-a",
      });
      assert.deepStrictEqual(yield* takeOverdue, []);
      yield* TestClock.adjust("6 minutes");
      // Listing claims nothing: an alert that could not go out is listed again next sweep.
      const listed = (yield* infos.overdue()).slots.filter((item) => item.key === "seat:work");
      assert.strictEqual(listed.length, 1);
      assert.strictEqual(
        (yield* infos.missRates()).find((row) => row.model === "model-a")?.feltMissesToday ?? 0,
        0,
      );
      const overdue = yield* takeOverdue;
      assert.deepStrictEqual(
        overdue.map((item) => [item.key, item.threadId]),
        [["seat:work", worker]],
      );
      assert.deepStrictEqual(yield* takeOverdue, []);
      const rate = (yield* infos.missRates()).find((row) => row.model === "model-a");
      assert.strictEqual(rate?.feltMissesToday, 1);
    }),
  );

  it.effect("a wait already overdue when overdue alerts began never alerts or counts", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const openItems = yield* OpenItems.OpenItems;
      const infos = yield* InfoItems.InfoItems;
      const owner = ThreadId.make("thread-before-baseline");
      const slot = yield* infos.tell({
        threadId: owner,
        input: { kind: "result", key: "old:slot", text: "Old", eta: yield* inMinutes(5) },
        model: "model-old",
      });
      const request = yield* openItems.create({
        text: "an old request",
        kind: "request",
        askerThreadId: asker,
        blockedOnThreadId: owner,
      });
      yield* openItems.progress({
        itemId: request.itemId,
        note: "On it",
        byThreadId: owner,
        waitUntil: yield* inMinutes(5),
      });
      // Both waits passed before the baseline the store recorded when it first ran.
      const before = "1969-12-31T00:00:00.000Z";
      yield* sql`UPDATE info_items SET eta = ${before} WHERE item_id = ${slot.itemId}`;
      yield* sql`UPDATE open_items SET wait_until = ${before} WHERE item_id = ${request.itemId}`;
      yield* TestClock.adjust("10 minutes");
      const { slots, owed } = yield* infos.overdue();
      assert.deepStrictEqual(
        slots.filter((item) => item.threadId === owner),
        [],
      );
      assert.deepStrictEqual(
        owed.filter((item) => item.ownerThreadId === owner),
        [],
      );
      assert.strictEqual(
        (yield* infos.missRates()).find((row) => row.model === "model-old")?.feltMissesToday ?? 0,
        0,
      );
    }),
  );

  it.effect("a turn that ends without telling shows on the requests its thread owns", () =>
    Effect.gen(function* () {
      const openItems = yield* OpenItems.OpenItems;
      const infos = yield* InfoItems.InfoItems;
      const owner = ThreadId.make("thread-owner");
      yield* openItems.create({
        text: "release the fork",
        kind: "request",
        askerThreadId: asker,
        blockedOnThreadId: owner,
      });
      yield* infos.recordTurnEnd({
        runId: "run-1",
        threadId: owner,
        model: "model-b",
        told: false,
        lastMessage: "Fixed on main.",
      });
      const ended = (yield* infos.listLive()).turnEnds.find((end) => end.threadId === owner);
      assert.strictEqual(ended?.lastMessage, "Fixed on main.");

      yield* infos.recordTurnEnd({
        runId: "run-2",
        threadId: owner,
        model: "model-b",
        told: true,
        lastMessage: "Released.",
      });
      assert.isUndefined((yield* infos.listLive()).turnEnds.find((end) => end.threadId === owner));
    }),
  );

  it.effect("inferred items show only for a model whose misses crossed the line", () =>
    Effect.gen(function* () {
      const infos = yield* InfoItems.InfoItems;
      const thread = ThreadId.make("thread-model-c");
      const turn = (index: number, told: boolean) =>
        infos.recordTurnEnd({
          runId: `run-c-${index}`,
          threadId: thread,
          model: "model-c",
          told,
          lastMessage: "Done.",
        });
      for (let index = 0; index < 9; index += 1) yield* turn(index, true);
      yield* turn(9, false);
      const inferred = yield* infos.recordLabel({
        runId: "run-c-9",
        label: "miss",
        inferred: { kind: "result", text: "Done." },
      });
      // One miss in ten is not over 10 %: shadow only.
      const hidden = (yield* infos.listLive()).items.find((item) => item.source === "inferred");
      assert.isUndefined(hidden);
      assert.strictEqual(
        (yield* infos.missRates()).find((row) => row.model === "model-c")?.showing,
        false,
      );

      yield* turn(10, false);
      yield* infos.recordLabel({
        runId: "run-c-10",
        label: "miss",
        inferred: { kind: "result", text: "Shipped." },
      });
      const rate = (yield* infos.missRates()).find((row) => row.model === "model-c");
      assert.strictEqual(rate?.showing, true);
      assert.strictEqual(rate?.misses, 2);
      const shown = (yield* infos.listLive()).items.filter((item) => item.source === "inferred");
      assert.strictEqual(shown.length, 2);

      // "Not a result" hides it and counts against the check.
      yield* infos.notAResult(inferred!.itemId);
      const after = yield* infos.missRates();
      assert.strictEqual(after.find((row) => row.model === "model-c")?.falsePositives, 1);
      assert.strictEqual(after.find((row) => row.model === "model-c")?.misses, 1);
      assert.isUndefined(
        (yield* infos.listLive()).items.find((item) => item.itemId === inferred!.itemId),
      );
    }),
  );

  it.effect("a decision is done once answered, with the option kept", () =>
    Effect.gen(function* () {
      const infos = yield* InfoItems.InfoItems;
      const told = yield* infos.tell({
        threadId: worker,
        input: {
          kind: "decide",
          text: "Ship now?",
          options: ["Now", "With the release"],
          zenContext: "Now restarts the server. Friday uses the planned restart.",
        },
      });
      const pending = (yield* infos.listLive()).items.find((item) => item.itemId === told.itemId);
      assert.strictEqual(
        pending?.zenContext,
        "Now restarts the server. Friday uses the planned restart.",
      );
      const answered = yield* infos.answer(told.itemId, { option: "With the release" });
      assert.strictEqual(answered.threadId, worker);
      const live = (yield* infos.listLive()).items.find((item) => item.itemId === told.itemId);
      assert.isUndefined(live);
      const refused = yield* infos.answer(told.itemId, { option: "Maybe" }).pipe(Effect.flip);
      assert.strictEqual(refused._tag, "InfoItemRefusedError");
    }),
  );

  it.effect(
    "an overdue slot alerts once: a later step without an eta never carries the past one",
    () =>
      Effect.gen(function* () {
        const infos = yield* InfoItems.InfoItems;
        yield* infos.tell({
          threadId: worker,
          input: { kind: "result", key: "crawl:once", text: "Crawling", eta: yield* inMinutes(5) },
          model: "model-d",
        });
        yield* TestClock.adjust("6 minutes");
        assert.strictEqual((yield* takeOverdue).length, 1);
        yield* infos.tell({
          threadId: worker,
          input: { kind: "result", key: "crawl:once", text: "Still crawling" },
          model: "model-d",
        });
        yield* TestClock.adjust("2 minutes");
        assert.deepStrictEqual(yield* takeOverdue, []);
        const rate = (yield* infos.missRates()).find((row) => row.model === "model-d");
        assert.strictEqual(rate?.feltMissesToday, 1);
      }),
  );

  it.effect("an end T3 estimated itself never alerts or counts against the model", () =>
    Effect.gen(function* () {
      const infos = yield* InfoItems.InfoItems;
      for (const minutes of [10, 20]) {
        yield* infos.tell({
          threadId: worker,
          input: { kind: "result", key: "build:est", text: "Go" },
          model: "model-e",
        });
        yield* TestClock.adjust(`${minutes} minutes`);
        yield* infos.tell({
          threadId: worker,
          input: { kind: "result", key: "build:est", text: "Built", ended: true },
          model: "model-e",
        });
      }
      const told = yield* infos.tell({
        threadId: worker,
        input: { kind: "result", key: "build:est", text: "Go" },
        model: "model-e",
      });
      assert.strictEqual(told.etaKind, "estimate");
      yield* TestClock.adjust("30 minutes");
      assert.deepStrictEqual(yield* takeOverdue, []);
      const rate = (yield* infos.missRates()).find((row) => row.model === "model-e");
      assert.strictEqual(rate?.feltMissesToday ?? 0, 0);
    }),
  );

  it.effect("an answer comes back with the question it settled and the words as given", () =>
    Effect.gen(function* () {
      const infos = yield* InfoItems.InfoItems;
      const told = yield* infos.tell({
        threadId: worker,
        input: {
          kind: "decide",
          text: "May T3 stop for the rename, and when?",
          options: ["Tonight", "Later"],
        },
      });
      const picked = yield* infos.answer(told.itemId, { option: "Tonight" });
      assert.deepStrictEqual(picked, {
        threadId: worker,
        question: "May T3 stop for the rename, and when?",
        about: null,
        words: "Tonight",
      });
      const typed = yield* infos.tell({
        threadId: worker,
        input: { kind: "decide", text: "Which host first?", options: ["host-a", "host-b"] },
      });
      const reply = yield* infos.answer(typed.itemId, { reply: "  nasx2 first, then both  " });
      assert.strictEqual(reply.question, "Which host first?");
      assert.strictEqual(reply.words, "  nasx2 first, then both  ");
    }),
  );

  it.effect("a decision answered from two devices at once is answered once", () =>
    Effect.gen(function* () {
      const infos = yield* InfoItems.InfoItems;
      const told = yield* infos.tell({
        threadId: worker,
        input: { kind: "decide", text: "Ship?", options: ["Now", "Later"] },
      });
      const results = yield* Effect.all(
        [
          Effect.result(infos.answer(told.itemId, { option: "Now" })),
          Effect.result(infos.answer(told.itemId, { option: "Later" })),
        ],
        { concurrency: "unbounded" },
      );
      assert.strictEqual(results.filter((result) => result._tag === "Success").length, 1);
      const loser = results.find((result) => result._tag === "Failure");
      assert.strictEqual(
        loser?._tag === "Failure" ? loser.failure.message : undefined,
        "This decision was already answered.",
      );
    }),
  );

  it.effect("a dismissed limit slot stays dismissed until its reset changes", () =>
    Effect.gen(function* () {
      const infos = yield* InfoItems.InfoItems;
      const resetAt = yield* inMinutes(120);
      assert.isTrue(yield* infos.limitSlotNeeded("limit:seat-x", resetAt));
      yield* infos.tell({
        threadId: null,
        source: "t3",
        input: { kind: "failure", key: "limit:seat-x", text: "Seat X" },
        knownEta: resetAt,
      });
      assert.isFalse(yield* infos.limitSlotNeeded("limit:seat-x", resetAt));
      yield* infos.endKey("limit:seat-x");
      assert.isFalse(yield* infos.limitSlotNeeded("limit:seat-x", resetAt));
      assert.isTrue(yield* infos.limitSlotNeeded("limit:seat-x", yield* inMinutes(300)));
    }),
  );

  it.effect("old ended items and turns are pruned, the latest per key and thread kept", () =>
    Effect.gen(function* () {
      const infos = yield* InfoItems.InfoItems;
      const thread = ThreadId.make("thread-prune");
      for (let index = 1; index <= 12; index += 1) {
        yield* infos.tell({
          threadId: thread,
          input: { kind: "result", key: "prune:key", text: `Step ${index}` },
        });
      }
      for (const index of [1, 2, 3]) {
        yield* infos.recordTurnEnd({
          runId: `run-prune-${index}`,
          threadId: thread,
          model: "model-p",
          told: true,
          lastMessage: "Done.",
        });
      }
      yield* infos.tell({ threadId: thread, input: { kind: "result", text: "Lone, old" } });
      yield* TestClock.adjust("40 days");
      const pruned = yield* infos.prune();
      // At least two steps beyond the ten a key keeps, the old lone result and two old turns.
      assert.isAtLeast(pruned.items, 3);
      assert.isAtLeast(pruned.turns, 2);
      const live = (yield* infos.listLive()).items.filter((item) => item.key === "prune:key");
      assert.deepStrictEqual(
        live.map((item) => item.text),
        ["Step 12"],
      );
    }),
  );

  it.effect("a subscriber gets the list once, then only what changed", () =>
    Effect.gen(function* () {
      const infos = yield* InfoItems.InfoItems;
      const subscribed = yield* Deferred.make<void>();
      const events = yield* Effect.forkChild(
        infos.subscribeLive().pipe(
          Stream.tap(() => Deferred.succeed(subscribed, undefined)),
          Stream.take(2),
          Stream.runCollect,
        ),
      );
      yield* Deferred.await(subscribed);
      const told = yield* infos.tell({
        threadId: worker,
        input: { kind: "result", text: "A delta of one" },
      });
      const [first, second] = yield* Fiber.join(events);
      assert.strictEqual(first?.kind, "snapshot");
      assert.strictEqual(second?.kind, "delta");
      if (second?.kind === "delta") {
        assert.deepStrictEqual(
          second.upserted.map((item) => item.itemId),
          [told.itemId],
        );
        assert.deepStrictEqual(second.removed, []);
        assert.isUndefined(second.turnEnds);
      }
    }),
  );
  it.effect("a keyed result retires only its own current status", () =>
    Effect.gen(function* () {
      const infos = yield* InfoItems.InfoItems;
      const session = ThreadId.make("keyed-session");
      const other = ThreadId.make("keyed-other");
      const key = "probe-pasted-image";
      const pending = { kind: "status", text: "Checking image", key } as const;
      const result = { kind: "result", text: "Image verified", key } as const;
      const statuses = () =>
        infos
          .listLive()
          .pipe(
            Effect.map((live) =>
              live.items.filter((item) => item.kind === "status").map((item) => item.itemId),
            ),
          );
      const unrelated = yield* infos.tell({ threadId: other, input: pending });
      yield* infos.tell({ threadId: session, input: pending });
      yield* infos.tell({ threadId: session, input: result });
      assert.deepStrictEqual(yield* statuses(), [unrelated.itemId]);
      const next = yield* infos.tell({ threadId: session, input: { ...pending, key: "next" } });
      yield* infos.tell({ threadId: session, input: result });
      assert.include(yield* statuses(), next.itemId);
    }),
  );

  it.effect("a status belongs to its session: the newer replaces the older, ended clears it", () =>
    Effect.gen(function* () {
      const infos = yield* InfoItems.InfoItems;
      const session = ThreadId.make("thread-status");
      const other = ThreadId.make("thread-status-other");
      const refused = yield* infos
        .tell({ threadId: null, input: { kind: "status", text: "Deploying" } })
        .pipe(Effect.flip);
      assert.strictEqual(refused._tag, "InfoItemRefusedError");

      const firstEta = yield* inMinutes(30);
      const first = yield* infos.tell({
        threadId: session,
        input: { kind: "status", text: "Release build running", eta: firstEta },
      });
      yield* infos.tell({ threadId: other, input: { kind: "status", text: "Crawling" } });
      yield* TestClock.adjust("10 minutes");
      const second = yield* infos.tell({
        threadId: session,
        input: { kind: "status", text: "Tests running", eta: yield* inMinutes(20) },
      });
      assert.deepStrictEqual(second.replaced, { itemId: first.itemId, state: "stored" });
      const statusOf = (threadId: ThreadId) =>
        infos
          .listLive()
          .pipe(
            Effect.map((live) =>
              live.items.filter((item) => item.kind === "status" && item.threadId === threadId),
            ),
          );
      const live = yield* statusOf(session);
      assert.deepStrictEqual(
        live.map((item) => item.text),
        ["Tests running"],
      );
      // The eta history reads each earlier status with the eta it had.
      assert.deepStrictEqual(
        live[0]?.earlier?.map((earlier) => [earlier.text, earlier.eta]),
        [["Release build running", firstEta]],
      );
      assert.strictEqual((yield* statusOf(other)).length, 1);

      yield* infos.tell({
        threadId: session,
        input: { kind: "status", text: "Done", ended: true },
      });
      assert.deepStrictEqual(yield* statusOf(session), []);
      assert.strictEqual((yield* statusOf(other)).length, 1);
    }),
  );

  it.effect(
    "a phone step stays until its session ends it, moves on, archives or passes its eta",
    () =>
      Effect.gen(function* () {
        const infos = yield* InfoItems.InfoItems;
        const session = ThreadId.make("thread-phone");
        const other = ThreadId.make("thread-phone-other");
        const phoneStepsOf = (threadId: ThreadId) =>
          infos
            .listLive()
            .pipe(
              Effect.map((live) =>
                live.items.filter((item) => item.step === "phone" && item.threadId === threadId),
              ),
            );
        const askPhone = (threadId: ThreadId, key?: string) =>
          infos.tell({
            threadId,
            input: {
              kind: "act",
              text: "Type the code from the text message.",
              url: "https://forms.example/p/1",
              step: "phone",
              ...(key === undefined ? {} : { key }),
            },
          });

        yield* askPhone(session, "sign-in:bank");
        yield* askPhone(other);
        assert.deepStrictEqual(
          (yield* phoneStepsOf(session)).map((item) => [item.kind, item.step, item.state]),
          [["act", "phone", "stored"]],
        );
        // A result of another session leaves it.
        yield* infos.tell({ threadId: worker, input: { kind: "result", text: "Elsewhere." } });
        assert.strictEqual((yield* phoneStepsOf(session)).length, 1);
        // The caller ends it with its key.
        yield* infos.tell({
          threadId: session,
          input: {
            kind: "act",
            key: "sign-in:bank",
            text: "Signed in.",
            url: "https://forms.example/p/1",
            ended: true,
          },
        });
        assert.deepStrictEqual(yield* phoneStepsOf(session), []);

        // Or the session moves on: its next status ends the step, another session's stays.
        yield* askPhone(session);
        yield* infos.tell({ threadId: session, input: { kind: "status", text: "Paying" } });
        assert.deepStrictEqual(yield* phoneStepsOf(session), []);
        assert.strictEqual((yield* phoneStepsOf(other)).length, 1);

        // A new act replaces it the same way.
        yield* askPhone(session);
        yield* infos.tell({
          threadId: session,
          input: { kind: "act", text: "Approve the payment.", url: "https://pay.example/" },
        });
        const acts = (yield* infos.listLive()).items.filter(
          (item) => item.kind === "act" && item.threadId === session,
        );
        assert.deepStrictEqual(
          acts.map((item) => [item.text, item.step]),
          [["Approve the payment.", undefined]],
        );

        // The session's next result or failure ends it: it moved on past the phone.
        for (const kind of ["result", "failure"] as const) {
          yield* askPhone(session);
          yield* infos.tell({ threadId: session, input: { kind, text: "Form sent." } });
          assert.deepStrictEqual(yield* phoneStepsOf(session), []);
        }

        // A step with an eta ends once it passes, and alerts nobody.
        yield* infos.tell({
          threadId: session,
          input: {
            kind: "act",
            key: "sign-in:eta",
            text: "Approve in the bank app.",
            url: "https://forms.example/p/2",
            step: "phone",
            eta: yield* inMinutes(5),
          },
        });
        yield* infos.endPastPhoneSteps();
        assert.strictEqual((yield* phoneStepsOf(session)).length, 1);
        yield* TestClock.adjust("6 minutes");
        yield* infos.endPastPhoneSteps();
        assert.deepStrictEqual(yield* phoneStepsOf(session), []);
        assert.deepStrictEqual(
          (yield* infos.overdue()).slots.filter((item) => item.threadId === session),
          [],
        );

        // Archiving or deleting the session ends it.
        yield* askPhone(session);
        yield* infos.endThread(session, "archived");
        assert.deepStrictEqual(yield* phoneStepsOf(session), []);
        assert.strictEqual((yield* phoneStepsOf(other)).length, 1);
      }),
  );

  it.effect("a status past its own eta alerts its session once", () =>
    Effect.gen(function* () {
      const infos = yield* InfoItems.InfoItems;
      const session = ThreadId.make("thread-status-overdue");
      yield* infos.tell({
        threadId: session,
        input: { kind: "status", text: "Deploying", eta: yield* inMinutes(5) },
        model: "model-status",
      });
      yield* TestClock.adjust("6 minutes");
      const overdue = (yield* takeOverdue).filter((item) => item.threadId === session);
      assert.deepStrictEqual(
        overdue.map((item) => item.kind),
        ["status"],
      );
      assert.deepStrictEqual(
        (yield* takeOverdue).filter((item) => item.threadId === session),
        [],
      );
    }),
  );

  it.effect(
    "a sign-in card that lapsed stays as a secret item until the next one is answered",
    () =>
      Effect.gen(function* () {
        const infos = yield* InfoItems.InfoItems;
        const session = ThreadId.make("thread-secret");
        const secretsOf = (threadId: ThreadId) =>
          infos
            .listLive()
            .pipe(
              Effect.map((live) =>
                live.items.filter((item) => item.kind === "secret" && item.threadId === threadId),
              ),
            );
        yield* infos.recordLapsedSecret({
          threadId: session,
          label: "Google password",
          url: "https://accounts.example.com/",
        });
        yield* infos.recordLapsedSecret({ threadId: session, label: "Google password" });
        const lapsed = yield* secretsOf(session);
        // Asking again lapses into the same card, not a second one.
        assert.deepStrictEqual(
          lapsed.map((item) => [item.text, item.source, item.url]),
          [["Google password", "t3", undefined]],
        );

        yield* infos.endLapsedSecrets(session);
        assert.deepStrictEqual(yield* secretsOf(session), []);

        // Dismissed by the user: done, and gone.
        yield* infos.recordLapsedSecret({ threadId: session, label: "Router key" });
        const [again] = yield* secretsOf(session);
        yield* infos.markDone([again!.itemId]);
        assert.deepStrictEqual(yield* secretsOf(session), []);

        // Retry names the session and what it asks for; a finished item retries nothing.
        yield* infos.recordLapsedSecret({ threadId: session, label: "Router key" });
        const [retried] = yield* secretsOf(session);
        assert.deepStrictEqual(yield* infos.secretToRetry(retried!.itemId), {
          threadId: session,
          label: "Router key",
        });
        const refused = yield* infos.secretToRetry(again!.itemId).pipe(Effect.flip);
        assert.strictEqual(refused._tag, "InfoItemRefusedError");

        // Archiving or deleting the session ends it.
        yield* infos.endThread(session, "archived");
        assert.deepStrictEqual(yield* secretsOf(session), []);
      }),
  );

  it.effect("an open item past its waitUntil alerts its owner once per waitUntil", () =>
    Effect.gen(function* () {
      const openItems = yield* OpenItems.OpenItems;
      const owner = ThreadId.make("thread-owed");
      const request = yield* openItems.create({
        text: "display how long it will take",
        kind: "request",
        askerThreadId: asker,
        blockedOnThreadId: owner,
      });
      const mine = Effect.map(takeOwedOverdue, (items) =>
        items.filter((item) => item.itemId === request.itemId),
      );
      const waitUntil = yield* inMinutes(10);
      yield* openItems.progress({
        itemId: request.itemId,
        note: "Mock ready",
        byThreadId: owner,
        waitUntil,
      });
      assert.deepStrictEqual(yield* mine, []);
      yield* TestClock.adjust("11 minutes");
      const overdue = yield* mine;
      assert.deepStrictEqual(
        overdue.map((item) => [item.ownerThreadId, item.waitUntil]),
        [[owner, waitUntil]],
      );
      assert.deepStrictEqual(yield* mine, []);

      const later = yield* inMinutes(10);
      yield* openItems.progress({
        itemId: request.itemId,
        note: "Bar waits on catch-up",
        byThreadId: owner,
        waitUntil: later,
      });
      yield* TestClock.adjust("11 minutes");
      assert.deepStrictEqual(
        (yield* mine).map((item) => item.waitUntil),
        [later],
      );
      assert.deepStrictEqual(yield* mine, []);
    }),
  );

  it.effect(
    "a decision carries a key like any card: a newer one replaces it, ended withdraws it",
    () =>
      Effect.gen(function* () {
        const infos = yield* InfoItems.InfoItems;
        const ask = (text: string) =>
          infos.tell({
            threadId: worker,
            input: { kind: "decide", key: "decide:editor", text, options: ["Build", "Skip"] },
          });
        const first = yield* ask("Build the editor?");
        const second = yield* ask("Build the editor now?");
        assert.strictEqual(second.replaced?.itemId, first.itemId);
        assert.strictEqual(
          (yield* infos.answer(first.itemId, { option: "Build" }).pipe(Effect.flip))._tag,
          "InfoItemRefusedError",
        );
        const live = (yield* infos.listLive()).items.filter((item) => item.kind === "decide");
        assert.deepStrictEqual(
          live.map((item) => item.itemId),
          [second.itemId],
        );
        const ended = yield* infos.tell({
          threadId: worker,
          input: { kind: "result", text: "Built.", key: "decide:editor", ended: true },
        });
        assert.strictEqual(ended.withdrawn?.itemId, second.itemId);
        assert.strictEqual(
          (yield* infos.answer(second.itemId, { reply: "Build" }).pipe(Effect.flip))._tag,
          "InfoItemRefusedError",
        );
        assert.deepStrictEqual(
          (yield* infos.listLive()).items.filter((item) => item.kind === "decide"),
          [],
        );
        const history = yield* infos.listHistory();
        assert.strictEqual(
          history.find((item) => item.itemId === second.itemId)?.withdrawn?.by,
          `thread:${worker}`,
        );
      }),
  );

  it.effect("ended with an itemId withdraws a decision that has no key", () =>
    Effect.gen(function* () {
      const infos = yield* InfoItems.InfoItems;
      const told = yield* infos.tell({
        threadId: worker,
        input: { kind: "decide", text: "Build it?", options: ["Yes", "No"] },
      });
      const withdrawn = yield* infos.tell({
        threadId: worker,
        input: { kind: "result", text: "Built.", ended: true, itemId: told.itemId },
      });
      assert.strictEqual(withdrawn.withdrawn?.itemId, told.itemId);
      assert.isUndefined(
        (yield* infos.listLive()).items.find((item) => item.itemId === told.itemId),
      );
      // Withdrawing again changes nothing.
      yield* infos.tell({
        threadId: worker,
        input: { kind: "result", text: "Built.", ended: true, itemId: told.itemId },
      });
    }),
  );

  it.effect("an agent withdraws or replaces only what its own thread made", () =>
    Effect.gen(function* () {
      const infos = yield* InfoItems.InfoItems;
      const mine = { by: `thread:${worker}`, mayChangeAny: false };
      const theirs = { by: `thread:${asker}`, mayChangeAny: false };
      const told = yield* infos.tell({
        threadId: worker,
        actor: mine,
        input: { kind: "decide", key: "decide:owned", text: "Ship?", options: ["Yes", "No"] },
      });
      const byId = yield* infos
        .tell({
          threadId: asker,
          actor: theirs,
          input: { kind: "result", text: "x", ended: true, itemId: told.itemId },
        })
        .pipe(Effect.flip);
      assert.strictEqual(byId._tag, "InfoItemRefusedError");
      const byKey = yield* infos
        .tell({
          threadId: asker,
          actor: theirs,
          input: { kind: "result", text: "x", ended: true, key: "decide:owned" },
        })
        .pipe(Effect.flip);
      assert.strictEqual(byKey._tag, "InfoItemRefusedError");
      const replace = yield* infos
        .tell({
          threadId: asker,
          actor: theirs,
          input: { kind: "decide", key: "decide:owned", text: "Mine now", options: ["A", "B"] },
        })
        .pipe(Effect.flip);
      assert.strictEqual(replace._tag, "InfoItemRefusedError");
      assert.isDefined((yield* infos.listLive()).items.find((item) => item.itemId === told.itemId));
      // The operator and the user may.
      yield* infos.withdraw(told.itemId, { by: "operator", mayChangeAny: true });
      assert.isUndefined(
        (yield* infos.listLive()).items.find((item) => item.itemId === told.itemId),
      );
    }),
  );

  it.effect("closing a request leaves its Zen answer readable and withdraws obsolete cards", () =>
    Effect.gen(function* () {
      const openItems = yield* OpenItems.OpenItems;
      const infos = yield* InfoItems.InfoItems;
      const requestText = "build the editor";
      const request = yield* openItems.create({
        text: requestText,
        kind: "request",
        askerThreadId: asker,
        blockedOnThreadId: worker,
      });
      const plain = yield* infos.tell({
        threadId: worker,
        input: { kind: "decide", text: "Which way?", options: ["A", "B"], about: request.itemId },
      });
      const keyed = yield* infos.tell({
        threadId: worker,
        input: { kind: "result", key: "result:editor", text: "Half done.", about: request.itemId },
      });
      const answer = yield* infos.tell({
        threadId: worker,
        input: {
          kind: "result",
          text: "The editor is available in chat.",
          zenContext: requestText,
          about: request.itemId,
        },
      });
      const ids = () =>
        infos.listLive().pipe(Effect.map((live) => live.items.map((item) => item.itemId)));
      assert.includeMembers(yield* ids(), [plain.itemId, keyed.itemId]);
      yield* openItems.close({ itemId: request.itemId, resolution: "done" });
      const after = yield* ids();
      assert.notInclude(after, plain.itemId);
      assert.strictEqual(
        (yield* infos.answer(plain.itemId, { option: "A" }).pipe(Effect.flip))._tag,
        "InfoItemRefusedError",
      );
      assert.notInclude(after, keyed.itemId);
      assert.include(after, answer.itemId);
      yield* infos.markSeen([answer.itemId]);
      assert.include(yield* ids(), answer.itemId);
      const history = yield* infos.listHistory();
      assert.strictEqual(
        history.find((item) => item.itemId === keyed.itemId)?.withdrawn?.by,
        "t3:open-item-closed",
      );
      assert.isUndefined(history.find((item) => item.itemId === answer.itemId)?.withdrawn);
      // Reopening the request brings its cards back.
      yield* openItems.reopen({ itemId: request.itemId });
      assert.includeMembers(yield* ids(), [plain.itemId, keyed.itemId]);
      yield* infos.answer(plain.itemId, { option: "A" });
    }),
  );

  it.effect("archiving or deleting the thread that asked withdraws its decision", () =>
    Effect.gen(function* () {
      const infos = yield* InfoItems.InfoItems;
      const session = ThreadId.make("thread-decider");
      const told = yield* infos.tell({
        threadId: session,
        input: { kind: "decide", text: "Ship?", options: ["Yes", "No"] },
      });
      const live = () =>
        infos
          .listLive()
          .pipe(Effect.map((result) => result.items.find((item) => item.itemId === told.itemId)));
      yield* infos.endThread(session, "archived");
      assert.isUndefined(yield* live());
      assert.strictEqual(
        (yield* infos.listHistory()).find((item) => item.itemId === told.itemId)?.withdrawn?.by,
        "t3:thread-archived",
      );
      // Unarchiving brings it back.
      yield* infos.restoreThread(session);
      assert.isDefined(yield* live());
      yield* infos.endThread(session, "deleted");
      yield* infos.restoreThread(session);
      assert.isUndefined(yield* live());
    }),
  );

  it.effect(
    "hides delegated decisions with their archived parent but keeps independent forks",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const infos = yield* InfoItems.InfoItems;
        const at = yield* nowIso;
        const root = ThreadId.make("archived-root");
        const child = ThreadId.make("delegated-child");
        const fork = ThreadId.make("independent-fork");
        for (const id of [root, child, fork]) {
          const lineage = {
            rootThreadId: root,
            relationshipToParent: id === child ? "subagent" : "fork",
          };
          yield* sql`INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
          VALUES (${id}, 'project', ${id}, 'codex', 'default', 'default', ${at}, ${at}, ${JSON.stringify({ lineage })})`;
        }
        const ask = (threadId: ThreadId) =>
          infos.tell({
            threadId,
            input: { kind: "decide", text: "Ship?", options: ["Yes", "No"] },
          });
        const delegated = yield* ask(child);
        const independent = yield* ask(fork);
        const live = () =>
          infos.listLive().pipe(Effect.map((result) => result.items.map((item) => item.itemId)));
        assert.include(yield* live(), delegated.itemId);
        yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = ${at} WHERE thread_id = ${root}`;
        const archived = yield* live();
        assert.notInclude(archived, delegated.itemId);
        assert.strictEqual(
          (yield* infos.answer(delegated.itemId, { reply: "Yes" }).pipe(Effect.flip))._tag,
          "InfoItemRefusedError",
        );
        assert.include(archived, independent.itemId);
        yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = NULL WHERE thread_id = ${root}`;
        assert.include(yield* live(), delegated.itemId);
        yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = ${at} WHERE thread_id = ${root}`;
        assert.notInclude(yield* live(), delegated.itemId);
      }),
  );

  it.effect("matches request images by context and attachment in the asking thread", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const infos = yield* InfoItems.InfoItems;
      const requests = yield* OpenItems.OpenItems;
      const at = yield* nowIso;
      for (const id of [asker, worker]) {
        const payload = JSON.stringify({
          context: {
            records: [
              { kind: "image", contextId: "image_shot", attachmentId: id },
              { kind: "image", contextId: "image_missing", attachmentId: "unattached" },
            ],
          },
          attachments: [{ type: "image", id, name: "image.png" }],
        });
        yield* sql`INSERT INTO orchestration_v2_projection_messages
          (message_id,thread_id,role,streaming,created_at,updated_at,payload_json)
          VALUES (${id},${id},'user',0,${at},${at},${payload})`;
      }
      const request = yield* requests.create({
        text: "Use [Image: image.png; ref=image_shot] or [Image: image.png; ref=image_missing]?",
        kind: "request",
        askerThreadId: asker,
        blockedOnThreadId: worker,
      });
      const decision = yield* infos.tell({
        threadId: worker,
        input: {
          kind: "decide",
          text: "Which image?",
          options: ["First", "Second"],
          about: request.itemId,
        },
      });
      const item = (yield* infos.listLive()).items.find(
        (entry) => entry.itemId === decision.itemId,
      );
      yield* requests.close({ itemId: request.itemId, resolution: "done" });
      assert.deepStrictEqual(item?.sourceImages, [
        { contextId: "image_shot", attachmentId: asker },
      ]);
    }),
  );

  it.effect("a keyed decision leaves the list once answered", () =>
    Effect.gen(function* () {
      const infos = yield* InfoItems.InfoItems;
      const told = yield* infos.tell({
        threadId: worker,
        input: { kind: "decide", key: "decide:answered", text: "Ship?", options: ["Yes", "No"] },
      });
      yield* infos.answer(told.itemId, { option: "Yes" });
      assert.isUndefined(
        (yield* infos.listLive()).items.find((item) => item.itemId === told.itemId),
      );
    }),
  );

  it.effect("the user's withdrawal comes back, unless a newer card took the key", () =>
    Effect.gen(function* () {
      const infos = yield* InfoItems.InfoItems;
      const user = { by: "user", mayChangeAny: true };
      const told = yield* infos.tell({
        threadId: worker,
        input: { kind: "result", key: "restore:key", text: "One" },
      });
      const live = () =>
        infos
          .listLive()
          .pipe(Effect.map((result) => result.items.find((item) => item.itemId === told.itemId)));
      yield* infos.withdraw(told.itemId, user);
      assert.isUndefined(yield* live());
      yield* infos.restore(told.itemId);
      assert.isDefined(yield* live());
      yield* infos.withdraw(told.itemId, user);
      yield* infos.tell({
        threadId: worker,
        input: { kind: "result", key: "restore:key", text: "Two" },
      });
      const refused = yield* infos.restore(told.itemId).pipe(Effect.flip);
      assert.strictEqual(refused._tag, "InfoItemRefusedError");
      // An agent's own withdrawal is not the user's to undo.
      const other = yield* infos.tell({
        threadId: worker,
        input: { kind: "result", text: "Three" },
      });
      yield* infos.withdraw(other.itemId, { by: `thread:${worker}`, mayChangeAny: false });
      const notUsers = yield* infos.restore(other.itemId).pipe(Effect.flip);
      assert.strictEqual(notUsers._tag, "InfoItemRefusedError");
    }),
  );
});

// Its own store: moving the clock a day on would make other tests' slots overdue.
it.effect("result checks stop at a daily cap per model, counted beside its miss rate", () =>
  Effect.gen(function* () {
    const infos = yield* InfoItems.InfoItems;
    const thread = ThreadId.make("thread-model-cap");
    const untold = (index: number) =>
      infos.recordTurnEnd({
        runId: `run-cap-${index}`,
        threadId: thread,
        model: "model-cap",
        told: false,
        lastMessage: "Done.",
      });
    const cap = InfoItems.RESULT_CHECKS_PER_DAY;
    const claimed: Array<boolean> = [];
    for (let index = 0; index <= cap; index += 1) {
      yield* untold(index);
      claimed.push(yield* infos.claimCheck(`run-cap-${index}`));
    }
    assert.strictEqual(claimed.filter(Boolean).length, cap);
    assert.strictEqual(claimed.at(-1), false);
    const rate = (yield* infos.missRates()).find((row) => row.model === "model-cap");
    assert.strictEqual(rate?.checksToday, cap);
    assert.strictEqual(rate?.checksPerDay, cap);
    // A full day of checks stays within the daily budget and uses most of it.
    assert.isAtMost(rate?.checkCostTodayUsd ?? Infinity, InfoItems.RESULT_CHECK_BUDGET_USD);
    assert.isAbove(rate?.checkCostTodayUsd ?? 0, InfoItems.RESULT_CHECK_BUDGET_USD * 0.95);
    // A turn is checked once, however often it is claimed.
    assert.strictEqual(yield* infos.claimCheck("run-cap-0"), false);

    // A day later the count starts over.
    yield* TestClock.adjust("25 hours");
    yield* untold(cap + 1);
    assert.strictEqual(yield* infos.claimCheck(`run-cap-${cap + 1}`), true);
    assert.strictEqual(
      (yield* infos.missRates()).find((row) => row.model === "model-cap")?.checksToday,
      1,
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("each result check records the model that ran it, shown beside the miss rate", () =>
  Effect.gen(function* () {
    const infos = yield* InfoItems.InfoItems;
    const thread = ThreadId.make("thread-model-fallback");
    for (const [index, model] of ["gpt-6-luna", "claude-haiku-5-5", "claude-haiku-5-5"].entries()) {
      const runId = `run-fallback-${index}`;
      yield* infos.recordTurnEnd({
        runId,
        threadId: thread,
        model: "model-fallback",
        told: false,
        lastMessage: "Done.",
      });
      assert.isTrue(yield* infos.claimCheck(runId));
      yield* infos.recordCheckModel({ runId, model });
    }
    const rate = (yield* infos.missRates()).find((row) => row.model === "model-fallback");
    assert.deepStrictEqual(rate?.checkModels, [
      { model: "claude-haiku-5-5", checks: 2 },
      { model: "gpt-6-luna", checks: 1 },
    ]);
  }).pipe(Effect.provide(layer)),
);

// Their own stores: moving the clock days on would make other tests' slots overdue.
it.effect("a status a day past its eta is withdrawn, a fresher one stays", () =>
  Effect.gen(function* () {
    const infos = yield* InfoItems.InfoItems;
    const slow = ThreadId.make("thread-slow-status");
    const fresh = ThreadId.make("thread-fresh-status");
    yield* infos.tell({
      threadId: slow,
      input: { kind: "status", text: "Deploying", eta: yield* inMinutes(30) },
    });
    yield* TestClock.adjust("20 hours");
    yield* infos.tell({
      threadId: fresh,
      input: { kind: "status", text: "Building", eta: yield* inMinutes(60) },
    });
    yield* infos.sweepStale();
    const statuses = () =>
      infos
        .listLive()
        .pipe(
          Effect.map((live) =>
            live.items.filter((item) => item.threadId === slow || item.threadId === fresh),
          ),
        );
    assert.strictEqual((yield* statuses()).length, 2);
    yield* TestClock.adjust("6 hours");
    yield* infos.sweepStale();
    assert.deepStrictEqual(
      (yield* statuses()).map((item) => item.threadId),
      [fresh],
    );
    assert.strictEqual(
      (yield* infos.listHistory()).find((item) => item.threadId === slow)?.withdrawn?.by,
      "t3:status-expired",
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("a decision nobody answered for 7 days shows as old and is never removed", () =>
  Effect.gen(function* () {
    const infos = yield* InfoItems.InfoItems;
    const told = yield* infos.tell({
      threadId: worker,
      input: { kind: "decide", text: "Still wanted?", options: ["Yes", "No"] },
    });
    const find = infos
      .listLive()
      .pipe(Effect.map((live) => live.items.find((item) => item.itemId === told.itemId)));
    assert.isUndefined((yield* find)?.old);
    yield* TestClock.adjust("6 days");
    yield* infos.sweepStale();
    assert.isUndefined((yield* find)?.old);
    yield* TestClock.adjust("2 days");
    yield* infos.sweepStale();
    assert.strictEqual((yield* find)?.old, true);
  }).pipe(Effect.provide(layer)),
);

it.effect("newer routine reports cannot evict a decision or an answer while it is being read", () =>
  Effect.gen(function* () {
    const infos = yield* InfoItems.InfoItems;
    const decision = yield* infos.tell({
      threadId: worker,
      input: { kind: "decide", text: "Which version?", options: ["A", "B"] },
    });
    const answer = yield* infos.tell({
      threadId: worker,
      input: { kind: "result", text: "All 53 passed.", zenContext: "Did the retry pass?" },
    });
    yield* TestClock.adjust("1 second");
    for (let index = 0; index < 201; index++) {
      yield* infos.tell({
        threadId: worker,
        input: { kind: "result", text: `Background report ${index}` },
      });
    }
    const { items } = yield* infos.listLive();
    assert.includeMembers(
      items.map((item) => item.itemId),
      [decision.itemId, answer.itemId],
    );
    yield* infos.markSeen([answer.itemId]);
    const reading = (yield* infos.listLive()).items.find((item) => item.itemId === answer.itemId);
    assert.strictEqual(reading?.state, "seen");
    assert.strictEqual(reading?.zenContext, "Did the retry pass?");
  }).pipe(Effect.provide(layer)),
);
