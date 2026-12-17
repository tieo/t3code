import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { type AgendaAssistantPack, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as AgendaAssistant from "./Assistant.ts";
import * as Requests from "./Requests.ts";
import { installAgendaSchema } from "./Schema.ts";

const thread = ThreadId.make("thread-a");
const pack: AgendaAssistantPack = {
  version: "test-1",
  instructions: "Find the user's requests.",
  examples: [],
  outputFormat: "The result JSON.",
};

const setup = (answers: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const prompts = yield* Ref.make<ReadonlyArray<string>>([]);
    const remaining = yield* Ref.make(answers);
    const layer = AgendaAssistant.layer.pipe(
      Layer.provideMerge(Requests.layer),
      Layer.provide(
        Layer.mergeAll(
          // The model is the one outside dependency: it answers from the canned list.
          Layer.succeed(TextGeneration.TextGeneration, {
            generateCommitMessage: () => Effect.die("unused"),
            generatePrContent: () => Effect.die("unused"),
            generateBranchName: () => Effect.die("unused"),
            generateThreadTitle: () => Effect.die("unused"),
            generateReviewGuide: () => Effect.die("unused"),
            generateTranscriptionPostProcessing: () => Effect.die("unused"),
            generateAgendaText: (input) =>
              Effect.gen(function* () {
                yield* Ref.update(prompts, (all) => [...all, input.prompt]);
                const [next, ...rest] = yield* Ref.get(remaining);
                yield* Ref.set(remaining, rest);
                if (next === undefined) return yield* Effect.die("no answer left");
                return { answer: next, ranOn: input.modelSelection };
              }),
          }),
          ServerSettings.layerTest(),
          NodeServices.layer,
        ),
      ),
      Layer.provideMerge(Layer.mergeAll(SqlitePersistence.layerMemory, NodeCrypto.layer)),
    );
    return { layer, prompts };
  });

const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* installAgendaSchema(sql);
  yield* sql`CREATE TABLE IF NOT EXISTS info_items (item_id TEXT PRIMARY KEY, kind TEXT, text TEXT,
    source TEXT, thread_id TEXT, created_at TEXT, done_at TEXT, ended_at TEXT, withdrawn_at TEXT, answer TEXT)`;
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
  // Open while the messages were written, made later, and closed before them.
  for (const [id, text, created, closed] of [
    ["open-item:open", "rename the card", "2026-12-15T00:00:00.000Z", null],
    ["open-item:later", "made after the run", "2026-12-17T00:00:00.000Z", null],
    [
      "open-item:closed",
      "fix the sidebar on mobile",
      "2026-12-10T00:00:00.000Z",
      "2026-12-12T00:00:00.000Z",
    ],
  ] as const) {
    yield* sql`INSERT INTO open_items (item_id,text,kind,asker_thread_id,created_at,closed_at,resolution)
      VALUES (${id},${text},'request',${thread},${created},${closed},${closed === null ? null : "done"})`;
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
      const before = yield* sql`SELECT * FROM open_items ORDER BY item_id`;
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
        ["open-item:open"],
      );
      assert.deepStrictEqual(
        ask!.input.closed.map((item) => ask!.input.labels[item.id]),
        ["open-item:closed"],
      );
      assert.deepStrictEqual(yield* sql`SELECT * FROM open_items ORDER BY item_id`, before);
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
      assert.deepStrictEqual(replayed.passes[0]!.input.labels, { m1: "m0", i1: "open-item:open" });
      assert.strictEqual(replayed.passes[0]!.uptoSequence, 0);
      assert.deepStrictEqual(yield* Ref.get(prompts), []);
    }).pipe(Effect.provide(layer));
  }),
);
