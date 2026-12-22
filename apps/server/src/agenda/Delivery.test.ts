import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { type OrchestrationV2DomainEvent, TextGenerationError, ThreadId } from "@t3tools/contracts";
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
const setup = Effect.fnUntraced(function* (
  failures: number,
  generationFailures = 0,
  answers: ReadonlyArray<string> = [],
) {
  const sent = yield* Ref.make<
    ReadonlyArray<{ threadId: ThreadId; text: string; messageId: string }>
  >([]);
  const busy = yield* Ref.make(false);
  const failing = yield* Ref.make(failures);
  const attempts = yield* Ref.make(0);
  const generations = yield* Ref.make(0);
  const failingGenerations = yield* Ref.make(generationFailures);
  const queuedAnswers = yield* Ref.make<ReadonlyArray<string>>(answers);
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
        Layer.mock(TextGeneration.TextGeneration)({
          generateAgendaText: (input) =>
            Effect.gen(function* () {
              yield* Ref.update(generations, (n) => n + 1);
              if ((yield* Ref.getAndUpdate(failingGenerations, (n) => Math.max(0, n - 1))) > 0) {
                return yield* Effect.fail(
                  new TextGenerationError({
                    operation: "generateAgendaText",
                    detail: "provider down",
                  }),
                );
              }
              const [next, ...rest] = yield* Ref.get(queuedAnswers);
              yield* Ref.set(queuedAnswers, rest);
              return { answer: next ?? "none", ranOn: input.modelSelection };
            }),
        }),
        ServerSettings.layerTest(),
        NodeServices.layer,
      ),
    ),
  );
  return { sent, attempts, reactor, busy, generations };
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
it.effect("a sweep sends each session one alert for all its overdue waits, claimed once sent", () =>
  Effect.gen(function* () {
    const { sent, reactor } = yield* setup(1);
    yield* Effect.gen(function* () {
      const infos = yield* Notices.Notices;
      const openItems = yield* Requests.Requests;
      const reactions = yield* Delivery.Delivery;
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

      // The sweep after the wait sends one message naming all three, then nothing more.
      yield* reactions.sweep();
      assert.deepStrictEqual(yield* Ref.get(sent), []);
      yield* TestClock.adjust("5 minutes");
      yield* reactions.sweep();
      const alerts = yield* Ref.get(sent);
      assert.deepStrictEqual(
        alerts.map((alert) => alert.threadId),
        [live],
      );
      const alert = alerts[0]!;
      assert.include(alert.text, "open_item_progress");
      assert.include(alert.text, "show the eta");
      const refresh = () => infos.currentReminder(live, alert.messageId, alert.text);
      assert.strictEqual(yield* refresh(), alert.text);
      yield* openItems.progress({
        itemId: request.itemId,
        note: "Rechecked",
        byThreadId: live,
        waitUntil: yield* inMinutes(30),
      });
      const remaining = yield* refresh();
      assert.include(remaining, "deploy:a");
      assert.notInclude(remaining, request.itemId);
      assert.notInclude(remaining, "open_item_progress");
      for (const key of ["deploy:a", "deploy:b"]) yield* infos.endKey(key);
      assert.strictEqual(yield* refresh(), "");
      assert.strictEqual(yield* infos.currentReminder(live, alert.messageId, "Edited"), "Edited");
      assert.strictEqual(alerts[0]!.text.split("\n").length, 4);
      yield* reactions.sweep();
      assert.strictEqual((yield* Ref.get(sent)).length, 1);
      assert.deepStrictEqual(yield* infos.overdue(), { slots: [], owed: [] });
    }).pipe(Effect.provide(reactor));
  }),
);

