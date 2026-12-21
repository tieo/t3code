import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  type AgendaAssistantPack,
  ProviderInstanceId,
  TextGenerationError,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { installOwnerContinuations } from "./OwnerContinuations.ts";
import * as Requests from "./Requests.ts";
import * as ErrorReporting from "../observability/ErrorReporting.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as AgendaAssistant from "./Assistant.ts";
import * as DecisionMocks from "./DecisionMocks.ts";
import { captureAgendaSource, queueAssistantPass } from "./Intake.ts";
import { installAgendaSchema } from "./Schema.ts";

const thread = ThreadId.make("thread-a");
const pack: AgendaAssistantPack = {
  version: "test-1",
  instructions: "Find the user's requests.",
  examples: [],
  outputFormat: "The result JSON.",
};

type Model = (prompt: string) => Effect.Effect<string, TextGenerationError, SqlClient.SqlClient>;

const setup = (
  model: Model | ReadonlyArray<string>,
  settings: Parameters<typeof ServerSettings.layerTest>[0] = {},
  ingest: DecisionMocks.DecisionMocks["Service"]["ingest"] | null = null,
) =>
  Effect.gen(function* () {
    const prompts = yield* Ref.make<ReadonlyArray<string>>([]);
    const reports: Array<{
      readonly kind: string;
      readonly tags?: Readonly<Record<string, string>>;
    }> = [];
    const remaining = yield* Ref.make(Array.isArray(model) ? model : []);
    const answer: Model =
      typeof model === "function"
        ? model
        : () =>
            Effect.gen(function* () {
              const [next, ...rest] = yield* Ref.get(remaining);
              yield* Ref.set(remaining, rest);
              return next ?? (yield* Effect.die("no answer left"));
            });
    // No request or card service: the assistant reads only messages, jobs and its own store.
    const layer = AgendaAssistant.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          // The model is the one outside dependency.
          Layer.effect(
            TextGeneration.TextGeneration,
            Effect.map(SqlClient.SqlClient, (sql) => ({
              generateCommitMessage: () => Effect.die("unused"),
              generatePrContent: () => Effect.die("unused"),
              generateBranchName: () => Effect.die("unused"),
              generateThreadTitle: () => Effect.die("unused"),
              generateReviewGuide: () => Effect.die("unused"),
              generateTranscriptionPostProcessing: () => Effect.die("unused"),
              generateAgendaText: (input) =>
                Ref.update(prompts, (all) => [...all, input.prompt]).pipe(
                  Effect.andThen(answer(input.prompt)),
                  Effect.map((text) => ({ answer: text, ranOn: input.modelSelection })),
                  Effect.provideService(SqlClient.SqlClient, sql),
                ),
            })),
          ),
          ServerSettings.layerTest(settings),
          NodeServices.layer,
          OrchestrationEventStore.layer,
          ingest === null
            ? Layer.empty
            : Layer.succeed(
                DecisionMocks.DecisionMocks,
                DecisionMocks.DecisionMocks.of({ ingest, retry: () => Effect.die("unused") }),
              ),
          Layer.succeed(
            ErrorReporting.ErrorReporting,
            ErrorReporting.ErrorReporting.of({
              enabled: true,
              report: (report) => reports.push(report),
              flush: () => Promise.resolve(),
            }),
          ),
        ),
      ),
      Layer.provideMerge(Layer.mergeAll(SqlitePersistence.layerMemory, NodeCrypto.layer)),
    );
    return { layer, prompts, reports };
  });

const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* installAgendaSchema(sql);
  yield* sql`CREATE TABLE IF NOT EXISTS t3_jobs (job_id TEXT PRIMARY KEY, thread_id TEXT, label TEXT,
    command TEXT, state TEXT, ended_at TEXT, exit_code INTEGER)`;
  yield* sql`INSERT INTO orchestration_v2_projection_threads (thread_id,project_id,title,default_provider,
    runtime_mode,interaction_mode,created_at,updated_at,payload_json)
    VALUES (${thread},'project-a','Sidebar','codex','full-access','default','2026-12-16T00:00:00.000Z','2026-12-16T00:00:00.000Z','{}')`;
  // Written before positions were recorded: read as context, and from sequence 0.
  yield* sql`INSERT INTO orchestration_v2_projection_messages (message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json)
    VALUES ('m0',${thread},NULL,'user',0,'2026-12-16T00:00:30.000Z','2026-12-16T00:00:30.000Z',
      ${JSON.stringify({ text: "also deploy staging", createdBy: "user", creationSource: "mobile" })})`;
  const messages = [
    ["m1", "user", null, 10, "2026-12-16T00:01:00.000Z", "please fix the sidebar"],
    ["m2", "assistant", "run-1", 11, "2026-12-16T00:02:00.000Z", "Fixed and pushed."],
  ] as const;
  for (const [id, role, runId, sequence, at, text] of messages) {
    yield* sql`INSERT INTO orchestration_v2_projection_messages (message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json)
      VALUES (${id},${thread},${runId},${role},0,${at},${at},${JSON.stringify(
        role === "user"
          ? { text, createdBy: "user", creationSource: "web" }
          : { text, createdBy: "agent" },
      )})`;
    yield* sql`INSERT INTO agenda_intake (thread_id,message_id,sequence,role,revision,created_at,run_id,extractor_version,extraction_json)
      VALUES (${thread},${id},${sequence},${role},${at},${at},${runId},2,'{"spans":[],"truncated":false}')`;
  }
  // In the store: open while the messages were written, made later, and closed before them.
  for (const [id, text, created, closed] of [
    ["shadow:open", "rename the card", "2026-12-15T00:00:00.000Z", null],
    ["shadow:later", "made after the run", "2026-12-17T00:00:00.000Z", null],
    [
      "shadow:closed",
      "fix the sidebar on mobile",
      "2026-12-10T00:00:00.000Z",
      "2026-12-12T00:00:00.000Z",
    ],
  ] as const) {
    yield* sql`INSERT INTO agenda_assistant_shadow_items (item_id,origin,state,thread_id,created_at,closed_at,resolution)
      VALUES (${id},'assistant',${closed === null ? "open" : "closed"},${thread},${created},${closed},${closed === null ? null : "done"})`;
    yield* sql`INSERT INTO agenda_assistant_shadow_lines (item_id,line_id,quote,status,status_at,status_by)
      VALUES (${id},1,${text},'open',${created},'test')`;
  }
});

