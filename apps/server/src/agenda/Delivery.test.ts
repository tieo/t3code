import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { type OrchestrationV2DomainEvent, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as Requests from "./Requests.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { OrchestrationEventStore } from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as Notices from "./Notices.ts";
import * as Delivery from "./Delivery.ts";

const live = ThreadId.make("thread-live");
const archived = ThreadId.make("thread-archived");
const asker = ThreadId.make("thread-asker");

const inMinutes = (minutes: number) =>
  DateTime.now.pipe(Effect.map((now) => DateTime.formatIso(DateTime.add(now, { minutes }))));

/** `failures` dispatches fail before the next one goes out. */
const setup = Effect.fnUntraced(function* (failures: number) {
  const sent = yield* Ref.make<
    ReadonlyArray<{ threadId: ThreadId; text: string; messageId: string }>
  >([]);
  const busy = yield* Ref.make(false);
  const failing = yield* Ref.make(failures);
  const attempts = yield* Ref.make(0);
  const stores = Notices.layer.pipe(
    Layer.provideMerge(Requests.layer),
    Layer.provideMerge(Layer.mergeAll(SqlitePersistence.layerMemory, NodeCrypto.layer)),
  );
  const reactor = Delivery.layer.pipe(
    Layer.provideMerge(stores),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(OrchestrationEventStore)({}),
        Layer.mock(Orchestrator.OrchestratorV2)({
          dispatch: (command) =>
            Effect.gen(function* () {
              if (command.type === "message.dispatch") yield* Ref.update(attempts, (n) => n + 1);
              if ((yield* Ref.getAndUpdate(failing, (n) => Math.max(0, n - 1))) > 0) {
                return yield* Effect.fail(new Error("dispatch down") as never);
              }
              if (command.type === "message.dispatch") {
                yield* Ref.update(sent, (list) => [
                  ...list,
                  { threadId: command.threadId, text: command.text, messageId: command.messageId },
                ]);
              }
              return {} as never;
            }),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: (threadId) =>
            Ref.get(busy).pipe(
              Effect.map(
                (active) =>
                  ({
                    activeRunId: active ? "run:busy" : null,
                    archivedAt: threadId === archived ? DateTime.makeUnsafe(0) : null,
                    deletedAt: null,
                    modelSelection: { model: "model-live" },
                  }) as never,
              ),
            ),
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(TextGeneration.TextGeneration)({}),
        ServerSettings.layerTest(),
        NodeServices.layer,
      ),
    ),
  );
  return { sent, attempts, reactor, busy };
});

it.effect("one unreadable answer never prevents another answer from reaching its thread", () =>
  Effect.gen(function* () {
    const { sent, reactor } = yield* setup(0);
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const infos = yield* Notices.Notices;
      const reactions = yield* Delivery.Delivery;
      const { itemId } = yield* infos.tell({
        threadId: live,
        input: { kind: "decide", text: "Which build?", options: ["Signed", "Debug"] },
      });
      yield* infos.answer(itemId, { option: "Debug" });
      yield* sql`UPDATE info_answer_outbox SET attachments_json='invalid' WHERE item_id=${itemId}`;
      const other = yield* infos.tell({
        threadId: asker,
        input: { kind: "decide", text: "When?", options: ["Now", "Tomorrow"] },
      });
      yield* infos.answer(other.itemId, { option: "Now" });
      yield* reactions.sweep();
      assert.deepStrictEqual(
        (yield* Ref.get(sent)).map((message) => message.threadId),
        [asker],
      );
      const [broken] = yield* sql<{
        failures: number;
      }>`SELECT failures FROM info_answer_outbox WHERE item_id=${itemId}`;
      assert.strictEqual(broken?.failures, 1);
      assert.isTrue(yield* Effect.isFailure(infos.pendingAnswers(itemId)));
      yield* reactions.sweep();
      assert.strictEqual((yield* Ref.get(sent)).length, 1);
    }).pipe(Effect.provide(reactor));
  }),
);