it.effect(
  "an alert that cannot be sent waits longer each time, then marks the waits undeliverable on the session",
  () =>
    Effect.gen(function* () {
      const { sent, attempts, reactor } = yield* setup(99);
      yield* Effect.gen(function* () {
        const infos = yield* Notices.Notices;
        const reactions = yield* Delivery.Delivery;
        yield* infos.tell({
          threadId: live,
          input: { kind: "status", text: "Deploying", eta: yield* inMinutes(5) },
          model: "model-live",
        });
        yield* TestClock.adjust("6 minutes");

        // Sweeps run every minute; a failing alert is tried again after 5, 10, 20, 40 minutes.
        const triedAt: Array<number> = [];
        for (let minute = 0; minute <= 80; minute += 1) {
          const before = yield* Ref.get(attempts);
          yield* reactions.sweep();
          if ((yield* Ref.get(attempts)) > before) triedAt.push(minute);
          yield* TestClock.adjust("1 minute");
        }
        assert.deepStrictEqual(triedAt, [0, 5, 15, 35, 75]);
        assert.deepStrictEqual(yield* Ref.get(sent), []);

        // After the fifth try the wait is claimed and the session's row says the alert failed.
        assert.deepStrictEqual(yield* infos.overdue(), { slots: [], owed: [] });
        const failed = (yield* infos.listLive()).items.filter(
          (item) => item.source === "t3" && item.threadId === live && item.kind === "failure",
        );
        assert.deepStrictEqual(
          failed.map((item) => item.key),
          [`alert:${live}`],
        );
      }).pipe(Effect.provide(reactor));
    }),
);

it.effect(
  "archiving a session ends its lapsed sign-in and phone step, unarchiving brings back what still holds",
  () =>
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

it.effect("a busy session defers status reminders without delaying its open requests", () =>
  Effect.gen(function* () {
    const { sent, reactor, busy } = yield* setup(0);
    yield* Effect.gen(function* () {
      const infos = yield* Notices.Notices;
      const requests = yield* Requests.Requests;
      const reactions = yield* Delivery.Delivery;
      const request = yield* requests.create({
        text: "Check delivery",
        kind: "request",
        askerThreadId: asker,
        blockedOnThreadId: live,
      });
      const eta = yield* inMinutes(5);
      yield* requests.progress({
        itemId: request.itemId,
        note: "Waiting",
        byThreadId: live,
        waitUntil: eta,
      });
      yield* infos.tell({ threadId: live, input: { kind: "status", text: "First build", eta } });
      yield* Ref.set(busy, true);
      yield* TestClock.adjust("6 minutes");
      yield* reactions.sweep();
      const alerts = yield* Ref.get(sent);
      assert.lengthOf(alerts, 1);
      assert.include(alerts[0]!.text, request.itemId);
      assert.notInclude(alerts[0]!.text, "First build");
      const pending = (yield* infos.overdue()).slots;
      assert.lengthOf(pending, 1);
      yield* reactions.sweep();
      assert.lengthOf(yield* Ref.get(sent), 1);
      yield* infos.tell({
        threadId: live,
        input: { kind: "status", text: "Next build", eta: yield* inMinutes(5) },
      });
      assert.isFalse(yield* infos.statusStillDue(pending[0]!.itemId));
      yield* Ref.set(busy, false);
      yield* reactions.sweep();
      assert.lengthOf(yield* Ref.get(sent), 1);
      yield* TestClock.adjust("6 minutes");
      yield* reactions.sweep();
      assert.include((yield* Ref.get(sent))[1]!.text, "Next build");
      yield* infos.tell({
        threadId: live,
        input: {
          kind: "status",
          text: "Delivery",
          about: request.itemId,
          eta: yield* inMinutes(5),
        },
      });
      yield* requests.close({ itemId: request.itemId, resolution: "done" });
      yield* TestClock.adjust("6 minutes");
      yield* reactions.sweep();
      assert.lengthOf(yield* Ref.get(sent), 2);
    }).pipe(Effect.provide(reactor));
  }),
);

it.effect("only the completed delegate's stale status retires before a reminder", () =>
  Effect.gen(function* () {
    const { sent, reactor } = yield* setup(0);
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const infos = yield* Notices.Notices;
      const reactions = yield* Delivery.Delivery;
      yield* sql`CREATE TABLE IF NOT EXISTS t3_jobs (thread_id TEXT, ended_at TEXT, wake TEXT)`;
      const eta = yield* inMinutes(5);
      const start = yield* inMinutes(-1);
      const finish = yield* inMinutes(1);
      for (const name of ["acknowledged", "pending", "job", "request", "queued"]) {
        const child = ThreadId.make("thread:delegated-task:" + name);
        const request =
          name === "request"
            ? yield* (yield* Requests.Requests).create({
                text: "Check delivery",
                kind: "request",
                askerThreadId: asker,
                blockedOnThreadId: child,
              })
            : undefined;
        yield* infos.tell({
          threadId: child,
          input: { kind: "status", text: name, eta, ...(request ? { about: request.itemId } : {}) },
        });
        yield* sql`INSERT INTO orchestration_v2_projection_runs
          (run_id,thread_id,ordinal,provider,status,requested_at,completed_at,payload_json)
          VALUES (${name},${child},1,'test','completed',${start},${finish},${JSON.stringify({ delegatedTaskId: name })})`;
        yield* sql`INSERT INTO orchestration_v2_projection_subagents
          (subagent_id,thread_id,parent_node_id,provider,child_thread_id,origin,status,completed_at,updated_at,payload_json,completion_delivery_state)
          VALUES (${name},${asker},'root','test',${child},'app_owned','completed',${finish},${finish},'{}',${name === "pending" ? "pending" : "acknowledged"})`;
        if (name === "job") yield* sql`INSERT INTO t3_jobs VALUES (${child},NULL,'pending')`;
        if (name === "queued")
          yield* sql`INSERT INTO orchestration_v2_projection_runs
          (run_id,thread_id,ordinal,provider,status,requested_at,payload_json)
          VALUES ('next',${child},2,'test','queued',${finish},'{}')`;
      }
      yield* TestClock.adjust("6 minutes");
      yield* reactions.sweep();
      assert.sameMembers(
        (yield* Ref.get(sent)).map((row) => row.threadId),
        ["pending", "job", "request", "queued"].map((name) =>
          ThreadId.make("thread:delegated-task:" + name),
        ),
      );
      assert.lengthOf(
        yield* sql`SELECT 1 FROM info_items WHERE ended_at IS NOT NULL AND text='acknowledged'`,
        1,
      );
    }).pipe(Effect.provide(reactor));
  }),
);