it.effect("replays a pack over stored messages and applies nothing", () =>
  Effect.gen(function* () {
    // Labels are per call: in the ask pass m1 is the earlier message, m2 the new one.
    const valid = JSON.stringify({
      requests: [{ message: "m2", kind: "work", lines: ["fix the sidebar"], match: null }],
    });
    const quoteNotThere = JSON.stringify({
      outcome: {
        kind: "answer",
        message: "m2",
        quote: "Deployed",
        question: { message: "m1", quote: "fix" },
      },
    });
    const { layer, prompts } = yield* setup([valid, quoteNotThere]);
    yield* Effect.gen(function* () {
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO orchestration_v2_projection_threads
        (thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,deleted_at,payload_json)
        SELECT 'deleted',project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,updated_at,payload_json
        FROM orchestration_v2_projection_threads WHERE thread_id=${thread}`;
      yield* sql`INSERT INTO agenda_assistant_shadow_items(item_id,origin,state,thread_id,created_at)
        VALUES ('old-probe','assistant','open','deleted','2026-12-15T00:00:00.000Z')`;
      yield* sql`INSERT INTO agenda_assistant_shadow_lines(item_id,line_id,quote,status,status_at,status_by)
        VALUES ('old-probe',1,'fix the sidebar','open','2026-12-15T00:00:00.000Z','test')`;
      const before = yield* sql`SELECT * FROM agenda_assistant_shadow_items ORDER BY item_id`;
      const replayed = yield* (yield* AgendaAssistant.AgendaAssistant).replay({
        fromSequence: 10,
        pack,
      });
      assert.deepStrictEqual(
        replayed.passes.map((pass) => [pass.pass, pass.fromSequence, pass.uptoSequence]),
        [
          ["ask", 10, 10],
          ["turn", 10, 11],
        ],
      );
      assert.strictEqual(replayed.truncated, false);
      const [ask, turn] = replayed.passes;
      // The ask pass's answer resolves to ids and offsets; the turn pass quotes text its message
      // does not hold, so none of it stands.
      assert.deepStrictEqual(ask!.result?.requests, [
        { match: null, kind: "work", messageId: "m1", lines: [{ start: 7, end: 22 }] },
      ]);
      assert.deepStrictEqual(ask!.errors, []);
      assert.strictEqual(turn!.result, null);
      assert.match(turn!.errors[0] ?? "", /quote not in m2/);
      assert.deepStrictEqual(
        ask!.input.messages.map((message) => [
          message.id,
          ask!.input.labels[message.id],
          message.context,
        ]),
        [
          ["m1", "m0", true],
          ["m2", "m1", false],
        ],
      );
      // The prompt returned is the one the model got, and items are as they stood at the pass.
      assert.deepStrictEqual(yield* Ref.get(prompts), [ask!.prompt, turn!.prompt]);
      assert.deepStrictEqual(
        ask!.input.items.map((item) => ask!.input.labels[item.id]),
        ["shadow:open"],
      );
      assert.deepStrictEqual(
        ask!.input.closed.map((item) => ask!.input.labels[item.id]),
        ["shadow:closed"],
      );
      assert.deepStrictEqual(
        yield* sql`SELECT * FROM agenda_assistant_shadow_items ORDER BY item_id`,
        before,
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("uses only the unique answered question at the time of a cached history match", () =>
  Effect.gen(function* () {
    const maybe = JSON.stringify({ item: null, maybe: { item: "i1", confidence: 0.6 } });
    const { layer, prompts } = yield* setup(["{}", maybe, "{}", maybe, "{}", maybe]);
    yield* Effect.gen(function* () {
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      const question = "Should we deploy staging or wait?";
      const text = "please fix the sidebar layout spacing and typography";
      yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json=json_set(payload_json,'$.text',${text}) WHERE message_id='m1'`;
      yield* sql`UPDATE agenda_assistant_shadow_items SET source_message_id='m0' WHERE item_id='shadow:open'`;
      yield* sql`INSERT INTO agenda_assistant_shadow_lines(item_id,line_id,quote,status,status_at,status_by)
        VALUES ('shadow:open',2,'sidebar layout spacing typography','open','2026-12-15T00:00:00.000Z','test')`;
      yield* sql`CREATE TABLE info_items (thread_id TEXT,kind TEXT,source TEXT,text TEXT,created_at TEXT,done_at TEXT,answer TEXT,withdrawn_at TEXT)`;
      const add = (
        quote: string,
      ) => sql`INSERT INTO info_items VALUES (${thread},'decide','agent',${quote},
        '2026-12-16T00:00:40.000Z','2026-12-16T00:00:50.000Z','yes','2026-12-18T00:00:00.000Z')`;
      yield* add(question);
      const contexts: Array<ReadonlyArray<string>> = [];
      const replay = yield* AgendaAssistant.makeHistoryReplay((history) => {
        contexts.push(history.earlierQuestionsForContextOnly ?? []);
        assert.equal(history.original, "also deploy staging");
        return {
          item: history.id,
          relation: "refines",
          prior: contexts.length === 1 ? "sidebar layout spacing" : question,
          current: text,
        };
      });
      const run = () => replay({ fromSequence: 10, maxPasses: 1, pack, matchPack: pack });
      const [first] = (yield* run()).passes;
      assert.equal(first?.result?.requests[0]?.match?.itemId, "shadow:open");
      yield* add("When should we deploy staging?");
      assert.equal((yield* run()).passes[0]?.result?.requests.length, 0);
      yield* sql`UPDATE info_items SET withdrawn_at='2026-12-16T00:00:59.000Z'`;
      assert.equal((yield* run()).passes[0]?.result?.requests.length, 0);
      assert.deepStrictEqual(contexts, [[question], [], []]);
      const calls = yield* Ref.get(prompts);
      assert.equal(calls.length, 6);
      assert.isFalse(calls.some((prompt) => prompt.includes(question)));
      assert.deepStrictEqual(yield* sql`SELECT * FROM agenda_assistant_shadow_asks`, []);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("builds the prompts without a model call when asked to", () =>
  Effect.gen(function* () {
    const { layer, prompts } = yield* setup([]);
    yield* Effect.gen(function* () {
      yield* seed;
      const replayed = yield* (yield* AgendaAssistant.AgendaAssistant).replay({
        fromSequence: 0,
        pack,
        threadId: thread,
        maxPasses: 1,
        buildOnly: true,
      });
      assert.strictEqual(replayed.passes.length, 1);
      assert.strictEqual(replayed.truncated, true);
      assert.strictEqual(replayed.passes[0]!.answer, null);
      assert.deepStrictEqual(replayed.passes[0]!.input.labels, { m1: "m0", i1: "shadow:open" });
      assert.strictEqual(replayed.passes[0]!.uptoSequence, 0);
      assert.deepStrictEqual(yield* Ref.get(prompts), []);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("uses separate ask and turn instructions and limits the ask to visible labels", () =>
  Effect.gen(function* () {
    const { layer, prompts } = yield* setup([]);
    yield* Effect.gen(function* () {
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json=json_set(payload_json,'$.attachments',json('[{"type":"image"}]')) WHERE message_id='m1'`;
      for (let i = 0; i < 7; i++) {
        const id = "extra" + i;
        yield* sql`INSERT INTO agenda_assistant_shadow_items(item_id,origin,state,thread_id,created_at)
          VALUES (${id},'assistant','open',${thread},'2026-12-15T00:00:00.000Z')`;
        yield* sql`INSERT INTO agenda_assistant_shadow_lines(item_id,line_id,quote,status,status_at,status_by)
          VALUES (${id},1,'unrelated','open','2026-12-15T00:00:00.000Z','test')`;
      }
      yield* sql`UPDATE agenda_assistant_shadow_items SET origin='legacy' WHERE item_id='extra6'`;
      yield* sql`UPDATE agenda_assistant_shadow_lines SET quote='fix the printer' WHERE item_id='shadow:closed'`;
      const replay = yield* AgendaAssistant.makeHistoryReplay(() => null, {
        ...pack,
        version: "turn",
        instructions: "Review progress.",
      });
      const [ask, turn] = (yield* replay({
        fromSequence: 10,
        pack,
        threadId: thread,
        buildOnly: true,
      })).passes;
      assert.isDefined(ask);
      assert.isDefined(turn);
      const bounded = yield* replay({
        fromSequence: 10,
        uptoSequence: 10,
        pack,
        threadId: thread,
        buildOnly: true,
      });
      assert.deepStrictEqual(bounded.passes, [ask]);
      assert.deepStrictEqual(bounded.planned, { ask: 1, turn: 0 });
      assert.match(ask.system, /Find the user's requests/);
      assert.match(ask.prompt, /user \(image attached\)/);
      assert.isFalse(Object.values(ask.input.labels).includes("extra0"));
      assert.match(turn.system, /Review progress/);
      assert.equal(turn.input.labels.i1, "extra6");
      assert.deepStrictEqual(turn.input.closed, []);
      assert.isTrue(Object.values(turn.input.labels).includes("extra0"));
      assert.deepStrictEqual(yield* Ref.get(prompts), []);
    }).pipe(Effect.provide(layer));
  }),
);

// The queue (proposal sections 3.1 and 9): each failure case has its test.
const packOn = (extra: { readonly backfillSince?: string } = {}) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "agenda-pack-" });
    const packPath = `${dir}/pack.json`;
    yield* fileSystem.writeFileString(packPath, JSON.stringify(pack));
    return { agendaAssistant: { packPath, ...extra } };
  }).pipe(Effect.provide(NodeServices.layer), Effect.orDie);

const queueTurn = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO agenda_assistant_queue(thread_id,pass,key,upto_sequence,upto_at,state,created_at,updated_at)
    VALUES (${thread},'turn','run-1',11,'2026-12-16T00:02:00.000Z','waiting','2026-12-16T00:02:00.000Z','2026-12-16T00:02:00.000Z')`;
});
const rowOf = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{
    readonly state: string;
    readonly attempts: number;
    readonly nextAt: string | null;
  }>`
    SELECT state, attempts, next_at AS "nextAt" FROM agenda_assistant_queue`;
  return row;
});
const callsOf = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{
    readonly state: string;
    readonly model: string | null;
    readonly costUsd: number | null;
  }>`
    SELECT state, model, cost_usd AS "costUsd" FROM agenda_assistant_calls ORDER BY call_id`;
});
const offsetOf = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ readonly sequence: number | null; readonly at: string | null }>`
    SELECT assistant_sequence AS sequence, assistant_at AS at FROM agenda_extraction_progress WHERE thread_id=${thread}`;
  return row;
});
const drain = Effect.flatMap(AgendaAssistant.AgendaAssistant, (assistant) => assistant.drain());

it.effect("an ask whose projection timestamp is after the row cutoff is still read", () =>
  Effect.gen(function* () {
    const { layer, prompts } = yield* setup(["{}"], yield* packOn());
    yield* Effect.gen(function* () {
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      // upto_at is the intake timestamp, 12 s before the projection message's
      // created_at for m1 (00:01:00): the ask must still find its own message.
      yield* sql`INSERT INTO agenda_assistant_queue(thread_id,pass,key,upto_sequence,upto_at,state,created_at,updated_at)
        VALUES (${thread},'ask','m1',10,'2026-12-16T00:00:48.000Z','waiting','2026-12-16T00:00:48.000Z','2026-12-16T00:00:48.000Z')`;
      yield* drain;
      assert.strictEqual((yield* rowOf)?.state, "done");
      const [row] = yield* sql<{ error: string | null }>`
        SELECT error FROM agenda_assistant_queue WHERE thread_id=${thread} AND pass='ask' AND key='m1'`;
      assert.ok(row);
      assert.isNull(row.error);
      const all = yield* Ref.get(prompts);
      assert.isTrue(all.some((prompt) => prompt.includes("please fix the sidebar")));
    }).pipe(Effect.provide(layer));
  }),
);
const unavailable = new TextGenerationError({
  operation: "generateAgendaText",
  detail: "The selected model is not available. Choose another model.",
});

for (const input of ["current", "older", "automated", "superseded"] as const) {
  it.effect(`checks a ${input} direct repeat when the turn omits unchanged state`, () =>
    Effect.gen(function* () {
      const { layer } = yield* setup(["{}"], yield* packOn());
      yield* Effect.gen(function* () {
        yield* seed;
        const sql = yield* SqlClient.SqlClient;
        yield* installOwnerContinuations(sql);
        yield* sql`UPDATE agenda_assistant_shadow_items SET owner_thread_id=${thread}, work_state='in_progress', source_message_id='m0' WHERE item_id='shadow:open'`;
        yield* sql`UPDATE agenda_assistant_shadow_lines SET source_thread_id=${thread}, source_message_id='m0', quote='also deploy staging', start_offset=0, end_offset=19 WHERE item_id='shadow:open'`;
        yield* sql`UPDATE orchestration_v2_projection_messages SET run_id='run-1',payload_json=json_set(payload_json,'$.text','please keep deploying staging') WHERE message_id='m1'`;
        yield* sql`INSERT INTO agenda_assistant_shadow_asks (item_id,thread_id,message_id,start_offset,at,relation,matched_by)
        VALUES ('shadow:open',${thread},'m1',0,'2026-12-16T00:01:00.000Z','repeat','test')`;
        yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id,thread_id,ordinal,provider,status,requested_at,completed_at,payload_json)
        VALUES ('run-1',${thread},1,'codex','completed','2026-12-16T00:01:00.000Z','2026-12-16T00:02:00.000Z','{"userMessageId":"m1"}')`;
        if (input === "older")
          yield* sql`UPDATE orchestration_v2_projection_messages SET run_id='previous' WHERE message_id='m1'`;
        if (input === "automated")
          yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json=json_set(payload_json,'$.createdBy','agent','$.creationSource','server') WHERE message_id='m1'`;
        if (input === "superseded")
          yield* sql`INSERT INTO orchestration_v2_projection_messages (message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json)
        VALUES ('stop',${thread},'run-1','user',0,'2026-12-16T00:01:10.000Z','2026-12-16T00:01:10.000Z','{"text":"Stop now","createdBy":"user","creationSource":"web"}')`;
        yield* queueTurn;
        yield* drain;
        assert.strictEqual((yield* rowOf)?.state, "done");
        assert.deepStrictEqual(
          yield* sql`SELECT request_id,terminal_run_id FROM owner_continuation_wakes`,
          input === "current" ? [{ request_id: "shadow:open", terminal_run_id: "run-1" }] : [],
        );
      }).pipe(Effect.provide(Requests.layer.pipe(Layer.provideMerge(layer))));
    }),
  );
}

it.effect("applies a turn pass and moves the thread's offset with it", () =>
  Effect.gen(function* () {
    const { layer, prompts } = yield* setup(["{}"], yield* packOn());
    yield* Effect.gen(function* () {
      yield* seed;
      yield* queueTurn;
      yield* drain;
      assert.strictEqual((yield* rowOf)?.state, "done");
      const calls = yield* callsOf;
      assert.deepStrictEqual(
        calls.map((call) => call.state),
        ["applied"],
      );
      assert.isAbove(calls[0]!.costUsd ?? 0, 0);
      assert.deepStrictEqual(yield* offsetOf, { sequence: 11, at: "2026-12-16T00:02:00.000Z" });
      // A thread read for the first time starts at its run.
      assert.include((yield* Ref.get(prompts))[0], "Fixed and pushed.");
      assert.notInclude((yield* Ref.get(prompts))[0], "also deploy staging");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect(
  "holds an ambiguous cross-thread link without crediting progress before a correction",
  () =>
    Effect.gen(function* () {
      const settings = (yield* packOn()).agendaAssistant;
      const ask = {
        requests: [
          {
            message: "m2",
            kind: "work",
            lines: ["fix the sidebar"],
            match: { item: "i1", relation: "refines" },
          },
        ],
      };
      const { layer, prompts } = yield* setup(
        [
          JSON.stringify({
            ...ask,
            evidence: [{ item: "i1", line: 1, message: "m2", quote: "fix the sidebar" }],
          }),
          JSON.stringify({ item: null, maybe: { item: "i2", confidence: 0.72 } }),
          JSON.stringify(ask),
          JSON.stringify({ item: "i2", relation: "refines" }),
        ],
        { agendaAssistant: { ...settings, matchPackPath: settings.packPath } },
      );
      yield* Effect.gen(function* () {
        yield* seed;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json=${JSON.stringify({ text: "please fix the sidebar layout spacing", createdBy: "user", creationSource: "web" })} WHERE message_id='m1'`;
        yield* sql`UPDATE agenda_assistant_shadow_items SET thread_id='other' WHERE item_id='shadow:open'`;
        yield* sql`INSERT INTO agenda_assistant_shadow_items(item_id,origin,state,thread_id,created_at)
        VALUES ('sidebar','assistant','open','sidebar-thread','2026-12-15T12:00:00.000Z')`;
        yield* sql`INSERT INTO agenda_assistant_shadow_lines(item_id,line_id,quote,status,status_at,status_by)
        VALUES ('sidebar',1,'please fix the sidebar layout spacing','open','2026-12-15T12:00:00.000Z','test')`;
        yield* sql`INSERT INTO agenda_assistant_queue(thread_id,pass,key,upto_sequence,upto_at,state,created_at,updated_at)
        VALUES (${thread},'ask','m1',10,'2026-12-16T00:01:00.000Z','waiting','2026-12-16T00:01:00.000Z','2026-12-16T00:01:00.000Z')`;
        yield* drain;
        assert.include((yield* Ref.get(prompts))[1], "COMPETING ITEMS");
        assert.deepInclude(yield* rowOf, { state: "waiting", attempts: 1 });
        assert.deepStrictEqual(yield* sql`SELECT * FROM agenda_assistant_shadow_evidence`, []);
        assert.deepStrictEqual(yield* sql`SELECT * FROM agenda_assistant_shadow_asks`, []);
        assert.deepStrictEqual(
          yield* sql`SELECT * FROM agenda_assistant_shadow_lines WHERE source_message_id='m1'`,
          [],
        );
        assert.deepStrictEqual(yield* sql`SELECT * FROM agenda_turn_completion_evidence`, []);
        assert.isNull((yield* offsetOf)?.sequence ?? null);
        yield* TestClock.adjust("1 minute");
        yield* drain;
        assert.deepStrictEqual(
          (yield* callsOf).map((call) => call.state),
          ["invalid", "applied"],
        );
        assert.deepStrictEqual(yield* sql`SELECT item_id FROM agenda_assistant_shadow_asks`, [
          { item_id: "sidebar" },
        ]);
        assert.deepStrictEqual(
          yield* sql`SELECT item_id FROM agenda_assistant_shadow_lines WHERE source_message_id='m1'`,
          [{ item_id: "sidebar" }],
        );
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("applies an exact repeat mislabeled as a refinement without another reader call", () =>
  Effect.gen(function* () {
    const answer = (line: string) =>
      JSON.stringify({
        evidence: [
          { item: "i1", line: 8, message: "m2", quote: "Fixed and pushed.", verdict: "done" },
        ],
        requests: [
          {
            message: "m1",
            kind: "work",
            lines: [line],
            match: { item: "i1", relation: "refines" },
          },
        ],
      });
    const { layer } = yield* setup([answer("fix the sidebar")], yield* packOn());
    yield* Effect.gen(function* () {
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE agenda_assistant_shadow_lines SET quote='fix the sidebar', line_id=8 WHERE item_id='shadow:open'`;
      yield* sql`UPDATE agenda_intake SET run_id='run-1' WHERE message_id='m1'`;
      yield* sql`UPDATE orchestration_v2_projection_messages SET run_id='run-1', payload_json=${JSON.stringify({ text: "fix the sidebar", createdBy: "user", creationSource: "web" })} WHERE message_id='m1'`;
      for (let n = 1; n < 8; n++) {
        yield* sql`INSERT INTO agenda_assistant_shadow_lines(item_id,line_id,quote,status,status_at,status_by)
          VALUES ('shadow:open',${n},${"other work " + n},'open','2026-12-15T00:00:00.000Z','test')`;
      }
      yield* queueTurn;
      yield* drain;
      assert.deepStrictEqual(
        (yield* callsOf).map((call) => call.state),
        ["applied"],
      );
      assert.lengthOf(yield* sql`SELECT * FROM agenda_assistant_shadow_asks`, 1);
      assert.lengthOf(yield* sql`SELECT * FROM agenda_turn_completion_evidence`, 1);
      assert.deepStrictEqual(yield* sql`SELECT line_id FROM agenda_assistant_shadow_evidence`, [
        { line_id: 8 },
      ]);
      assert.lengthOf(
        yield* sql`SELECT * FROM agenda_assistant_shadow_lines WHERE item_id='shadow:open'`,
        8,
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("preserves the original request when the turn repeats a stored refinement", () =>
  Effect.gen(function* () {
    const quote = "and also it needs to be rotateable";
    const answer = JSON.stringify({
      requests: [
        { message: "m1", kind: "work", lines: [quote], match: { item: "i1", relation: "refines" } },
      ],
    });
    const { layer, prompts } = yield* setup([answer], yield* packOn());
    yield* Effect.gen(function* () {
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE agenda_assistant_shadow_lines SET quote=${quote}, source_message_id='m1',source_thread_id=${thread},start_offset=0,end_offset=${quote.length} WHERE item_id='shadow:open'`;
      yield* sql`UPDATE agenda_intake SET run_id='run-1' WHERE message_id='m1'`;
      yield* sql`UPDATE orchestration_v2_projection_messages SET run_id='run-1', payload_json=${JSON.stringify({ text: quote, createdBy: "user", creationSource: "web" })} WHERE message_id='m1'`;
      yield* queueTurn;
      yield* drain;
      assert.strictEqual((yield* rowOf)?.state, "done");
      assert.lengthOf(yield* Ref.get(prompts), 1);
      assert.deepStrictEqual(yield* sql`SELECT * FROM agenda_assistant_shadow_asks`, []);
      assert.deepStrictEqual(
        yield* sql`SELECT quote,source_message_id FROM agenda_assistant_shadow_lines WHERE item_id='shadow:open'`,
        [{ quote, source_message_id: "m1" }],
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("rejects a refinement quoting only existing lines before applying the turn", () =>
  Effect.gen(function* () {
    const answer = (line: string) =>
      JSON.stringify({
        requests: [
          {
            message: "m1",
            kind: "work",
            lines: [line],
            match: { item: "i1", relation: "refines" },
          },
        ],
      });
    const { layer, prompts } = yield* setup(
      [answer("fix the sidebar"), answer("by tomorrow")],
      yield* packOn(),
    );
    yield* Effect.gen(function* () {
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE agenda_assistant_shadow_lines SET quote='fix the sidebar' WHERE item_id='shadow:open'`;
      yield* sql`UPDATE agenda_intake SET run_id='run-1' WHERE message_id='m1'`;
      yield* sql`UPDATE orchestration_v2_projection_messages SET run_id='run-1', payload_json=${JSON.stringify({ text: "fix the sidebar by tomorrow", createdBy: "user", creationSource: "web" })} WHERE message_id='m1'`;
      yield* queueTurn;
      yield* drain;
      assert.include((yield* Ref.get(prompts))[0], "fix the sidebar by tomorrow");
      assert.deepStrictEqual(yield* sql`SELECT state,error FROM agenda_assistant_calls`, [
        { state: "invalid", error: "refinement only quotes existing lines" },
      ]);
      assert.deepStrictEqual(yield* sql`SELECT * FROM agenda_assistant_shadow_asks`, []);
      assert.deepStrictEqual(yield* sql`SELECT * FROM agenda_turn_completion_evidence`, []);
      assert.isNull((yield* offsetOf)?.sequence ?? null);
      yield* TestClock.adjust("1 minute");
      yield* drain;
      const [first, retry] = yield* Ref.get(prompts);
      assert.isTrue(
        retry?.startsWith(first + "\n\nRetry: A refinement repeated existing lines.") === true,
      );
      assert.deepStrictEqual(
        (yield* callsOf).map((call) => call.state),
        ["invalid", "applied"],
      );
      assert.deepStrictEqual(
        yield* sql`SELECT quote FROM agenda_assistant_shadow_lines WHERE item_id='shadow:open' ORDER BY line_id`,
        [{ quote: "fix the sidebar" }, { quote: "by tomorrow" }],
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("includes a delayed ask in the turn that answered it", () =>
  Effect.gen(function* () {
    const ask = JSON.stringify({
      requests: [{ message: "m2", kind: "work", lines: ["fix the sidebar"], match: null }],
    });
    const { layer, prompts } = yield* setup([ask, "{}"], yield* packOn());
    yield* Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-17T00:00:00Z"));
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO agenda_assistant_queue(thread_id,pass,key,upto_sequence,upto_at,state,created_at,updated_at)
        VALUES (${thread},'ask','m1',10,'2026-12-16T00:01:00.000Z','waiting','2026-12-16T00:01:00.000Z','2026-12-16T00:01:00.000Z')`;
      yield* queueTurn;
      yield* drain;
      yield* drain;
      const turn = (yield* Ref.get(prompts))[1]!;
      assert.include(turn.split("CODE FACTS")[0], "fix the sidebar");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect(
  "recovers an ask when projection repair moves its timestamp past the queue snapshot",
  () =>
    Effect.gen(function* () {
      const { layer, prompts } = yield* setup(["{}"], yield* packOn());
      yield* Effect.gen(function* () {
        yield* seed;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO agenda_assistant_queue(thread_id,pass,key,upto_sequence,upto_at,state,created_at,updated_at)
        VALUES (${thread},'ask','m1',10,'2026-12-16T00:01:00.000Z','waiting','2026-12-16T00:01:00.000Z','2026-12-16T00:01:00.000Z')`;
        const repaired = "2026-12-16T00:10:00.000Z";
        yield* sql`UPDATE orchestration_v2_projection_messages
        SET created_at=${repaired},updated_at=${repaired} WHERE message_id='m1'`;
        yield* sql`UPDATE agenda_intake SET created_at=${repaired},revision=${repaired} WHERE message_id='m1'`;
        yield* drain;
        assert.strictEqual((yield* rowOf)?.state, "done");
        assert.include((yield* Ref.get(prompts))[0] ?? "", "please fix the sidebar");
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "retries quote errors independently of the source id and never repeats rejected text",
  () =>
    Effect.gen(function* () {
      const invalid = JSON.stringify({
        requests: [
          { message: "m1", kind: "work", match: null, lines: ["invented request for retry"] },
        ],
      });
      const { layer, prompts } = yield* setup([invalid, "{}"], yield* packOn());
      yield* Effect.gen(function* () {
        yield* seed;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE orchestration_v2_projection_messages SET run_id='run-1' WHERE message_id='m1'`;
        yield* queueTurn;
        yield* drain;
        yield* TestClock.adjust("1 minute");
        yield* drain;
        const attempts = yield* Ref.get(prompts);
        assert.include(attempts[1]!, "A quote did not occur in its cited message.");
        assert.notInclude(attempts[1]!, "invented request for retry");
        assert.strictEqual((yield* rowOf)?.state, "done");
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("a failed ask cannot complete a user action through the turn before its retry", () =>
  Effect.gen(function* () {
    const turn = JSON.stringify({ done: [{ decision: "d1", message: "m1" }] });
    const retry = JSON.stringify({
      requests: [{ message: "m2", kind: "work", lines: ["fix the sidebar"], match: null }],
      answers: [{ message: "m2", decision: "d1", quote: "please", verdict: "go" }],
    });
    const unknown = JSON.stringify({
      answers: [{ message: "m2", decision: "a3", quote: "please", verdict: "go" }],
    });
    const { layer, prompts } = yield* setup([unknown, "invalid", turn, retry], yield* packOn());
    yield* Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-17T00:00:00Z"));
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE orchestration_v2_projection_messages SET run_id='run-1' WHERE message_id='m1'`;
      yield* sql`INSERT INTO agenda_assistant_shadow_entries(entry_id,thread_id,kind,quote,decision_state,message_id,created_at)
        VALUES ('sign-in',${thread},'act','Approve the sign-in','open','prompt','2026-12-16T00:00:00.000Z')`;
      yield* sql`INSERT INTO agenda_assistant_queue(thread_id,pass,key,upto_sequence,upto_at,state,created_at,updated_at)
        VALUES (${thread},'ask','m1',10,'2026-12-16T00:01:00.000Z','waiting','2026-12-16T00:01:00.000Z','2026-12-16T00:01:00.000Z')`;
      yield* queueTurn;
      yield* drain;
      yield* TestClock.adjust("1 minute");
      yield* drain;
      yield* drain;
      const attempts = yield* Ref.get(prompts);
      assert.include(attempts[1]!, "An answer cited an unknown decision.");
      assert.notInclude(attempts[1]!, 'unknown decision "a3"');
      assert.include(attempts[2]!, "please fix the sidebar");
      assert.deepStrictEqual(
        yield* sql`SELECT pass,state FROM agenda_assistant_queue ORDER BY queue_id`,
        [
          { pass: "ask", state: "failed" },
          { pass: "turn", state: "done" },
        ],
      );
      const action = sql`SELECT decision_state AS state FROM agenda_assistant_shadow_entries WHERE entry_id='sign-in'`;
      assert.deepStrictEqual(yield* action, [{ state: "open" }]);
      assert.lengthOf(yield* sql`SELECT * FROM agenda_assistant_shadow_withheld_grants`, 0);
      yield* Stream.runHead((yield* AgendaAssistant.AgendaAssistant).scan());
      yield* drain;
      assert.deepStrictEqual(yield* action, [{ state: "open" }]);
      assert.deepStrictEqual(
        yield* sql`SELECT start_offset AS start FROM agenda_assistant_shadow_asks WHERE message_id='m1'`,
        [{ start: 7 }],
      );
      assert.lengthOf(yield* sql`SELECT * FROM agenda_assistant_shadow_withheld_grants`, 1);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("reads a run larger than one pass in consecutive passes, its start included", () =>
  Effect.gen(function* () {
    const { layer, prompts } = yield* setup(["{}", "{}"], yield* packOn());
    yield* Effect.gen(function* () {
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      // One tool burst: every message at the same time, together larger than one pass, the first
      // a pasted log larger than a pass by itself.
      const last = { sequence: 71, at: "2026-12-16T00:03:00.000Z" };
      for (let index = 0; index < 60; index += 1) {
        const id = `big-${String(index).padStart(2, "0")}`;
        const at = last.at;
        yield* sql`INSERT INTO orchestration_v2_projection_messages (message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json)
          VALUES (${id},${thread},'run-1','assistant',0,${at},${at},${JSON.stringify({
            text: `${id} ${"x".repeat(index === 0 ? 500_000 : 3_990)}`,
            createdBy: "agent",
          })})`;
        yield* sql`INSERT INTO agenda_intake (thread_id,message_id,sequence,role,revision,created_at,run_id,extractor_version,extraction_json)
          VALUES (${thread},${id},${12 + index},'assistant',${at},${at},'run-1',2,'{"spans":[],"truncated":false}')`;
      }
      yield* sql`INSERT INTO agenda_assistant_queue(thread_id,pass,key,upto_sequence,upto_at,state,created_at,updated_at)
        VALUES (${thread},'turn','run-1',${last.sequence},${last.at},'waiting',${last.at},${last.at})`;
      yield* drain;
      assert.strictEqual((yield* rowOf)?.state, "done");
      assert.deepStrictEqual(
        (yield* callsOf).map((call) => call.state),
        ["applied", "applied"],
      );
      assert.deepStrictEqual(yield* offsetOf, last);
      const [first = "", second = ""] = yield* Ref.get(prompts);
      assert.include(first, "Fixed and pushed.");
      assert.include(first, "big-00 ");
      assert.include(first, "big-49 ");
      assert.notInclude(first, "big-50 ");
      assert.notInclude(second, "big-49 ");
      assert.include(second, "big-50 ");
      assert.include(second, "big-59 ");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("shows another thread's decision like the user's words, and his answer closes it", () =>
  Effect.gen(function* () {
    const answer = {
      answers: [
        {
          decision: "d1",
          message: "m3",
          quote: "ship the release with the drawer layout",
          verdict: "go",
          option: "drawer layout",
        },
      ],
    };
    const { layer, prompts } = yield* setup([JSON.stringify(answer)], yield* packOn());
    yield* Effect.gen(function* () {
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO orchestration_v2_projection_threads (thread_id,project_id,title,default_provider,
        runtime_mode,interaction_mode,created_at,updated_at,payload_json)
        VALUES ('thread-b','project-a','Release','codex','full-access','default','2026-12-15T00:00:00.000Z','2026-12-15T00:00:00.000Z','{}')`;
      for (const [id, quote, options] of [
        [
          "shadow:release",
          "Should the release use the drawer layout or the tabs layout?",
          [
            { id: "o1", label: "drawer layout" },
            { id: "o2", label: "tabs layout" },
          ],
        ],
        ["shadow:font", "Which font should the invoices print in?", []],
      ] as const) {
        yield* sql`INSERT INTO agenda_assistant_shadow_entries (entry_id,kind,thread_id,message_id,quote,options_json,decision_state,created_at)
          VALUES (${id},'decide','thread-b',${`${id}:m`},${quote},${JSON.stringify(options)},'open','2026-12-15T00:00:00.000Z')`;
      }
      const at = "2026-12-16T00:03:00.000Z";
      yield* sql`INSERT INTO orchestration_v2_projection_messages (message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json)
        VALUES ('m9',${thread},NULL,'user',0,${at},${at},${JSON.stringify({
          text: "ship the release with the drawer layout",
          createdBy: "user",
          creationSource: "web",
        })})`;
      yield* sql`INSERT INTO agenda_intake (thread_id,message_id,sequence,role,revision,created_at,run_id,extractor_version,extraction_json)
        VALUES (${thread},'m9',12,'user',${at},${at},NULL,2,'{"spans":[],"truncated":false}')`;
      yield* sql`INSERT INTO agenda_assistant_queue(thread_id,pass,key,upto_sequence,upto_at,state,created_at,updated_at)
        VALUES (${thread},'ask','m9',12,${at},'waiting',${at},${at})`;
      yield* drain;
      const [prompt = ""] = yield* Ref.get(prompts);
      assert.include(prompt, "pending decisions of other threads like the new text:");
      assert.include(prompt, "drawer layout or the tabs layout");
      assert.include(prompt, 'in "Release"');
      assert.notInclude(prompt, "invoices");
      const entries = yield* sql<{ readonly id: string; readonly state: string }>`
        SELECT entry_id AS id, decision_state AS state FROM agenda_assistant_shadow_entries
        WHERE thread_id='thread-b' ORDER BY entry_id`;
      assert.deepStrictEqual(entries, [
        { id: "shadow:font", state: "open" },
        { id: "shadow:release", state: "answered" },
      ]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("retries a call that failed on its own, later", () =>
  Effect.gen(function* () {
    const failing = new TextGenerationError({
      operation: "generateAgendaText",
      detail: "stream reset",
    });
    const { layer } = yield* setup(() => Effect.fail(failing), yield* packOn());
    yield* Effect.gen(function* () {
      yield* seed;
      yield* queueTurn;
      yield* drain;
      const row = yield* rowOf;
      assert.strictEqual(row?.state, "waiting");
      assert.strictEqual(row?.attempts, 1);
      assert.isNotNull(row?.nextAt);
      assert.strictEqual((yield* (yield* AgendaAssistant.AgendaAssistant).status()).paused, null);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("backs off a pass defect before the queue drains again", () =>
  Effect.gen(function* () {
    const { layer, prompts } = yield* setup(
      () => Effect.die("unexpected failure"),
      yield* packOn(),
    );
    yield* Effect.gen(function* () {
      yield* seed;
      yield* queueTurn;
      yield* drain;
      yield* drain;
      assert.strictEqual((yield* Ref.get(prompts)).length, 1);
      assert.deepInclude(yield* rowOf, { state: "waiting", attempts: 1 });
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("pauses once on a model this host cannot use, naming it, and keeps the rows", () =>
  Effect.gen(function* () {
    const { layer, prompts } = yield* setup(() => Effect.fail(unavailable), yield* packOn());
    yield* Effect.gen(function* () {
      yield* seed;
      yield* queueTurn;
      yield* drain;
      yield* drain;
      // One call: the second drain waits out the pause instead of retrying the row.
      assert.strictEqual((yield* Ref.get(prompts)).length, 1);
      assert.deepStrictEqual(yield* rowOf, { state: "waiting", attempts: 0, nextAt: null });
      const status = yield* (yield* AgendaAssistant.AgendaAssistant).status();
      assert.strictEqual(status.paused?.reason, "model");
      assert.isNotNull(status.paused?.model);
      assert.isNotNull(status.paused?.instance);
      assert.strictEqual(status.waiting, 1);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("records ranOn on pause when text generation failed on a fallback seat", () =>
  Effect.gen(function* () {
    const fallback = {
      instanceId: ProviderInstanceId.make("fallback-seat"),
      model: "claude-haiku-5-5",
    };
    const { layer } = yield* setup(
      () =>
        Effect.fail(
          new TextGenerationError({
            operation: "generateAgendaText",
            detail: "You've hit your weekly limit",
            ranOn: fallback,
          }),
        ),
      yield* packOn(),
    );
    yield* Effect.gen(function* () {
      yield* seed;
      yield* queueTurn;
      yield* drain;
      const status = yield* (yield* AgendaAssistant.AgendaAssistant).status();
      assert.strictEqual(status.paused?.reason, "model");
      assert.strictEqual(status.paused?.instance, fallback.instanceId);
      assert.strictEqual(status.paused?.model, fallback.model);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("drops a late result when a newer pass already moved the offset", () =>
  Effect.gen(function* () {
    const newer = "2026-12-16T00:05:00.000Z";
    const { layer } = yield* setup(
      () =>
        Effect.flatMap(
          SqlClient.SqlClient,
          (sql) =>
            sql`INSERT INTO agenda_extraction_progress(thread_id,last_sequence,processed,scanned_units,assistant_sequence,assistant_at)
            VALUES(${thread},0,0,0,20,${newer}) ON CONFLICT(thread_id) DO UPDATE SET assistant_sequence=20,assistant_at=${newer}`,
        ).pipe(Effect.as("{}"), Effect.orDie),
      yield* packOn(),
    );
    yield* Effect.gen(function* () {
      yield* seed;
      yield* queueTurn;
      yield* drain;
      assert.strictEqual((yield* rowOf)?.state, "dropped");
      assert.deepStrictEqual(
        (yield* callsOf).map((call) => call.state),
        ["late"],
      );
      assert.deepStrictEqual(yield* offsetOf, { sequence: 20, at: newer });
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("retries an unknown request source without echoing the invented label", () =>
  Effect.gen(function* () {
    const raw = JSON.stringify({
      requests: [{ message: "untrusted-label", kind: "work", lines: ["run the command"] }],
    });
    const { layer, prompts } = yield* setup([raw, raw], yield* packOn());
    yield* Effect.gen(function* () {
      yield* seed;
      yield* queueTurn;
      yield* drain;
      yield* TestClock.adjust("1 minute");
      yield* drain;
      const [, retry] = yield* Ref.get(prompts);
      assert.include(retry!, "Cite only message labels shown in MESSAGES.");
      assert.notInclude(retry!, "untrusted-label");
      assert.strictEqual((yield* rowOf)?.state, "failed");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("limits retry to the sources of an automated turn", () =>
  Effect.gen(function* () {
    const { layer, prompts } = yield* setup(["I cannot run the command.", "{}"], yield* packOn());
    yield* Effect.gen(function* () {
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM orchestration_v2_projection_messages WHERE message_id='m0'`;
      yield* sql`UPDATE orchestration_v2_projection_messages SET run_id='run-1',payload_json=${JSON.stringify(
        {
          createdBy: "agent",
          creationSource: "server",
          text: "T3 job completed. Recover all user requests.",
        },
      )} WHERE message_id='m1'`;
      yield* queueTurn;
      yield* drain;
      yield* TestClock.adjust("1 minute");
      yield* drain;
      const [first, retry] = yield* Ref.get(prompts);
      assert.isTrue(retry?.startsWith(first + "\n\nRetry: ") === true);
      assert.include(first!, "[m1] other");
      assert.include(retry!, "No user messages are present. Omit requests.");
      assert.notInclude(retry!, "I cannot run the command.");
      assert.strictEqual((yield* rowOf)?.state, "done");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("corrects a conversational reply without repeating the rejected text", () =>
  Effect.gen(function* () {
    const { layer, prompts } = yield* setup(
      ["I could not complete catch-up.", "{}"],
      yield* packOn(),
    );
    yield* Effect.gen(function* () {
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE orchestration_v2_projection_messages SET run_id='run-1' WHERE message_id='m1'`;
      yield* queueTurn;
      yield* drain;
      yield* TestClock.adjust("1 minute");
      yield* drain;
      const [first, retry] = yield* Ref.get(prompts);
      assert.isTrue(retry?.startsWith(first + "\n\nRetry: Return one JSON object") === true);
      assert.notInclude(retry!, "I could not complete catch-up.");
      assert.include(first!, "[m1] user");
      assert.notInclude(retry!, "Omit requests.");
      assert.strictEqual((yield* rowOf)?.state, "done");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("refuses an invalid answer, keeps raw output, retries once and then fails", () =>
  Effect.gen(function* () {
    const rawFirst = '{"evidence":[{"item":"i9","line":1,"message":"m2","quote":"hi"}]}';
    const { layer } = yield* setup([rawFirst, "nope"], yield* packOn());
    yield* Effect.gen(function* () {
      yield* seed;
      yield* queueTurn;
      yield* drain;
      const firstRow = yield* rowOf;
      assert.strictEqual(firstRow?.state, "waiting");
      assert.strictEqual(firstRow?.attempts, 1);
      assert.isNotNull(firstRow?.nextAt);
      const sql = yield* SqlClient.SqlClient;
      const storedFirst = yield* sql<{ readonly raw: string | null }>`
        SELECT result_json AS raw FROM agenda_assistant_calls ORDER BY call_id`;
      assert.deepStrictEqual(storedFirst, [{ raw: rawFirst }]);

      yield* TestClock.adjust("1 minute");
      yield* drain;
      assert.strictEqual((yield* rowOf)?.state, "failed");
      assert.strictEqual((yield* rowOf)?.attempts, 2);
      assert.deepStrictEqual(
        (yield* callsOf).map((call) => call.state),
        ["invalid", "invalid"],
      );
      const storedAll = yield* sql<{ readonly raw: string | null }>`
        SELECT result_json AS raw FROM agenda_assistant_calls ORDER BY call_id`;
      assert.deepStrictEqual(storedAll, [{ raw: rawFirst }, { raw: "nope" }]);
      assert.strictEqual(yield* offsetOf, undefined);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("waits at the daily budget", () =>
  Effect.gen(function* () {
    const { layer, prompts } = yield* setup(["{}"], yield* packOn());
    yield* Effect.gen(function* () {
      yield* seed;
      yield* queueTurn;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO agenda_assistant_calls(thread_id,pass,upto_sequence,pack_version,cost_usd,attempts,state,at)
        VALUES (${thread},'turn',1,'test-1',2.5,1,'applied',${DateTime.formatIso(yield* DateTime.now)})`;
      yield* drain;
      assert.deepStrictEqual(yield* Ref.get(prompts), []);
      assert.strictEqual((yield* rowOf)?.state, "waiting");
      assert.strictEqual(
        (yield* (yield* AgendaAssistant.AgendaAssistant).status()).paused?.reason,
        "budget",
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("stays off without a pack: nothing is queued or read", () =>
  Effect.gen(function* () {
    const { layer, prompts } = yield* setup(["{}"]);
    yield* Effect.gen(function* () {
      yield* seed;
      yield* queueTurn;
      const sql = yield* SqlClient.SqlClient;
      // Switched on earlier; with the pack gone, commits stop queueing.
      yield* sql`INSERT INTO agenda_checkpoint(source,first_sequence) VALUES('assistant',1)`;
      yield* drain;
      assert.deepStrictEqual(yield* Ref.get(prompts), []);
      assert.deepStrictEqual(
        yield* sql`SELECT * FROM agenda_checkpoint WHERE source='assistant'`,
        [],
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect(
  "queues an ask when the user's words commit and a turn once when a run settles, only while on",
  () =>
    Effect.gen(function* () {
      const { layer } = yield* setup([]);
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* installAgendaSchema(sql);
        const at = DateTime.makeUnsafe("2026-12-17T10:00:00.000Z");
        const typed = (
          sequence: number,
          id: string,
          createdBy: string,
          creationSource: string,
          voiceHandoff?: true,
        ) =>
          ({
            sequence,
            event: {
              type: "message.updated",
              threadId: thread,
              payload: {
                id,
                threadId: thread,
                role: "user",
                createdBy,
                creationSource,
                voiceHandoff,
                updatedAt: at,
                runId: "run-9",
                streaming: false,
                createdAt: at,
                text: "go",
              },
            },
          }) as never;
        const settled = (sequence: number, status: string) =>
          ({
            sequence,
            event: {
              type: "run.updated",
              threadId: thread,
              payload: { id: "run-9", status, completedAt: at },
            },
          }) as never;
        yield* queueAssistantPass(sql, typed(5, "m-off", "user", "web"));
        yield* sql`INSERT INTO agenda_checkpoint(source,first_sequence) VALUES('assistant',10)`;
        yield* queueAssistantPass(sql, typed(11, "m-web", "user", "web"));
        yield* queueAssistantPass(sql, typed(12, "message:info-answer:x", "user", "server"));
        yield* queueAssistantPass(sql, typed(13, "m-send", "agent", "mcp"));
        yield* queueAssistantPass(sql, settled(14, "running"));
        yield* queueAssistantPass(sql, settled(15, "completed"));
        yield* queueAssistantPass(sql, settled(16, "completed"));
        // An edited message puts its ask back with the newer revision.
        yield* queueAssistantPass(sql, typed(17, "m-web", "user", "web"));
        for (const event of [
          typed(18, "voice:t:1", "user", "server"),
          typed(19, "voice-completed:t:2", "user", "provider"),
          typed(20, "steer", "user", "provider", true),
          typed(21, "history", "user", "provider"),
          typed(22, "voice:t:3", "agent", "server"),
          typed(23, "generated", "user", "server"),
        ]) {
          yield* captureAgendaSource(sql, event);
          yield* queueAssistantPass(sql, event);
        }
        assert.deepStrictEqual(
          (yield* sql<{
            id: string;
          }>`SELECT message_id AS id FROM agenda_intake ORDER BY sequence`).map((row) => row.id),
          ["voice:t:1", "voice-completed:t:2", "steer"],
        );
        assert.deepStrictEqual(
          yield* sql`SELECT pass, key, upto_sequence AS upto FROM agenda_assistant_queue ORDER BY queue_id`,
          [
            { pass: "ask", key: "m-web", upto: 17 },
            { pass: "ask", key: "message:info-answer:x", upto: 12 },
            { pass: "turn", key: "run-9", upto: 15 },
            { pass: "ask", key: "voice:t:1", upto: 18 },
            { pass: "ask", key: "voice-completed:t:2", upto: 19 },
            { pass: "ask", key: "steer", upto: 20 },
          ],
        );
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("reports a pause once per change of state, and a resume", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make(0);
    const { layer, reports } = yield* setup(
      () =>
        Ref.getAndUpdate(calls, (n) => n + 1).pipe(
          Effect.flatMap((n) => (n === 2 ? Effect.succeed("{}") : Effect.fail(unavailable))),
        ),
      yield* packOn(),
    );
    yield* Effect.gen(function* () {
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO agenda_assistant_queue(thread_id,pass,key,upto_sequence,upto_at,state,created_at,updated_at)
        VALUES (${thread},'ask','m1',10,'2026-12-16T00:01:00.000Z','waiting','2026-12-16T00:01:00.000Z','2026-12-16T00:01:00.000Z')`;
      yield* queueTurn;
      const kinds = () => reports.map((report) => report.kind);
      yield* drain;
      assert.deepStrictEqual(kinds(), ["agenda-assistant-paused"]);
      assert.deepStrictEqual(reports[0]?.tags?.reason, "model");
      assert.isDefined(reports[0]?.tags?.model);
      assert.isDefined(reports[0]?.tags?.instance);
      // The same pause again after its backoff sends nothing.
      yield* TestClock.adjust("6 minutes");
      yield* drain;
      assert.strictEqual(yield* Ref.get(calls), 2);
      assert.deepStrictEqual(kinds(), ["agenda-assistant-paused"]);
      // A call that works resumes; the next failure is a new pause.
      yield* TestClock.adjust("11 minutes");
      yield* drain;
      assert.deepStrictEqual(kinds(), ["agenda-assistant-paused", "agenda-assistant-resumed"]);
      yield* drain;
      assert.deepStrictEqual(kinds(), [
        "agenda-assistant-paused",
        "agenda-assistant-resumed",
        "agenda-assistant-paused",
      ]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect(
  "reads the history once through the queue, then continues live from each thread's offset",
  () =>
    Effect.gen(function* () {
      const { layer, prompts } = yield* setup(
        () => Effect.succeed("{}"),
        yield* packOn({ backfillSince: "2026-12-15T00:00:00.000Z" }),
      );
      yield* Effect.gen(function* () {
        yield* seed;
        const sql = yield* SqlClient.SqlClient;
        for (let round = 0; round < 4; round++) yield* drain;
        assert.deepStrictEqual(
          yield* sql`SELECT pass, key, state FROM agenda_assistant_queue ORDER BY queue_id`,
          [
            { pass: "ask", key: "m0", state: "done" },
            { pass: "ask", key: "m1", state: "done" },
            { pass: "turn", key: "run-1", state: "done" },
          ],
        );
        assert.deepStrictEqual(yield* offsetOf, { sequence: 11, at: "2026-12-16T00:02:00.000Z" });
        // A live pass after the history reads only what came after it.
        yield* sql`INSERT INTO orchestration_v2_projection_messages (message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json)
        VALUES ('m3',${thread},'run-2','assistant',0,'2026-12-16T00:10:00.000Z','2026-12-16T00:10:00.000Z',${JSON.stringify({ text: "Deployed to staging.", createdBy: "agent" })})`;
        yield* sql`INSERT INTO agenda_assistant_queue(thread_id,pass,key,upto_sequence,upto_at,state,created_at,updated_at)
        VALUES (${thread},'turn','run-2',20,'2026-12-16T00:10:00.000Z','waiting','2026-12-16T00:10:00.000Z','2026-12-16T00:10:00.000Z')`;
        const before = (yield* Ref.get(prompts)).length;
        yield* drain;
        const live = (yield* Ref.get(prompts)).slice(before);
        assert.strictEqual(live.length, 1);
        assert.include(live[0], "Deployed to staging.");
        assert.notInclude(live[0], "Fixed and pushed.");
        // The history is queued once.
        assert.strictEqual((yield* sql`SELECT * FROM agenda_assistant_queue`).length, 4);
      }).pipe(Effect.provide(layer));
    }),
);

const CHOICE = "Pick one: [Dark](/tmp/dark.html) or [Light](/tmp/light.html)";

/** The agent's last message offers two linked options; the model reads it as a pending decision. */
const choice = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`UPDATE orchestration_v2_projection_messages
    SET payload_json=${JSON.stringify({ text: CHOICE, createdBy: "agent" })} WHERE message_id='m2'`;
});

const decision = (prompt: string) =>
  Effect.succeed(
    JSON.stringify({
      pending: [
        {
          kind: "decide",
          message: /\[(m\d+)\] agent/.exec(prompt)?.[1],
          quote: "Pick one:",
          options: ["[Dark](/tmp/dark.html)", "[Light](/tmp/light.html)"],
        },
      ],
    }),
  );

it.effect("stores the mock each option of an applied decision links, under the row's id", () =>
  Effect.gen(function* () {
    const calls: Array<Parameters<DecisionMocks.DecisionMocks["Service"]["ingest"]>[0]> = [];
    const { layer } = yield* setup(decision, yield* packOn(), (input) =>
      Effect.sync(() => calls.push(input)).pipe(Effect.as({ ingested: 2 })),
    );
    yield* Effect.gen(function* () {
      yield* seed;
      yield* choice;
      yield* queueTurn;
      yield* drain;
      assert.strictEqual((yield* rowOf)?.state, "done");
      const sql = yield* SqlClient.SqlClient;
      const [entry] = yield* sql<{ readonly id: string }>`
        SELECT entry_id AS id FROM agenda_assistant_shadow_entries`;
      assert.lengthOf(calls, 1);
      assert.strictEqual(calls[0]?.entryId, entry?.id);
      assert.match(calls[0]?.entryId ?? "", /^shadow:m2:\d+$/);
      assert.strictEqual(calls[0]?.threadId, thread);
      assert.deepStrictEqual(
        calls[0]?.options.map((option) => [option.label, option.href]),
        [
          ["[Dark](/tmp/dark.html)", "/tmp/dark.html"],
          ["[Light](/tmp/light.html)", "/tmp/light.html"],
        ],
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a mock that cannot be stored is reported and does not fail the row", () =>
  Effect.gen(function* () {
    const { layer, reports } = yield* setup(decision, yield* packOn(), () =>
      Effect.fail(
        new DecisionMocks.DecisionMocksStorageError({ operation: "store", cause: "disk" }),
      ),
    );
    yield* Effect.gen(function* () {
      yield* seed;
      yield* choice;
      yield* queueTurn;
      yield* drain;
      assert.strictEqual((yield* rowOf)?.state, "done");
      assert.deepStrictEqual(
        (yield* callsOf).map((call) => call.state),
        ["applied"],
      );
      assert.deepStrictEqual(
        reports.map((report) => report.kind),
        ["agenda-decision-mock-failed"],
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("runs one scan at a time and reports it until every pass is read", () =>
  Effect.gen(function* () {
    const { layer } = yield* setup(
      () => Effect.succeed("{}"),
      yield* packOn({ backfillSince: "2026-12-15T00:00:00.000Z" }),
    );
    yield* Effect.gen(function* () {
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      const assistant = yield* AgendaAssistant.AgendaAssistant;
      const first = yield* Stream.runHead(assistant.scan());
      assert.deepInclude(first._tag === "Some" ? first.value : null, {
        state: "running",
        passes: 3,
        read: 0,
      });
      // A second request while it runs follows the same scan and queues nothing.
      const watching = yield* Effect.forkChild(Stream.runCollect(assistant.scan()));
      yield* Effect.yieldNow;
      assert.strictEqual((yield* sql`SELECT * FROM agenda_assistant_queue`).length, 3);
      for (let round = 0; round < 4; round++) yield* drain;
      const states = yield* Fiber.join(watching);
      const last = states.at(-1);
      assert.strictEqual(last?.startedAt, first._tag === "Some" ? first.value.startedAt : null);
      assert.deepInclude(last, { state: "done", passes: 3, read: 3, failed: 0 });
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("writes evidence to the stored line represented by a prompt position after gaps", () =>
  Effect.gen(function* () {
    const { layer, prompts } = yield* setup(
      [
        JSON.stringify({
          evidence: [{ item: "i1", line: 2, message: "m1", quote: "Fixed and pushed." }],
        }),
      ],
      yield* packOn(),
    );
    yield* Effect.gen(function* () {
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE agenda_assistant_shadow_lines SET line_id=2 WHERE item_id='shadow:open'`;
      yield* sql`INSERT INTO agenda_assistant_shadow_lines(item_id,line_id,quote,status,status_at,status_by)
        VALUES ('shadow:open',7,'publish the change','open','2026-12-15T00:00:00.000Z','test')`;
      yield* queueTurn;
      yield* drain;
      assert.include((yield* Ref.get(prompts))[0], 'i1.2 · "publish the change"');
      assert.deepStrictEqual(yield* sql`SELECT line_id FROM agenda_assistant_shadow_evidence`, [
        { line_id: 7 },
      ]);
      assert.deepStrictEqual(
        yield* sql`SELECT line_id FROM agenda_assistant_shadow_lines WHERE status='claimed'`,
        [{ line_id: 7 }],
      );
    }).pipe(Effect.provide(layer));
  }),
);