it.effect("a committed answer survives a failed dispatch and is delivered once on recovery", () =>
  Effect.gen(function* () {
    const { sent, reactor } = yield* setup(1);
    yield* Effect.gen(function* () {
      const infos = yield* Notices.Notices;
      const reactions = yield* Delivery.Delivery;
      const { itemId } = yield* infos.tell({
        threadId: live,
        input: { kind: "decide", text: "Which build?", options: ["Signed", "Debug"] },
      });
      yield* infos.answer(itemId, { option: "Debug", note: "  run first  " });
      yield* reactions.sweep();
      assert.strictEqual((yield* Ref.get(sent)).length, 0);
      assert.strictEqual((yield* infos.pendingAnswers()).length, 1);
      yield* reactions.sweep();
      yield* reactions.sweep();
      const messages = yield* Ref.get(sent);
      assert.strictEqual(messages.length, 1);
      assert.strictEqual(messages[0]?.messageId, `message:info-answer:${itemId}`);
      assert.isTrue(messages[0]?.text.endsWith("Debug\n  run first  "));
      assert.deepStrictEqual(yield* infos.pendingAnswers(), []);
    }).pipe(Effect.provide(reactor));
  }),
);
it.effect("archiving a session ends its phone step, unarchiving brings back what still holds", () =>
  Effect.gen(function* () {
    const { reactor } = yield* setup(0);
    yield* Effect.gen(function* () {
      const infos = yield* Notices.Notices;
      const reactions = yield* Delivery.Delivery;
      const on = (type: "thread.archived" | "thread.unarchived" | "thread.deleted") =>
        reactions.handle({ type, threadId: live } as unknown as OrchestrationV2DomainEvent);
      const shown = infos
        .listLive()
        .pipe(
          Effect.map((list) =>
            list.items.map((item) => [item.kind, item.text, item.state]).toSorted(),
          ),
        );
      const askPhone = (text: string, eta?: string) =>
        infos.tell({
          threadId: live,
          input: {
            kind: "act",
            text,
            url: "https://forms.example/p/1",
            step: "phone",
            ...(eta === undefined ? {} : { eta }),
          },
        });
      yield* askPhone("Type the code.", yield* inMinutes(30));
      const before = yield* shown;
      assert.strictEqual(before.length, 1);
      yield* on("thread.archived");
      assert.deepStrictEqual(yield* shown, []);
      yield* on("thread.unarchived");
      assert.deepStrictEqual(yield* shown, before);

      // Answered elsewhere or past its eta while archived: it stays ended.
      yield* on("thread.archived");
      yield* TestClock.adjust("31 minutes");
      yield* on("thread.unarchived");
      assert.deepStrictEqual(yield* shown, []);

      // A newer step of the session replaces the one archiving ended.
      yield* askPhone("Approve in the bank app.");
      yield* on("thread.archived");
      yield* askPhone("Scan the QR code.");
      yield* on("thread.unarchived");
      assert.deepStrictEqual(yield* shown, [["act", "Scan the QR code.", "stored"]]);

      // Deleting is final.
      yield* on("thread.archived");
      yield* on("thread.deleted");
      yield* on("thread.unarchived");
      assert.deepStrictEqual(yield* shown, []);
    }).pipe(Effect.provide(reactor));
  }),
);

it.effect("an open request past its waitUntil and a status past its eta wake no session", () =>
  Effect.gen(function* () {
    const { sent, reactor } = yield* setup(0);
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const infos = yield* Notices.Notices;
      const reactions = yield* Delivery.Delivery;
      const request = yield* (yield* Requests.Requests).create({
        text: "show the eta",
        kind: "request",
        askerThreadId: asker,
        blockedOnThreadId: live,
      });
      yield* sql`UPDATE open_items SET wait_until = ${yield* inMinutes(5)} WHERE item_id = ${request.itemId}`;
      yield* infos.tell({
        threadId: live,
        input: { kind: "status", text: "Deploying", eta: yield* inMinutes(5) },
        model: "model-live",
      });
      yield* TestClock.adjust("10 minutes");
      yield* reactions.sweep();
      yield* reactions.sweep();
      assert.deepStrictEqual(yield* Ref.get(sent), []);
    }).pipe(Effect.provide(reactor));
  }),
);
