import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Requests from "./Requests.ts";
import { OpenItemId } from "@t3tools/contracts/orchestratorMcp";
import { ThreadId } from "@t3tools/contracts/baseSchemas";

const asker = ThreadId.make("thread-asker");
const worker = ThreadId.make("thread-worker");
const other = ThreadId.make("thread-other");

const layer = Requests.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(SqlitePersistence.layerMemory, NodeCrypto.layer)),
);

it.layer(layer)("Requests", (it) => {
  it.effect("tracks an item from creation to its close", () =>
    Effect.gen(function* () {
      const openItems = yield* Requests.Requests;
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
            lastProgressAt: null,
            lastNote: null,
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
        yield* openItems.list({ state: "closed", itemId: created.itemId, limit: 1 }),
        [closed],
      );
      assert.deepStrictEqual(
        yield* openItems.list({ state: "closed", itemIds: [unrelated.itemId], threadId: worker }),
        [],
      );
      assert.deepStrictEqual(yield* openItems.list({ state: "closed", itemIds: [] }), []);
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
          const { earlierNotes: _earlierNotes, ...live } = reopened;
          assert.deepStrictEqual(yield* pull, [{ items: [live], total: 1 }]);
          yield* openItems.close({ itemId: created.itemId, resolution: "done" });
          assert.deepStrictEqual(yield* pull, [{ items: [], total: 0 }]);
        }),
      );
    }),
  );

  it.effect("sends clients a bounded list of open items, each text cut to a bound", () =>
    Effect.gen(function* () {
      const openItems = yield* Requests.Requests;
      for (let index = 0; index <= Requests.LIVE_OPEN_LIMIT; index += 1) {
        yield* openItems.create({
          text: index === 0 ? "y".repeat(Requests.LIVE_TEXT_LENGTH + 10) : `request ${index}`,
          kind: "request",
          askerThreadId: asker,
        });
      }
      yield* Effect.scoped(
        Effect.gen(function* () {
          const pull = yield* Stream.toPull(openItems.subscribeOpen());
          const [live] = yield* pull;
          assert.strictEqual(live?.total, Requests.LIVE_OPEN_LIMIT + 1);
          assert.strictEqual(live?.items.length, Requests.LIVE_OPEN_LIMIT);
          // Oldest first: the item waiting longest is never the one left out.
          assert.strictEqual(
            Array.from(live?.items[0]?.text ?? "").length,
            Requests.LIVE_TEXT_LENGTH,
          );
          assert.isTrue(live?.items[0]?.text.endsWith("…"));
        }),
      );
    }),
  );

  it.effect("refuses a close on an unknown item", () =>
    Effect.gen(function* () {
      const openItems = yield* Requests.Requests;
      const itemId = OpenItemId.make("open-item:missing");
      const close = yield* Effect.flip(openItems.close({ itemId, resolution: "done" }));
      assert.strictEqual(close._tag, "OpenItemNotFoundError");
    }),
  );
});
