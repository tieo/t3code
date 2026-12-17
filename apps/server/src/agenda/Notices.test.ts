import * as Option from "effect/Option";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { extractAgenda } from "./Extraction.ts";
import { EnvironmentId, ProjectId, MessageId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as Requests from "./Requests.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Notices from "./Notices.ts";

const asker = ThreadId.make("thread-asker");
const worker = ThreadId.make("thread-worker");

const layer = Notices.layer.pipe(
  Layer.provideMerge(Requests.layer),
  Layer.provideMerge(Layer.mergeAll(SqlitePersistence.layerMemory, NodeCrypto.layer)),
);

const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

it.layer(layer)("Notices", (it) => {
  it.effect("Agenda resolves one exact user message only while its thread is accessible", () =>
    Effect.gen(function* () {
      const infos = yield* Notices.Notices;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("agenda-source");
      const messageId = MessageId.make("agenda-message");
      const at = yield* nowIso;
      yield* sql`INSERT INTO orchestration_v2_projection_threads
      (thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
      VALUES (${threadId},'project','Agenda','codex','default','default',${at},${at},'{}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_messages
      (message_id,thread_id,role,streaming,created_at,updated_at,payload_json)
      VALUES (${messageId},${threadId},'user',0,${at},${at},${JSON.stringify({ text: "a".repeat(1500) })})`;
      const open = yield* Requests.Requests;
      const { itemId: requestId } = yield* open.create({
        text: "Verify",
        kind: "request",
        askerThreadId: threadId,
        sourceMessageId: messageId,
      });
      const input = { requestId, threadId, messageId, sourceRevision: null };
      assert.strictEqual((yield* infos.agendaSource(input))?.length, 1200);
      assert.isNull(yield* infos.agendaSource({ ...input, threadId: worker }));
      assert.isNull(yield* infos.agendaSource({ ...input, messageId: MessageId.make("other") }));
      yield* open.moveThread({ from: threadId, to: worker });
      assert.strictEqual((yield* infos.agendaSource(input))?.length, 1200);
      assert.isNull(yield* infos.agendaSource({ ...input, threadId: worker }));
      yield* sql`INSERT INTO agenda_intake (thread_id,message_id,role,sequence,created_at,revision)
        VALUES (${threadId},${messageId},'user',42,${at},${at})`;
      assert.isNull(yield* infos.agendaSource(input));
      assert.strictEqual(
        (yield* infos.agendaSource({ ...input, sourceRevision: 42 }))?.length,
        1200,
      );
      yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at=${at} WHERE thread_id=${threadId}`;
      assert.isNull(yield* infos.agendaSource({ ...input, sourceRevision: 42 }));
      yield* open.close({ itemId: requestId, resolution: "done" });
    }),
  );

  it.effect("a turn that ends without telling shows on the requests its thread owns", () =>
    Effect.gen(function* () {
      const openItems = yield* Requests.Requests;
      const infos = yield* Notices.Notices;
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

  it.effect("Agenda separates explicit queue holds from unmarked and released runs", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const infos = yield* Notices.Notices;
      const at = yield* nowIso;
      const threadId = ThreadId.make("held-owner");
      yield* sql`INSERT INTO orchestration_v2_projection_threads
        (thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
        VALUES (${threadId},'project','Paused export','codex','default','default',${at},${at},'{}')`;
      const snapshot = () =>
        infos.subscribeAgenda({ includeHeldRuns: true }).pipe(
          Stream.takeUntil((p) => p.complete),
          Stream.runCollect,
          Effect.map((pages) =>
            Array.from(pages)
              .flatMap((page) => page.items)
              .filter((item) => item.threadId === threadId),
          ),
        );
      for (const [id, n, fields] of [
        ["pending", 1, {}],
        ["hold", 2, { queueHeld: true, queueHeldAt: at, queueHoldReason: "stop" }],
      ] as const) {
        yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,provider_instance_id,status,requested_at,payload_json)
        VALUES (${id},${threadId},${n},'codex','codex','queued',${at},${JSON.stringify(fields)})`;
      }
      const held = yield* snapshot();
      assert.deepStrictEqual(
        held.map((item) => [item.id, item.kind, item.text]),
        [["held:hold", "held", "Paused export"]],
      );
      const ready = yield* Deferred.make<void>();
      const changes = yield* Effect.forkChild(
        infos.subscribeAgenda({ includeHeldRuns: true }).pipe(
          Stream.tap((page) => (page.complete ? Deferred.succeed(ready, undefined) : Effect.void)),
          Stream.filter((page) => !page.reset),
          Stream.take(1),
          Stream.runCollect,
        ),
      );
      yield* Deferred.await(ready);
      yield* infos.notifyAgenda();
      yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json='{"queueHeld":false}' WHERE run_id='hold'`;
      yield* infos.notifyAgenda();
      const [removed] = yield* Fiber.join(changes);
      assert.deepStrictEqual(removed?.removed, ["held:hold"]);
      assert.deepStrictEqual(yield* snapshot(), []);
      yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE thread_id=${threadId}`;
    }),
  );

  it.effect("Agenda pages the assistant's requests and retires only the one that closed", () =>
    Effect.gen(function* () {
      const infos = yield* Notices.Notices;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT OR IGNORE INTO orchestration_v2_projection_threads (thread_id,project_id,title,
          default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
        VALUES (${asker},'project','Asker','codex','default','default','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z','{}')`;
      yield* sql`INSERT INTO agenda_assistant_shadow_items (item_id,origin,state,thread_id,asks,created_at)
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<205)
        SELECT 'shadow:agenda-'||i,'assistant','open',${asker},1,'2026-01-01T00:00:00Z' FROM n`;
      // The first load arrives as several pages; only the last of them is complete.
      const ready = yield* Deferred.make<void>();
      const events = yield* Effect.forkChild(
        infos.subscribeAgenda().pipe(
          Stream.tap((page) => (page.complete ? Deferred.succeed(ready, undefined) : Effect.void)),
          Stream.takeUntil((page) => !page.reset && page.removed.length > 0),
          Stream.runCollect,
        ),
      );
      yield* Deferred.await(ready);
      yield* sql`UPDATE agenda_assistant_shadow_items SET state='closed',closed_at='2026-01-02T00:00:00Z',
        resolution='done' WHERE item_id='shadow:agenda-7'`;
      yield* infos.notifyAgenda();
      const pages = Array.from(yield* Fiber.join(events));
      const firstLoad = pages.slice(0, pages.findIndex((page) => page.complete) + 1);
      const rows = firstLoad.flatMap((page) => page.items);
      assert.isTrue(firstLoad.length > 1);
      assert.isTrue(firstLoad[0]!.reset);
      assert.isTrue(
        rows.some((row) => row.id === "shadow:agenda-205" && row.section === "in_the_works"),
      );
      const last = pages.at(-1)!;
      assert.deepStrictEqual(last.removed, ["shadow:agenda-7"]);
      assert.deepStrictEqual(last.items, []);
      yield* sql`DELETE FROM agenda_assistant_shadow_items WHERE item_id LIKE 'shadow:agenda-%'`;
    }),
  );

  it.effect(
    "a thread that departs to another environment hands its requests on and drops its intake",
    () =>
      Effect.gen(function* () {
        const open = yield* Requests.Requests;
        const sql = yield* SqlClient.SqlClient;
        const at = yield* nowIso;
        const departing = ThreadId.make("thread-departing");
        const staying = ThreadId.make("thread-staying");
        for (const id of [departing, staying]) {
          yield* sql`INSERT INTO orchestration_v2_projection_threads
          (thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
          VALUES (${id},'project','Move','codex','default','default',${at},${at},'{}')`;
          yield* sql`INSERT INTO agenda_intake (thread_id,message_id,role,sequence,created_at,revision)
          VALUES (${id},'m1','user',1,${at},${at})`;
          yield* sql`INSERT INTO agenda_visual_events (turn_item_id,thread_id,run_id,ordinal,sequence)
          VALUES (${"v:" + id},${id},'r1',1,1)`;
          yield* sql`INSERT INTO agenda_extraction_progress (thread_id,last_sequence,processed,scanned_units)
          VALUES (${id},1,1,1)`;
        }
        const owed = yield* open.create({
          text: "Verify the export",
          kind: "request",
          askerThreadId: asker,
          blockedOnThreadId: departing,
        });
        const kept = yield* open.create({
          text: "Unrelated",
          kind: "request",
          askerThreadId: asker,
          blockedOnThreadId: staying,
        });
        const count = (table: string, id: ThreadId) =>
          sql
            .unsafe<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE thread_id = '${id}'`)
            .pipe(Effect.map((rows) => rows[0]?.n ?? 0));
        const departed = JSON.stringify({
          handoff: { state: "departed", environmentId: "env-east", threadId: "thread-remote" },
        });
        yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = ${departed}
        WHERE thread_id = ${departing}`;
        const [moved] = yield* open.list({ state: "open", itemId: owed.itemId });
        assert.isNull(moved?.blockedOnThreadId);
        assert.deepStrictEqual(moved?.remoteBlocker, {
          environmentId: EnvironmentId.make("env-east"),
          threadId: ThreadId.make("thread-remote"),
        });
        for (const table of [
          "agenda_intake",
          "agenda_visual_events",
          "agenda_extraction_progress",
        ]) {
          assert.strictEqual(yield* count(table, departing), 0, table);
          assert.strictEqual(yield* count(table, staying), 1, table);
        }
        const [other] = yield* open.list({ state: "open", itemId: kept.itemId });
        assert.strictEqual(other?.blockedOnThreadId, staying);
        assert.isUndefined(other?.remoteBlocker);
        // Another write to the departed thread changes nothing.
        yield* sql`UPDATE orchestration_v2_projection_threads SET title = 'Moved' WHERE thread_id = ${departing}`;
        assert.deepStrictEqual(
          (yield* open.list({ state: "open", itemId: owed.itemId }))[0],
          moved,
        );
      }),
  );

  it.effect(
    "every open card ends once with a recorded resolution and a second start changes nothing",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const at = yield* nowIso;
        const thread = ThreadId.make("thread-cards");
        const kinds = ["result", "failure", "status", "decide", "act"] as const;
        for (const kind of kinds) {
          yield* sql`INSERT INTO info_items (item_id, kind, text, source, thread_id, created_at)
          VALUES (${"info:old:" + kind}, ${kind}, ${kind}, 'agent', ${thread}, ${at})`;
        }
        // A replaced card and an ended one are not open and keep their own marks.
        yield* sql`INSERT INTO info_items (item_id, kind, text, source, thread_id, created_at, replaced_by)
        VALUES ('info:old:replaced', 'result', 'r', 'agent', ${thread}, ${at}, 'info:old:result')`;
        yield* sql`INSERT INTO info_items (item_id, kind, text, source, thread_id, created_at, ended_at)
        VALUES ('info:old:ended', 'result', 'e', 'agent', ${thread}, ${at}, ${at})`;
        const openCards = () =>
          sql<{ n: number }>`SELECT COUNT(*) AS n FROM info_items
          WHERE ended_at IS NULL AND replaced_by IS NULL AND thread_id = ${thread}`.pipe(
            Effect.map((rows) => rows[0]?.n),
          );
        const snapshot = () =>
          sql`SELECT item_id, ended_at, withdrawn_at, withdrawn_by FROM info_items
          WHERE thread_id = ${thread} ORDER BY item_id`;
        // A store from before cards were retired has no retirement mark.
        yield* sql`DELETE FROM info_meta WHERE key = 'cards_retired'`;
        assert.strictEqual(yield* openCards(), 5);
        const start = Effect.scoped(Layer.build(Layer.fresh(Notices.layerProvided)));
        yield* start;
        assert.strictEqual(yield* openCards(), 0);
        const ended = yield* snapshot();
        for (const kind of kinds) {
          const row = ended.find((entry) => entry.item_id === "info:old:" + kind);
          assert.isString(row?.ended_at);
          assert.strictEqual(row?.withdrawn_by, "t3:cards-retired");
        }
        const earlier = ended.find((entry) => entry.item_id === "info:old:ended");
        assert.isNull(earlier?.withdrawn_by);
        yield* sql`INSERT INTO info_items (item_id, kind, text, source, thread_id, created_at)
        VALUES ('info:later', 'secret', 'sign in', 't3', ${thread}, ${at})`;
        const before = yield* snapshot();
        yield* start;
        assert.deepStrictEqual(yield* snapshot(), before);
      }),
  );
});

// Its own store: moving the clock a day on would make other tests' slots overdue.
it.effect("result checks stop at a daily cap per model, counted beside its miss rate", () =>
  Effect.gen(function* () {
    const infos = yield* Notices.Notices;
    const thread = ThreadId.make("thread-model-cap");
    const untold = (index: number) =>
      infos.recordTurnEnd({
        runId: `run-cap-${index}`,
        threadId: thread,
        model: "model-cap",
        told: false,
        lastMessage: "Done.",
      });
    const cap = Notices.RESULT_CHECKS_PER_DAY;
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
    assert.isAtMost(rate?.checkCostTodayUsd ?? Infinity, Notices.RESULT_CHECK_BUDGET_USD);
    assert.isAbove(rate?.checkCostTodayUsd ?? 0, Notices.RESULT_CHECK_BUDGET_USD * 0.95);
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
    const infos = yield* Notices.Notices;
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
it.effect(
  "Agenda reviews only a current scoped span and commits one reversible decision per version",
  () =>
    Effect.gen(function* () {
      const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
        prefix: "candidate-review-",
      });
      const database = SqlitePersistence.layerFromPath(
        (yield* Path.Path).join(directory, "statev2.sqlite"),
      );
      const services = Notices.layer.pipe(
        Layer.provideMerge(Requests.layer),
        Layer.provideMerge(Layer.merge(database, NodeCrypto.layer)),
      );
      const { scope, ref, create, a } = yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const infos = yield* Notices.Notices;

        const at = yield* nowIso;
        const environmentId = EnvironmentId.make("local");
        const scope = { environmentId, projectId: ProjectId.make("project"), threadId: asker };
        const messageId = MessageId.make("source");
        const text = "🧪. Fix app.ts. Keep drafts.";
        yield* sql`INSERT INTO projection_projects(project_id,title,workspace_root,created_at,updated_at,scripts_json) VALUES ('project','Same','/a',${at},${at},'[]'),('second','Same','/b',${at},${at},'[]')`;
        yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
 VALUES (${asker},'project','Agenda','codex','default','default',${at},${at},'{}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,role,streaming,created_at,updated_at,payload_json)
 VALUES (${messageId},${asker},'user',0,${at},${at},${JSON.stringify({ text })})`;
        yield* sql`INSERT INTO agenda_intake(thread_id,message_id,role,sequence,created_at,revision,extractor_version,extraction_json)
 VALUES (${asker},${messageId},'user',42,${at},${at},1,${JSON.stringify(extractAgenda("user", text))})`;
        const { readCandidates: read, decideCandidate: decide } = infos;
        const page = yield* read(environmentId, { scope });
        assert.lengthOf(page.items, 2);
        const ref = page.items[0]!.ref;
        assert.isNull(page.source);
        const mismatched = { ...ref, extractorVersion: ref.extractorVersion + 1 };
        yield* read(environmentId, { scope, ref: mismatched }).pipe(Effect.flip);
        yield* decide(environmentId, { ref: mismatched, version: 0, action: "create" }).pipe(
          Effect.flip,
        );
        assert.strictEqual((yield* read(environmentId, { scope, ref })).source, "Fix app.ts.");
        for (const invalid of [
          { ...scope, threadId: worker },
          { ...scope, projectId: ProjectId.make("other") },
          { ...scope, environmentId: EnvironmentId.make("other") },
        ]) {
          yield* read(environmentId, { scope: invalid, ref }).pipe(Effect.flip);
          yield* read(environmentId, { scope: invalid, after: { ...ref, window: scope } }).pipe(
            Effect.flip,
          );
        }
        assert.isNull((yield* read(environmentId, { scope, ref, metadataOnly: true })).source);
        const ready = yield* Deferred.make<void>();
        const events = yield* Effect.forkChild(
          infos.watchCandidates(environmentId, scope).pipe(
            Stream.tap(() => Deferred.succeed(ready, undefined)),
            Stream.take(2),
            Stream.runCollect,
          ),
        );
        yield* Deferred.await(ready);
        yield* infos.notifyAgenda();
        yield* sql`INSERT INTO agenda_intake(thread_id,message_id,role,sequence,created_at,revision,extractor_version,extraction_json)
        VALUES (${worker},'unrelated','user',400,${at},${at},1,${JSON.stringify(extractAgenda("user", text))})`;
        yield* infos.notifyAgenda();
        const create = { ref, version: 0, action: "create" } as const;
        yield* sql`CREATE TRIGGER reject_review BEFORE INSERT ON agenda_reviews BEGIN SELECT RAISE(ABORT,'no receipt'); END`;
        yield* decide(environmentId, create).pipe(Effect.flip);
        assert.lengthOf(yield* sql`SELECT * FROM open_items`, 0);
        yield* sql`DROP TRIGGER reject_review`;
        const [a, b] = yield* Effect.all(
          [decide(environmentId, create), decide(environmentId, create)],
          { concurrency: 2 },
        );
        assert.deepStrictEqual(a, b);
        assert.deepStrictEqual(yield* Fiber.join(events), [1, 2]);
        yield* sql`DELETE FROM agenda_intake WHERE thread_id=${worker}`;
        return { scope, ref, create, a };
      }).pipe(Effect.provide(Layer.fresh(services)));
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const infos = yield* Notices.Notices;
        const open = yield* Requests.Requests;
        const { readCandidates: read, decideCandidate: decide } = infos;
        const { environmentId } = scope;
        const at = yield* nowIso;
        assert.deepStrictEqual(yield* decide(environmentId, create), a);
        const pointer = {
          threadId: asker,
          messageId: ref.messageId,
          requestId: a.target!,
          sourceRevision: ref.sequence,
        };
        assert.strictEqual(yield* infos.agendaSource(pointer), "Fix app.ts.");
        assert.lengthOf(yield* sql`SELECT * FROM open_items`, 1);
        yield* decide(environmentId, { ...create, action: "dismiss" }).pipe(Effect.flip);
        yield* decide(environmentId, { ref, version: 1, action: "drop-created" });
        assert.lengthOf(yield* sql`SELECT * FROM open_items WHERE closed_at IS NULL`, 0);
        yield* decide(environmentId, create).pipe(Effect.flip);
        const { itemId } = yield* open.create({
          text: "Existing",
          kind: "request",
          askerThreadId: asker,
        });
        const other = yield* open.create({
          text: "Unrelated",
          kind: "request",
          askerThreadId: worker,
        });
        yield* decide(environmentId, {
          ref,
          version: 2,
          action: "attach",
          target: other.itemId,
        }).pipe(Effect.flip);
        yield* decide(environmentId, { ref, version: 2, action: "attach", target: itemId });
        yield* decide(environmentId, { ref, version: 3, action: "undo" });
        assert.lengthOf(yield* sql`SELECT * FROM open_items WHERE closed_at IS NULL`, 2);
        yield* decide(environmentId, { ref, version: 4, action: "dismiss" });
        yield* decide(environmentId, { ref, version: 5, action: "undo" });
        yield* sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<25)
      INSERT INTO open_items(item_id,text,kind,asker_thread_id,created_at)
      SELECT 'open-item:batch'||i,'Task '||i,'request',${asker},${at} FROM n`;
        const firstTargets = yield* read(environmentId, { scope, ref });
        assert.lengthOf(firstTargets.targets, 20);
        const older = yield* read(environmentId, {
          scope,
          ref,
          targetAfter: firstTargets.targetNext!,
        });
        assert.lengthOf(older.targets, 6);
        assert.strictEqual(
          new Set([...older.targets, ...firstTargets.targets].map((t) => t.itemId)).size,
          26,
        );
        yield* read(environmentId, { scope, ref, targetAfter: other.itemId }).pipe(Effect.flip);
        const second = (yield* read(environmentId, { scope })).items[1]!.ref;
        const sibling = yield* decide(environmentId, { ref: second, version: 0, action: "create" });
        yield* sql`UPDATE open_items SET last_progress_at=${at} WHERE item_id=${sibling.target!}`;
        yield* decide(environmentId, { ref: second, version: 1, action: "drop-created" }).pipe(
          Effect.flip,
        );
        yield* sql`UPDATE agenda_intake SET sequence=43`;
        assert.isNull(yield* infos.agendaSource({ ...pointer, sourceRevision: 43 }));
        yield* decide(environmentId, { ref, version: 6, action: "create" }).pipe(Effect.flip);
        yield* read(environmentId, { scope, ref }).pipe(Effect.flip);
        assert.strictEqual((yield* read(environmentId, { scope })).items[0]?.version, 0);
        yield* sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<205)
      INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,role,streaming,created_at,updated_at,payload_json)
      SELECT 'page:'||i,${asker},'assistant',0,${at},${at},'{"text":"I will check."}' FROM n`;
        yield* sql`INSERT INTO agenda_intake(thread_id,message_id,role,sequence,created_at,revision,extractor_version,extraction_json)
      SELECT thread_id,message_id,role,100+row_number() OVER(ORDER BY message_id),created_at,updated_at,1,${JSON.stringify(extractAgenda("assistant", "I will check."))} FROM orchestration_v2_projection_messages WHERE message_id LIKE 'page:%'`;
        const seen = new Set<string>();
        let page = yield* read(environmentId, { scope });
        for (let i = 0; i < 12; i++) {
          assert.isNull(page.source);
          for (const row of page.items) seen.add(row.ref.sequence + "." + row.ref.start);
          if (!page.next) break;
          page = yield* read(environmentId, { scope, after: page.next });
        }
        assert.isNull(page.next);
        assert.strictEqual(seen.size, 207);
        yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
 VALUES (${worker},'second','Agenda','codex','default','default',${at},${at},'{}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,role,streaming,created_at,updated_at,payload_json)
 VALUES ('external',${worker},'user',0,${at},${at},'{"text":"Check the other project."}')`;
        yield* sql`INSERT INTO agenda_intake(thread_id,message_id,role,sequence,created_at,revision,extractor_version,extraction_json)
 VALUES (${worker},'external','user',500,${at},${at},1,${JSON.stringify(extractAgenda("user", "Check the other project."))})`;
        const project = { ...scope, threadId: null };
        const all = { ...project, projectId: null };
        const global = yield* read(environmentId, { scope: all });
        const local = yield* read(environmentId, { scope: project });
        assert.lengthOf(global.items, 20);
        assert.strictEqual(global.items[0]?.ref.threadId, worker);
        assert.strictEqual(global.items[0]?.ref.projectId, "second");
        assert.deepStrictEqual(global.items[1]?.ref, local.items[0]?.ref);
        assert.isNull(global.source);
        assert.lengthOf(global.targets, 0);
        const remote = global.items[0]!.ref;
        yield* read(environmentId, { scope: all, ref: remote }).pipe(Effect.flip);
        assert.strictEqual(
          (yield* read(environmentId, { scope: remote, ref: remote })).source,
          "Check the other project.",
        );
        yield* read(environmentId, { scope: project, after: global.next! }).pipe(Effect.flip);
        yield* read(environmentId, { scope, after: local.next! }).pipe(Effect.flip);
        yield* read(environmentId, { scope: all, after: local.next! }).pipe(Effect.flip);
        yield* read(environmentId, { scope: { ...scope, projectId: null } }).pipe(Effect.flip);
        const revision = Effect.fn("test.scopeRevision")(function* (
          window: typeof all | typeof project,
        ) {
          return yield* infos
            .watchCandidates(environmentId, window)
            .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
        });
        const beforeAll = yield* revision(all);
        const beforeProject = yield* revision(project);
        yield* sql`UPDATE orchestration_v2_projection_threads SET title='Renamed' WHERE thread_id=${worker}`;
        assert.strictEqual(yield* revision(project), beforeProject);
        assert.strictEqual(yield* revision(all), beforeAll + 1);
        yield* sql`UPDATE orchestration_v2_projection_threads SET project_id='project' WHERE thread_id=${worker}`;
        assert.strictEqual(yield* revision(project), beforeProject + 1);
        yield* read(environmentId, { scope: remote, ref: remote }).pipe(Effect.flip);
        yield* sql`UPDATE orchestration_v2_projection_threads SET project_id='second' WHERE thread_id=${worker}`;
        assert.strictEqual(yield* revision(project), beforeProject + 2);
        yield* sql`UPDATE projection_projects SET deleted_at=${at} WHERE project_id='second'`;
        yield* decide(environmentId, { ref: remote, version: 0, action: "create" }).pipe(
          Effect.flip,
        );
        assert.deepStrictEqual((yield* read(environmentId, { scope: all })).items, local.items);
        const subscribed = yield* Deferred.make<void>();
        const rejected = yield* Effect.forkChild(
          infos.watchCandidates(environmentId, scope).pipe(
            Stream.tap(() => Deferred.succeed(subscribed, undefined)),
            Stream.runDrain,
            Effect.flip,
          ),
        );
        yield* Deferred.await(subscribed);
        yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at=${at}`;
        yield* infos.notifyAgenda();
        assert.strictEqual((yield* Fiber.join(rejected))._tag, "InfoItemsError");
        yield* decide(environmentId, {
          ref: page.items[0]!.ref,
          version: 0,
          action: "create",
        }).pipe(Effect.flip);
        yield* read(environmentId, { scope }).pipe(Effect.flip);
      }).pipe(Effect.provide(Layer.fresh(services)));
    }).pipe(Effect.provide(NodeServices.layer)),
);
