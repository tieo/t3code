import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { OpenItemId, RunId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { assistantAgendaRows } from "./assistantAgenda.ts";
import * as Owner from "./OwnerContinuations.ts";
import * as Requests from "./Requests.ts";
import { startRequestThread } from "./RequestThreads.ts";
import { installAgendaSchema } from "./Schema.ts";

const asker = "thread-asker";
const project = ProjectId.make("project-1");
const provider = ProviderInstanceId.make("codex");
const at = "2026-12-17T10:00:00.000Z";

const setup = Effect.gen(function* () {
  const launches = yield* Ref.make<ReadonlyArray<Record<string, unknown>>>([]);
  const failing = yield* Ref.make(false);
  const services = Layer.mergeAll(
    Layer.succeed(ThreadLaunchService.ThreadLaunchService, {
      launch: (input: { readonly threadId?: string }) =>
        Effect.gen(function* () {
          if (yield* Ref.get(failing))
            return yield* Effect.fail(new Error("no workspace") as never);
          yield* Ref.update(launches, (all) => [...all, input]);
          return { threadId: input.threadId, resumed: false, projection: {} };
        }),
    } as never),
    Layer.succeed(ThreadManagement.ThreadManagementService, {
      getThreadShell: () => Effect.succeed({ projectId: project }),
    } as never),
    Layer.succeed(ProjectService.ProjectService, { getById: () => Effect.succeedNone } as never),
    ServerSettings.layerTest(),
  );
  const layer = Layer.mergeAll(SqlitePersistence.layerMemory, NodeCrypto.layer).pipe(
    Layer.provideMerge(services),
  );
  return { launches, failing, layer };
});

const firstLaunch = (launches: Ref.Ref<ReadonlyArray<Record<string, unknown>>>) =>
  Effect.flatMap(Ref.get(launches), ([launch]) =>
    launch === undefined ? Effect.die("no thread was launched") : Effect.succeed(launch),
  );

const message = (id: string, text: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`INSERT INTO orchestration_v2_projection_messages
      (message_id,thread_id,role,streaming,created_at,updated_at,payload_json)
      VALUES (${id},${asker},'user',0,${at},${at},${JSON.stringify({ text })})`,
  );

/** A request of the assistant's store with one line and one ask per `[messageId, start, end]`. */
const request = (
  id: string,
  quote: string,
  asks: ReadonlyArray<readonly [string, number, number]> = [],
  state = "open",
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO agenda_assistant_shadow_items (item_id,origin,state,thread_id,source_message_id,asks,
        last_ask_at,created_at)
      VALUES (${id},'assistant',${state},${asker},'ask-1',${asks.length},${at},${at})`;
    yield* sql`INSERT INTO agenda_assistant_shadow_lines (item_id,line_id,quote,source_thread_id,source_message_id,
        start_offset,end_offset,status,status_at,status_by)
      VALUES (${id},1,${quote},${asker},'ask-1',0,${quote.length},'open',${at},'test')`;
    for (const [index, [messageId, start, end]] of asks.entries()) {
      yield* sql`INSERT INTO agenda_assistant_shadow_asks (item_id,thread_id,message_id,start_offset,at,relation,matched_by)
        VALUES (${id},${asker},${messageId},${start},${`2026-12-17T1${index}:00:00.000Z`},'repeat','test')`;
      yield* sql`INSERT INTO agenda_assistant_shadow_lines (item_id,line_id,quote,source_thread_id,source_message_id,
          start_offset,end_offset,status,status_at,status_by)
        VALUES (${id},${index + 2},'ask',${asker},${messageId},${start},${end},'open',${at},'test')`;
    }
  });

const checkDecisionScope = <E>(
  itemId: string,
  owner: string,
  valid: () => Effect.Effect<boolean, E>,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO agenda_assistant_shadow_entries(entry_id,kind,thread_id,decision_state,message_id,created_at)
      VALUES ('pending','decide',${owner},'open','question',${at})`;
    assert.isFalse(yield* valid(), "unscoped question still pending");
    yield* message("again", "Keep working on the other task");
    yield* sql`INSERT INTO agenda_assistant_shadow_asks(item_id,thread_id,message_id,start_offset,at,relation,matched_by)
      VALUES (${itemId},${asker},'again',0,'2026-12-17T10:01:00.000Z','repeat','test')`;
    yield* sql`UPDATE orchestration_v2_projection_messages SET created_at='2026-12-17T10:01:00.000Z',
      payload_json=json_set(payload_json,'$.createdBy','agent','$.creationSource','mobile') WHERE message_id='again'`;
    assert.isFalse(yield* valid(), "automated input");
    yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json=json_set(payload_json,'$.createdBy','user')
      WHERE message_id='again'`;
    yield* sql`UPDATE agenda_assistant_shadow_entries SET kind='act' WHERE entry_id='pending'`;
    assert.isFalse(yield* valid(), "an action still needs the user");
    yield* sql`UPDATE agenda_assistant_shadow_entries SET kind='decide' WHERE entry_id='pending'`;
    assert.isTrue(yield* valid(), "later human repeat of this outstanding request");
    yield* sql`UPDATE agenda_assistant_shadow_entries SET about_item_id=${itemId} WHERE entry_id='pending'`;
    assert.isFalse(yield* valid(), "the request itself requires a decision");
    yield* sql`UPDATE agenda_assistant_shadow_entries SET about_item_id=NULL,created_at='2026-12-17T10:02:00.000Z'
      WHERE entry_id='pending'`;
    assert.isFalse(yield* valid(), "a newer question still blocks");
    yield* sql`DELETE FROM agenda_assistant_shadow_entries WHERE entry_id='pending'`;
    yield* sql`DELETE FROM agenda_assistant_shadow_asks WHERE message_id='again'`;
  });

const prepare = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* installAgendaSchema(sql);
  yield* sql`INSERT INTO orchestration_v2_projection_threads
    (thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
    VALUES (${asker},'project-1','Asks','codex','default','default',${at},${at},'{}')`;
});

it.effect("starts one thread for a store request and the Agenda row names it as owner", () =>
  Effect.gen(function* () {
    const { launches, layer } = yield* setup;
    yield* Effect.gen(function* () {
      yield* prepare;
      yield* request("shadow:ask-1:0", "please fix the sidebar");
      const started = yield* startRequestThread({
        itemId: "shadow:ask-1:0",
        provider,
        model: "gpt-test",
      });
      assert.isTrue(started.created);
      const launch = yield* firstLaunch(launches);
      assert.strictEqual(launch.threadId, started.threadId);
      assert.strictEqual(launch.projectId, project);
      assert.deepStrictEqual(launch.modelSelection, { instanceId: provider, model: "gpt-test" });
      assert.include((launch.initialMessage as { text: string }).text, "> please fix the sidebar");

      const sql = yield* SqlClient.SqlClient;
      const rows = yield* assistantAgendaRows(sql, "2026-12-17T20:00:00.000Z");
      assert.strictEqual(
        rows.find((row) => row.id === "shadow:ask-1:0")?.ownerThreadId,
        started.threadId,
      );

      const again = yield* startRequestThread({
        itemId: "shadow:ask-1:0",
        provider,
        model: "gpt-test",
      });
      assert.deepStrictEqual(again, { threadId: started.threadId, created: false });
      assert.lengthOf(yield* Ref.get(launches), 1);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a failed start leaves no owner and a later call starts the thread", () =>
  Effect.gen(function* () {
    const { launches, failing, layer } = yield* setup;
    yield* Effect.gen(function* () {
      yield* prepare;
      yield* request("shadow:ask-1:0", "ship it");
      yield* Ref.set(failing, true);
      const error = yield* Effect.flip(
        startRequestThread({ itemId: "shadow:ask-1:0", provider, model: "gpt-test" }),
      );
      assert.strictEqual(error._tag, "InfoItemsError");
      const sql = yield* SqlClient.SqlClient;
      const [unowned] = yield* sql<{ readonly owner: string | null }>`
        SELECT owner_thread_id AS owner FROM agenda_assistant_shadow_items WHERE item_id='shadow:ask-1:0'`;
      assert.isNull(unowned?.owner);
      yield* Ref.set(failing, false);
      const started = yield* startRequestThread({
        itemId: "shadow:ask-1:0",
        provider,
        model: "gpt-test",
      });
      assert.isTrue(started.created);
      assert.lengthOf(yield* Ref.get(launches), 1);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("refuses an unknown or closed request and a start with no model to use", () =>
  Effect.gen(function* () {
    const { layer } = yield* setup;
    yield* Effect.gen(function* () {
      yield* prepare;
      yield* request("shadow:closed:0", "done", [], "closed");
      yield* request("shadow:open:0", "x");
      const missing = yield* Effect.flip(
        startRequestThread({ itemId: "shadow:missing:0", provider, model: "m" }),
      );
      assert.strictEqual(missing._tag, "InfoItemsError");
      const closed = yield* Effect.flip(
        startRequestThread({ itemId: "shadow:closed:0", provider, model: "m" }),
      );
      assert.strictEqual(closed._tag, "InfoItemsError");
      const unset = yield* Effect.flip(startRequestThread({ itemId: "shadow:open:0" }));
      assert.strictEqual(unset._tag, "InfoItemsError");
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at=${at} WHERE thread_id=${asker}`;
      const deleted = yield* Effect.flip(
        startRequestThread({ itemId: "shadow:open:0", projectId: project, provider, model: "m" }),
      );
      assert.strictEqual(deleted._tag, "InfoItemsError");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("quotes every stored ask as its message wrote it, oldest first", () =>
  Effect.gen(function* () {
    const { launches, layer } = yield* setup;
    yield* Effect.gen(function* () {
      yield* prepare;
      const first = "Hello. Please fix the sidebar. Thanks";
      const second = "Also make it dark.";
      yield* message("ask-1", first);
      yield* message("ask-2", second);
      yield* request("shadow:ask-1:7", "fix the sidebar and make it dark", [
        ["ask-1", 7, 31],
        ["ask-2", 0, second.length],
      ]);
      yield* startRequestThread({ itemId: "shadow:ask-1:7", provider, model: "gpt-test" });
      const launch = yield* firstLaunch(launches);
      const text = (launch.initialMessage as { text: string }).text;
      assert.include(text, "> Please fix the sidebar.\n\n> Also make it dark.");
      assert.notInclude(text, "fix the sidebar and make it dark");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("falls back to the request text when no ask can be read", () =>
  Effect.gen(function* () {
    const { launches, layer } = yield* setup;
    yield* Effect.gen(function* () {
      yield* prepare;
      yield* request("shadow:ask-1:0", "ship it", [["gone", 0, 5]]);
      yield* startRequestThread({ itemId: "shadow:ask-1:0", provider, model: "gpt-test" });
      const launch = yield* firstLaunch(launches);
      assert.include((launch.initialMessage as { text: string }).text, "> ship it");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("only recovers the open scope explicitly started by the user", () =>
  Effect.gen(function* () {
    const { layer, launches } = yield* setup;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* prepare;
      yield* Owner.installOwnerContinuations(sql);
      yield* sql`CREATE TABLE t3_jobs(job_id TEXT PRIMARY KEY,state TEXT)`;
      const itemId = OpenItemId.make("shadow:ask-1:0");
      yield* message("ask-1", "Fix the sidebar and test it");
      yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json=json_set(payload_json,'$.createdBy','user','$.creationSource','web') WHERE message_id='ask-1'`;
      yield* request(itemId, "Fix the sidebar", [["ask-1", 0, 15]]);
      yield* sql`UPDATE agenda_assistant_shadow_lines SET quote='test it', start_offset=20,end_offset=27 WHERE line_id=2`;
      yield* sql`INSERT INTO agenda_assistant_shadow_lines
        (item_id,line_id,quote,source_thread_id,source_message_id,start_offset,end_offset,status,status_at,status_by)
        VALUES (${itemId},3,'foreign','other','unrelated',0,7,'open',${at},'test')`;
      const input = { itemId, provider, model: "gpt-test" };
      const { threadId } = yield* startRequestThread(input);
      const launch = yield* firstLaunch(launches);
      assert.include(
        (launch.initialMessage as { text: string }).text,
        "> Fix the sidebar\n\n> test it",
      );
      assert.isFalse((yield* startRequestThread(input)).created);
      const run = RunId.make("run:started");
      yield* sql`INSERT INTO orchestration_v2_projection_threads
        (thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
        VALUES (${threadId},'project-1','Work','codex','default','default',${at},${at},'{}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id,thread_id,ordinal,provider,status,requested_at,completed_at,payload_json)
        VALUES (${run},${threadId},1,'codex','completed',${at},${at},'{}')`;
      const recover = () =>
        sql.withTransaction(Owner.reconcileStartedRequest(sql, itemId, threadId, run, at));
      yield* sql`UPDATE agenda_assistant_shadow_items SET work_state='needs_user'`;
      assert.isFalse(yield* recover());
      yield* sql`UPDATE agenda_assistant_shadow_items SET work_state='in_progress'`;
      yield* sql`UPDATE agenda_assistant_shadow_lines SET status='claimed' WHERE source_thread_id=${asker}`;
      assert.isFalse(yield* recover());
      yield* sql`UPDATE agenda_assistant_shadow_lines SET status='open' WHERE source_thread_id=${asker}`;
      const later = "2026-12-17T11:00:00.000Z";
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json=json_set(payload_json,'$.snoozedUntil',${later}) WHERE thread_id=${threadId}`;
      assert.isFalse(yield* recover());
      yield* Owner.retryStartedRequests(sql, at);
      assert.isEmpty(yield* sql`SELECT * FROM owner_continuation_wakes`);
      yield* sql`UPDATE agenda_assistant_shadow_items SET waiting_on='job'`;
      yield* Owner.retryStartedRequests(sql, later);
      assert.isEmpty(yield* sql`SELECT * FROM owner_continuation_wakes`);
      yield* sql`UPDATE agenda_assistant_shadow_items SET waiting_on=NULL`;
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json=json_set(payload_json,'$.settledAt',${later}) WHERE thread_id=${threadId}`;
      yield* Owner.retryStartedRequests(sql, later);
      assert.isEmpty(yield* sql`SELECT * FROM owner_continuation_wakes`);
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json='{}' WHERE thread_id=${threadId}`;
      yield* Owner.retryStartedRequests(sql, later);
      yield* Owner.retryStartedRequests(sql, later);
      assert.isFalse(yield* recover());
      assert.lengthOf(yield* sql`SELECT * FROM owner_continuation_wakes`, 1);
      const valid = () =>
        Owner.isOwnerContinuationAdmissible(
          sql,
          { requestId: itemId, revision: 1 },
          { ownerThreadId: threadId, terminalRunId: run, now: later },
        );
      assert.isTrue(yield* valid());
      yield* checkDecisionScope(itemId, threadId, valid);
      yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at=${later} WHERE thread_id=${asker}`;
      assert.isFalse(yield* valid());
      yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at=NULL WHERE thread_id=${asker}`;
      assert.isTrue(yield* valid());
      yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id,thread_id,ordinal,provider,status,requested_at,completed_at,payload_json)
        VALUES ('run:stopped',${threadId},2,'codex','interrupted',${later},${later},'{}')`;
      assert.isFalse(yield* valid());
      yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id='run:stopped'`;
      yield* sql`UPDATE agenda_assistant_shadow_lines SET quote='Changed scope' WHERE line_id=1`;
      assert.isFalse(yield* valid());
    }).pipe(Effect.provide(Requests.layer.pipe(Layer.provideMerge(layer))));
  }),
);

it.effect(
  "recovers direct in-thread work once and respects wait, stop, supersession and completion",
  () =>
    Effect.gen(function* () {
      const { layer } = yield* setup;
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* prepare;
        yield* Owner.installOwnerContinuations(sql);
        yield* sql`CREATE TABLE t3_jobs(job_id TEXT PRIMARY KEY,state TEXT)`;
        const itemId = OpenItemId.make("shadow:direct:0");
        yield* message("ask-1", "Please finish the direct task");
        yield* sql`UPDATE orchestration_v2_projection_messages
        SET payload_json=json_set(payload_json,'$.createdBy','user','$.creationSource','web')
        WHERE message_id='ask-1'`;
        yield* request(itemId, "Please finish the direct task", [["ask-1", 0, 29]]);
        yield* sql`UPDATE agenda_assistant_shadow_items
        SET owner_thread_id=${asker}, work_state='in_progress' WHERE item_id=${itemId}`;
        const run = RunId.make("run:direct");
        yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id,thread_id,ordinal,provider,status,requested_at,completed_at,payload_json)
        VALUES (${run},${asker},1,'codex','completed',${at},${at},'{}')`;

        yield* message("queued", "Job result");
        yield* sql`UPDATE orchestration_v2_projection_messages SET run_id='notice',
          payload_json=json_set(payload_json,'$.createdBy','agent','$.creationSource','server')
          WHERE message_id='queued'`;
        yield* sql`INSERT INTO orchestration_v2_projection_runs
          (run_id,thread_id,ordinal,provider,status,requested_at,completed_at,payload_json)
          VALUES ('notice',${asker},3,'codex','cancelled',${at},${at},'{"userMessageId":"queued"}')`;
        assert.isTrue(
          yield* Owner.reconcileDirectAssignment(sql, itemId, ThreadId.make(asker), run, at),
        );
        assert.isFalse(
          yield* Owner.reconcileDirectAssignment(sql, itemId, ThreadId.make(asker), run, at),
        );
        assert.lengthOf(yield* sql`SELECT * FROM owner_continuation_wakes`, 1);
        const ref = { requestId: itemId, revision: 1 };
        const input = { ownerThreadId: ThreadId.make(asker), terminalRunId: run, now: at };
        assert.isTrue(yield* Owner.isOwnerContinuationAdmissible(sql, ref, input));
        yield* checkDecisionScope(itemId, asker, () =>
          Owner.isOwnerContinuationAdmissible(sql, ref, input),
        );

        yield* message("ask-other", "Another request");
        yield* sql`UPDATE orchestration_v2_projection_messages
          SET payload_json=json_set(payload_json,'$.createdBy','user','$.creationSource','web')
          WHERE message_id='ask-other'`;
        yield* sql`UPDATE agenda_assistant_shadow_items SET source_message_id='ask-other' WHERE item_id=${itemId}`;
        assert.isFalse(
          yield* Owner.isOwnerContinuationAdmissible(sql, ref, input),
          "replaced source",
        );
        yield* sql`UPDATE agenda_assistant_shadow_items SET source_message_id='ask-1',reopened_count=1 WHERE item_id=${itemId}`;
        assert.isFalse(
          yield* Owner.isOwnerContinuationAdmissible(sql, ref, input),
          "reopened source",
        );
        yield* sql`UPDATE agenda_assistant_shadow_items SET reopened_count=0 WHERE item_id=${itemId}`;
        assert.isTrue(yield* Owner.isOwnerContinuationAdmissible(sql, ref, input));

        yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json=json_set(payload_json,'$.startedAt',${at}) WHERE run_id='notice'`;
        assert.isFalse(yield* Owner.isOwnerContinuationAdmissible(sql, ref, input));
        yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json=json_remove(payload_json,'$.startedAt') WHERE run_id='notice'`;
        yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json=json_set(payload_json,'$.createdBy','user','$.creationSource','mobile') WHERE message_id='queued'`;
        assert.isFalse(yield* Owner.isOwnerContinuationAdmissible(sql, ref, input));
        yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json=json_set(payload_json,'$.createdBy','agent','$.creationSource','mcp') WHERE message_id='queued'`;
        const later = "2026-12-17T11:00:00.000Z";
        yield* sql`DELETE FROM owner_continuation_wakes WHERE request_id=${itemId}`;
        yield* sql`UPDATE agenda_assistant_shadow_items SET wait_until=${later}`;
        yield* Owner.retryDirectAssignments(sql, at);
        assert.lengthOf(yield* sql`SELECT * FROM owner_continuation_wakes`, 0);
        yield* sql`UPDATE agenda_assistant_shadow_items SET wait_until=NULL`;
        yield* Owner.retryDirectAssignments(sql, at);
        assert.lengthOf(yield* sql`SELECT * FROM owner_continuation_wakes`, 1);
        assert.isTrue(yield* Owner.isOwnerContinuationAdmissible(sql, ref, input));
        yield* sql`UPDATE orchestration_v2_projection_threads
        SET payload_json=json_set(payload_json,'$.settledAt',${later}) WHERE thread_id=${asker}`;
        assert.isFalse(yield* Owner.isOwnerContinuationAdmissible(sql, ref, input));
        yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json='{}' WHERE thread_id=${asker}`;
        yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id,thread_id,ordinal,provider,status,requested_at,completed_at,payload_json)
        VALUES ('run:direct:new',${asker},2,'codex','completed',${later},${later},'{}')`;
        assert.isFalse(yield* Owner.isOwnerContinuationAdmissible(sql, ref, input));
        yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id='run:direct:new'`;
        yield* sql`UPDATE agenda_assistant_shadow_lines SET status='claimed' WHERE item_id=${itemId}`;
        assert.isFalse(yield* Owner.isOwnerContinuationAdmissible(sql, ref, input));
      }).pipe(Effect.provide(Requests.layer.pipe(Layer.provideMerge(layer))));
    }),
);

it.effect(
  "recovers a model-assigned cross-thread request and sweeps direct requests with no revision",
  () =>
    Effect.gen(function* () {
      const { layer } = yield* setup;
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* prepare;
        yield* Owner.installOwnerContinuations(sql);
        yield* sql`CREATE TABLE t3_jobs(job_id TEXT PRIMARY KEY,state TEXT)`;
        yield* sql`INSERT INTO orchestration_v2_projection_threads
          (thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
          VALUES ('thread-owner','project-1','Owner','codex','default','default',${at},${at},'{}')`;
        yield* message("ask-1", "Please finish the cross-thread task");
        yield* sql`UPDATE orchestration_v2_projection_messages
          SET payload_json=json_set(payload_json,'$.createdBy','user','$.creationSource','web')
          WHERE message_id='ask-1'`;
        const crossId = OpenItemId.make("shadow:cross:0");
        yield* request(crossId, "Please finish the cross-thread task", [["ask-1", 0, 35]]);
        yield* sql`UPDATE agenda_assistant_shadow_items
          SET owner_thread_id='thread-owner', work_state='in_progress' WHERE item_id=${crossId}`;
        const run = RunId.make("run:owner");
        yield* sql`INSERT INTO orchestration_v2_projection_runs
          (run_id,thread_id,ordinal,provider,status,requested_at,completed_at,payload_json)
          VALUES (${run},'thread-owner',1,'codex','completed',${at},${at},'{}')`;
        assert.isTrue(
          yield* Owner.reconcileDirectAssignment(
            sql,
            crossId,
            ThreadId.make("thread-owner"),
            run,
            at,
          ),
        );
        assert.isTrue(
          yield* Owner.isOwnerContinuationAdmissible(
            sql,
            { requestId: crossId, revision: 1 },
            { ownerThreadId: ThreadId.make("thread-owner"), terminalRunId: run, now: at },
          ),
        );

        // A direct request no pass flagged: the retry sweep reconciles it from the latest run.
        const directId = OpenItemId.make("shadow:swept:0");
        yield* message("ask-2", "Please sweep this direct task");
        yield* sql`UPDATE orchestration_v2_projection_messages
          SET payload_json=json_set(payload_json,'$.createdBy','user','$.creationSource','mobile')
          WHERE message_id='ask-2'`;
        yield* sql`INSERT INTO agenda_assistant_shadow_items (item_id,origin,state,thread_id,source_message_id,asks,
            last_ask_at,created_at,owner_thread_id,work_state)
          VALUES (${directId},'assistant','open',${asker},'ask-2',1,${at},${at},${asker},'in_progress')`;
        yield* sql`INSERT INTO agenda_assistant_shadow_lines (item_id,line_id,quote,source_thread_id,source_message_id,
            start_offset,end_offset,status,status_at,status_by)
          VALUES (${directId},1,'Please sweep this direct task',${asker},'ask-2',0,30,'open',${at},'test')`;
        yield* sql`INSERT INTO orchestration_v2_projection_runs
          (run_id,thread_id,ordinal,provider,status,requested_at,completed_at,payload_json)
          VALUES ('run:swept',${asker},1,'codex','completed',${at},${at},'{}')`;
        yield* Owner.retryDirectAssignments(sql, at);
        assert.lengthOf(
          yield* sql`SELECT * FROM owner_continuation_revisions WHERE request_id=${directId}`,
          1,
        );
        assert.lengthOf(
          yield* sql`SELECT * FROM owner_continuation_wakes WHERE request_id=${directId}`,
          1,
        );
      }).pipe(Effect.provide(Requests.layer.pipe(Layer.provideMerge(layer))));
    }),
);

it.effect("starts only the remaining local instruction on a mixed card", () =>
  Effect.gen(function* () {
    const { layer, launches } = yield* setup;
    yield* Effect.gen(function* () {
      yield* prepare;
      const sql = yield* SqlClient.SqlClient;
      yield* message("ask-1", "Publish it");
      yield* message("ask-2", "Keep a draft");
      yield* message("ask-3", "Install it");
      yield* message("ask-4", "Keep the comments");
      yield* sql`INSERT INTO orchestration_v2_projection_threads
        (thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
        VALUES ('other','project-1','Other','codex','default','default',${at},${at},'{}')`;
      yield* sql`UPDATE orchestration_v2_projection_messages SET thread_id='other' WHERE message_id='ask-3'`;
      const itemId = "shadow:ask-1:0";
      yield* request(itemId, "Publish it", [
        ["ask-1", 0, 10],
        ["ask-2", 0, 12],
        ["ask-3", 0, 10],
      ]);
      yield* sql`INSERT INTO agenda_assistant_shadow_lines
        (item_id,line_id,quote,source_thread_id,source_message_id,start_offset,end_offset,status,status_at,status_by)
        VALUES (${itemId},5,'Keep the comments',${asker},'ask-4',0,17,'open',${at},'test')`;
      yield* sql`UPDATE agenda_assistant_shadow_lines SET status='waived' WHERE source_message_id='ask-1'`;
      yield* sql`UPDATE agenda_assistant_shadow_lines SET quote='Keep a draft' WHERE source_message_id='ask-2'`;
      yield* sql`UPDATE agenda_assistant_shadow_lines SET source_thread_id='other' WHERE source_message_id='ask-3'`;
      yield* sql`UPDATE agenda_assistant_shadow_asks SET thread_id='other' WHERE message_id='ask-3'`;
      yield* startRequestThread({ itemId, provider, model: "gpt-test" });
      const launch = yield* firstLaunch(launches);
      assert.deepStrictEqual(
        (launch.initialMessage as { text: string }).text.split("\n\n").slice(1),
        ["> Keep the comments", "> Keep a draft"],
      );
      assert.strictEqual(launch.title, "Keep a draft");
    }).pipe(Effect.provide(layer));
  }),
);
