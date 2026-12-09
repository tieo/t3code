import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  MessageId,
  OpenItemId,
  OrchestratorMcpOpenItemProgressInput,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as OpenItems from "./OpenItems.ts";

const asker = ThreadId.make("thread-asker");
const worker = ThreadId.make("thread-worker");
const other = ThreadId.make("thread-other");
const waiter = ThreadId.make("thread-waiter");

const layer = OpenItems.layer.pipe(
  Layer.provide(Layer.mergeAll(SqlitePersistence.layerMemory, NodeCrypto.layer)),
);

it.layer(layer)("OpenItems", (it) => {
  it.effect("tracks an item from creation through progress to its close", () =>
    Effect.gen(function* () {
      const openItems = yield* OpenItems.OpenItems;
      const text = "  please fix the sidebar\n";
      const created = yield* openItems.create({
        text,
        kind: "request",
        askerThreadId: asker,
        blockedOnThreadId: worker,
      });
      const unrelated = yield* openItems.create({
        text: "a question nobody else is on",
        kind: "question",
        askerThreadId: other,
      });

      yield* TestClock.adjust("1 minute");
      const { updatedAt } = yield* openItems.progress({
        itemId: created.itemId,
        note: "found the cause",
        byThreadId: worker,
      });
      assert.notStrictEqual(updatedAt, created.createdAt);

      // A thread sees what it asked and what waits on it.
      for (const threadId of [asker, worker]) {
        assert.deepStrictEqual(yield* openItems.list({ state: "open", threadId }), [
          {
            itemId: created.itemId,
            text,
            kind: "request",
            askerThreadId: asker,
            blockedOnThreadId: worker,
            createdAt: created.createdAt,
            lastProgressAt: updatedAt,
            lastNote: "found the cause",
            state: "open",
          },
        ]);
      }
      assert.deepStrictEqual(
        (yield* openItems.list({ state: "open" })).map((item) => item.itemId),
        [created.itemId, unrelated.itemId],
      );

      yield* TestClock.adjust("1 minute");
      const closed = yield* openItems.close({
        itemId: created.itemId,
        resolution: "done",
        note: "shipped",
      });
      assert.strictEqual(closed.state, "closed");
      assert.strictEqual(closed.resolution, "done");
      assert.strictEqual(closed.lastNote, "shipped");

      // A second close keeps the first one's resolution and time.
      yield* TestClock.adjust("1 minute");
      const again = yield* openItems.close({ itemId: created.itemId, resolution: "dropped" });
      assert.deepStrictEqual(again, closed);

      assert.deepStrictEqual(yield* openItems.list({ state: "open", threadId: asker }), []);
      assert.deepStrictEqual(yield* openItems.list({ state: "closed", threadId: worker }), [
        closed,
      ]);
      assert.deepStrictEqual(
        (yield* openItems.list({ state: "open" })).map((item) => item.itemId),
        [unrelated.itemId],
      );

      // Closed items come newest closed first, as many as the limit allows.
      yield* TestClock.adjust("1 minute");
      yield* openItems.close({ itemId: unrelated.itemId, resolution: "superseded" });
      assert.deepStrictEqual(
        (yield* openItems.list({ state: "closed", limit: 1 })).map((item) => item.itemId),
        [unrelated.itemId],
      );
      assert.deepStrictEqual(
        (yield* openItems.list({ state: "closed" })).map((item) => item.itemId),
        [unrelated.itemId, created.itemId],
      );

      // A client follows the open items: the list now, then again after each change.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const pull = yield* Stream.toPull(openItems.subscribeOpen());
          assert.deepStrictEqual(yield* pull, [{ items: [], total: 0 }]);
          const reopened = yield* openItems.reopen({ itemId: created.itemId });
          assert.strictEqual(reopened.state, "open");
          assert.strictEqual(reopened.resolution, undefined);
          // Reopening undoes the close and keeps what was said on the way.
          assert.strictEqual(reopened.lastNote, "shipped");
          // Clients get the last note only; the earlier ones are for agents reading the item.
          const { earlierNotes, ...live } = reopened;
          assert.deepStrictEqual(earlierNotes, [
            { at: updatedAt, byThreadId: worker, note: "found the cause" },
          ]);
          assert.deepStrictEqual(yield* pull, [{ items: [live], total: 1 }]);
          yield* openItems.close({ itemId: created.itemId, resolution: "done" });
          assert.deepStrictEqual(yield* pull, [{ items: [], total: 0 }]);
        }),
      );
    }),
  );

  it.effect("sends clients a bounded list of open items, each text cut to a bound", () =>
    Effect.gen(function* () {
      const openItems = yield* OpenItems.OpenItems;
      for (let index = 0; index <= OpenItems.LIVE_OPEN_LIMIT; index += 1) {
        yield* openItems.create({
          text: index === 0 ? "y".repeat(OpenItems.LIVE_TEXT_LENGTH + 10) : `request ${index}`,
          kind: "request",
          askerThreadId: asker,
        });
      }
      yield* Effect.scoped(
        Effect.gen(function* () {
          const pull = yield* Stream.toPull(openItems.subscribeOpen());
          const [live] = yield* pull;
          assert.strictEqual(live?.total, OpenItems.LIVE_OPEN_LIMIT + 1);
          assert.strictEqual(live?.items.length, OpenItems.LIVE_OPEN_LIMIT);
          // Oldest first: the item waiting longest is never the one left out.
          assert.strictEqual(
            Array.from(live?.items[0]?.text ?? "").length,
            OpenItems.LIVE_TEXT_LENGTH,
          );
          assert.isTrue(live?.items[0]?.text.endsWith("…"));
        }),
      );
    }),
  );

  it.effect("refuses progress and closes on an unknown item", () =>
    Effect.gen(function* () {
      const openItems = yield* OpenItems.OpenItems;
      const itemId = OpenItemId.make("open-item:missing");
      const progress = yield* Effect.flip(
        openItems.progress({ itemId, note: "x", byThreadId: asker }),
      );
      assert.strictEqual(progress._tag, "OpenItemNotFoundError");
      const close = yield* Effect.flip(openItems.close({ itemId, resolution: "done" }));
      assert.strictEqual(close._tag, "OpenItemNotFoundError");
    }),
  );

  it.effect("records a send's new item, and progress only on the item a send names", () =>
    Effect.gen(function* () {
      const openItems = yield* OpenItems.OpenItems;
      const sent = yield* openItems.recordSend({
        senderThreadId: asker,
        targetThreadId: worker,
        messageId: MessageId.make("message-ask"),
        message: "Please rename the button",
        openItem: { text: "rename the button to Cancel" },
      });
      const itemId = sent.openItemId;
      if (itemId === undefined) return assert.fail("the send recorded no item");
      const second = yield* openItems.create({
        text: "also fix the icon",
        kind: "request",
        askerThreadId: asker,
        blockedOnThreadId: worker,
      });
      const [item] = yield* openItems.list({ state: "open", threadId: worker });
      assert.strictEqual(item?.itemId, itemId);
      assert.strictEqual(item?.kind, "request");
      assert.strictEqual(item?.askerThreadId, asker);
      assert.strictEqual(item?.blockedOnThreadId, worker);
      assert.strictEqual(item?.lastProgressAt, null);

      // A send that names no item is progress on none, whoever sends it.
      for (const [sender, target] of [
        [asker, worker],
        [worker, asker],
        [other, asker],
      ] as const) {
        assert.deepStrictEqual(
          yield* openItems.recordSend({
            senderThreadId: sender,
            targetThreadId: target,
            messageId: MessageId.make(`message-${sender}`),
            message: "about something else",
          }),
          {},
        );
      }
      assert.deepStrictEqual(
        (yield* openItems.list({ state: "open", threadId: worker })).map((open) => open.lastNote),
        [null, null],
      );

      yield* TestClock.adjust("1 minute");
      const reply = `${"x".repeat(199)}😀 and more`;
      assert.deepStrictEqual(
        yield* openItems.recordSend({
          senderThreadId: worker,
          targetThreadId: asker,
          messageId: MessageId.make("message-reply"),
          message: reply,
          openItem: { itemId },
        }),
        { openItemId: itemId },
      );
      const progressed = yield* openItems.list({ state: "open", threadId: worker });
      assert.strictEqual(progressed[0]?.lastNote, `${"x".repeat(199)}😀`);
      assert.isNotNull(progressed[0]?.lastProgressAt);
      assert.strictEqual(progressed[1]?.itemId, second.itemId);
      assert.strictEqual(progressed[1]?.lastNote, null);

      const missing = yield* Effect.flip(
        openItems.recordSend({
          senderThreadId: worker,
          targetThreadId: asker,
          messageId: MessageId.make("message-missing"),
          message: "done",
          openItem: { itemId: OpenItemId.make("open-item:missing") },
        }),
      );
      assert.strictEqual(missing._tag, "OpenItemNotFoundError");

      // A closed item takes no progress; reopening it is a separate, explicit step.
      yield* openItems.close({ itemId: second.itemId, resolution: "done" });
      const late = yield* Effect.flip(
        openItems.recordSend({
          senderThreadId: worker,
          targetThreadId: asker,
          messageId: MessageId.make("message-late"),
          message: "late",
          openItem: { itemId: second.itemId },
        }),
      );
      assert.strictEqual(late._tag, "OpenItemClosedError");
    }),
  );

  it.effect("keeps what an item waits for and the notes before the last", () =>
    Effect.gen(function* () {
      const openItems = yield* OpenItems.OpenItems;
      const { itemId } = yield* openItems.create({
        text: "ship the fix",
        kind: "request",
        askerThreadId: waiter,
        blockedOnThreadId: worker,
      });
      const at: Array<string> = [];
      for (const [note, wait] of [
        ["started", {}],
        ["built", { waitUntil: "2026-12-10", waitingFor: "CI on build-host" }],
        ["deployed", {}],
      ] as const) {
        yield* TestClock.adjust("1 minute");
        at.push(
          (yield* openItems.progress({ itemId, note, byThreadId: worker, ...wait })).updatedAt,
        );
        if (note === "built") {
          const [waiting] = yield* openItems.list({ state: "open", threadId: waiter });
          // A bare day waits until that day ends in UTC.
          assert.strictEqual(waiting?.waitUntil, "2026-12-10T23:59:59.999Z");
          assert.strictEqual(waiting?.waitingFor, "CI on build-host");
        }
      }
      // A progress can hand the item to a new owner; one that names none keeps it.
      yield* TestClock.adjust("1 minute");
      const handedOver = yield* openItems.progress({
        itemId,
        note: "handed over",
        byThreadId: worker,
        blockedOnThreadId: other,
      });
      yield* TestClock.adjust("1 minute");
      yield* openItems.progress({
        itemId,
        note: "user tried it",
        byThreadId: other,
        waitingFor: "the user's answer",
      });
      const [item] = yield* openItems.list({ state: "open", threadId: waiter });
      assert.strictEqual(item?.blockedOnThreadId, other);
      // Each progress states the wait anew, so one that names none clears it.
      assert.strictEqual(item?.waitUntil, undefined);
      assert.strictEqual(item?.waitingFor, "the user's answer");
      assert.strictEqual(item?.lastNote, "user tried it");
      assert.deepStrictEqual(
        item?.earlierNotes?.map(({ at: noted, byThreadId, note }): ReadonlyArray<unknown> => [
          noted,
          byThreadId,
          note,
        ]),
        [
          [handedOver.updatedAt, worker, "handed over"],
          [at[2], worker, "deployed"],
          [at[1], worker, "built"],
        ],
      );
    }),
  );
  it.effect("takes only real future wait times, stored in UTC, and clears the wait on close", () =>
    Effect.gen(function* () {
      const decode = Schema.decodeUnknownExit(OrchestratorMcpOpenItemProgressInput);
      for (const waitUntil of ["2026-13-45", "2026-02-30", "tomorrow", "2026-12-10T25:00Z"]) {
        assert.isTrue(
          decode({ itemId: "open-item:x", note: "n", waitUntil })._tag === "Failure",
          waitUntil,
        );
      }

      const openItems = yield* OpenItems.OpenItems;
      const owner = ThreadId.make("thread-closer");
      const { itemId } = yield* openItems.create({
        text: "wait then close",
        kind: "request",
        askerThreadId: owner,
      });
      yield* openItems.progress({
        itemId,
        note: "waiting on CI",
        byThreadId: worker,
        waitUntil: "2026-12-10T12:00:00+02:00",
        waitingFor: "CI",
      });
      const [waiting] = yield* openItems.list({ state: "open", threadId: owner });
      assert.strictEqual(waiting?.waitUntil, "2026-12-10T10:00:00.000Z");

      const past = yield* Effect.flip(
        openItems.progress({ itemId, note: "x", byThreadId: worker, waitUntil: "1969-12-31" }),
      );
      assert.strictEqual(past._tag, "OpenItemWaitInPastError");

      const closed = yield* openItems.close({ itemId, resolution: "done" });
      assert.strictEqual(closed.waitUntil, undefined);
      assert.strictEqual(closed.waitingFor, undefined);
      const refused = yield* Effect.flip(
        openItems.progress({ itemId, note: "after close", byThreadId: worker }),
      );
      assert.strictEqual(refused._tag, "OpenItemClosedError");
      const reopened = yield* openItems.reopen({ itemId });
      assert.strictEqual(reopened.waitingFor, undefined);
      yield* openItems.progress({ itemId, note: "after reopen", byThreadId: worker });
    }),
  );
});
