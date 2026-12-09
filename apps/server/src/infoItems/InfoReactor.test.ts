import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { type OrchestrationV2DomainEvent, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as OpenItems from "../openItems/OpenItems.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as InfoItems from "./InfoItems.ts";
import * as InfoReactor from "./InfoReactor.ts";

const live = ThreadId.make("thread-live");
const archived = ThreadId.make("thread-archived");
const asker = ThreadId.make("thread-asker");

const inMinutes = (minutes: number) =>
  DateTime.now.pipe(Effect.map((now) => DateTime.formatIso(DateTime.add(now, { minutes }))));

const setup = Effect.fnUntraced(function* (failFirst: boolean) {
  const sent = yield* Ref.make<ReadonlyArray<{ threadId: ThreadId; text: string }>>([]);
  const failing = yield* Ref.make(failFirst);
  const stores = InfoItems.layer.pipe(
    Layer.provideMerge(OpenItems.layer),
    Layer.provideMerge(Layer.mergeAll(SqlitePersistence.layerMemory, NodeCrypto.layer)),
  );
  const reactor = InfoReactor.layer.pipe(
    Layer.provideMerge(stores),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(Orchestrator.OrchestratorV2)({
          dispatch: (command) =>
            Effect.gen(function* () {
              if (yield* Ref.getAndSet(failing, false)) {
                return yield* Effect.fail(new Error("dispatch down") as never);
              }
              if (command.type === "message.dispatch") {
                yield* Ref.update(sent, (list) => [
                  ...list,
                  { threadId: command.threadId, text: command.text },
                ]);
              }
              return {} as never;
            }),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: (threadId) =>
            Effect.succeed({
              archivedAt: threadId === archived ? DateTime.makeUnsafe(0) : null,
              deletedAt: null,
              modelSelection: { model: "model-live" },
            } as never),
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        Layer.mock(TextGeneration.TextGeneration)({}),
        ServerSettings.layerTest(),
        NodeServices.layer,
      ),
    ),
  );
  return { sent, reactor };
});

it.effect("a sweep sends each session one alert for all its overdue waits, claimed once sent", () =>
  Effect.gen(function* () {
    const { sent, reactor } = yield* setup(true);
    yield* Effect.gen(function* () {
      const infos = yield* InfoItems.InfoItems;
      const openItems = yield* OpenItems.OpenItems;
      const reactions = yield* InfoReactor.InfoReactor;
      for (const key of ["deploy:a", "deploy:b"]) {
        yield* infos.tell({
          threadId: live,
          input: { kind: "result", key, text: `Deploying ${key}`, eta: yield* inMinutes(5) },
          model: "model-live",
        });
      }
      yield* infos.tell({
        threadId: archived,
        input: { kind: "status", text: "Paused", eta: yield* inMinutes(5) },
      });
      const request = yield* openItems.create({
        text: "show the eta",
        kind: "request",
        askerThreadId: asker,
        blockedOnThreadId: live,
      });
      yield* openItems.progress({
        itemId: request.itemId,
        note: "Mock ready",
        byThreadId: live,
        waitUntil: yield* inMinutes(5),
      });
      yield* TestClock.adjust("6 minutes");

      // The dispatch fails: nothing of the live session is claimed, the archived one is quiet.
      yield* reactions.sweep();
      assert.deepStrictEqual(yield* Ref.get(sent), []);
      const left = yield* infos.overdue();
      assert.deepStrictEqual(
        left.slots.map((slot) => [slot.threadId, slot.key]),
        [
          [live, "deploy:a"],
          [live, "deploy:b"],
        ],
      );
      assert.strictEqual(left.owed.length, 1);

      // The next sweep sends one message naming all three, then nothing more.
      yield* reactions.sweep();
      const alerts = yield* Ref.get(sent);
      assert.deepStrictEqual(
        alerts.map((alert) => alert.threadId),
        [live],
      );
      assert.strictEqual(alerts[0]!.text.split("\n").length, 4);
      yield* reactions.sweep();
      assert.strictEqual((yield* Ref.get(sent)).length, 1);
      assert.deepStrictEqual(yield* infos.overdue(), { slots: [], owed: [] });
    }).pipe(Effect.provide(reactor));
  }),
);

it.effect(
  "archiving a session ends its lapsed sign-in and phone step, unarchiving brings back what still holds",
  () =>
    Effect.gen(function* () {
      const { reactor } = yield* setup(false);
      yield* Effect.gen(function* () {
        const infos = yield* InfoItems.InfoItems;
        const reactions = yield* InfoReactor.InfoReactor;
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
        yield* infos.recordLapsedSecret({ threadId: live, label: "Bank password" });
        yield* askPhone("Type the code.", yield* inMinutes(30));
        const before = yield* shown;
        assert.strictEqual(before.length, 2);
        yield* on("thread.archived");
        assert.deepStrictEqual(yield* shown, []);
        yield* on("thread.unarchived");
        assert.deepStrictEqual(yield* shown, before);

        // Answered elsewhere or past its eta while archived: it stays ended.
        yield* on("thread.archived");
        yield* infos.endLapsedSecrets(live);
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
        yield* infos.recordLapsedSecret({ threadId: live, label: "Router key" });
        yield* on("thread.archived");
        yield* on("thread.deleted");
        yield* on("thread.unarchived");
        assert.deepStrictEqual(yield* shown, []);
      }).pipe(Effect.provide(reactor));
    }),
);