it.effect(
  "a check whose generation fails is handed back and retried once the provider recovers",
  () =>
    Effect.gen(function* () {
      // One generation fails, then the provider answers again.
      const { generations, reactor } = yield* setup(0, 1);
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const infos = yield* Notices.Notices;
        const reactions = yield* Delivery.Delivery;
        const reply = "Fixed on main.\nThe build passes now.";
        const pausedCards = () =>
          infos
            .listLive()
            .pipe(
              Effect.map((snapshot) =>
                snapshot.items.filter(
                  (item) => item.source === "t3" && item.key?.startsWith("check:") === true,
                ),
              ),
            );
        yield* infos.recordTurnEnd({
          runId: "run-check",
          threadId: live,
          model: "model-live",
          told: false,
          lastMessage: reply,
          checkMessage: reply,
        });

        // The generation fails: the check pauses and shows its card, but the turn is not spent.
        yield* reactions.sweep();
        assert.strictEqual(yield* Ref.get(generations), 1);
        assert.deepStrictEqual(
          yield* sql<{
            state: string;
          }>`SELECT checked_at AS state FROM info_turns WHERE run_id='run-check'`,
          [{ state: null }],
        );
        assert.strictEqual((yield* infos.pendingChecks()).length, 1);
        const paused = yield* pausedCards();
        assert.lengthOf(paused, 1);
        assert.include(paused[0]!.text, "Result check paused");

        // During the backoff the sweep leaves the turn pending instead of spending it.
        yield* reactions.sweep();
        assert.strictEqual(yield* Ref.get(generations), 1);

        // After the backoff the same turn is checked exactly once, and the pause card ends.
        yield* TestClock.adjust("5 minutes");
        yield* reactions.sweep();
        assert.strictEqual(yield* Ref.get(generations), 2);
        const checked = yield* sql<{ label: string; checkedAt: string | null }>`
        SELECT label, checked_at AS "checkedAt" FROM info_turns WHERE run_id='run-check'`;
        assert.strictEqual(checked[0]?.label, "no_miss");
        assert.isNotNull(checked[0]?.checkedAt);
        assert.deepStrictEqual(yield* infos.pendingChecks(), []);
        assert.lengthOf(yield* pausedCards(), 0);

        // Nothing is owed any more, so later sweeps generate nothing.
        yield* TestClock.adjust("10 minutes");
        yield* reactions.sweep();
        assert.strictEqual(yield* Ref.get(generations), 2);
      }).pipe(Effect.provide(reactor));
    }),
);
