import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";

import * as Notices from "../../../agenda/Notices.ts";
import * as Requests from "../../../agenda/Requests.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import { assistantThreadPrefix } from "../../../orchestration-v2/workspaceAssistant.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ConfigProvider from "effect/ConfigProvider";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  agendaConversationAnswer,
  agendaConversationFocus,
  agendaConversationRead,
  agendaConversationReport,
} from "./agendaConversationCalls.ts";

const deciding = ThreadId.make("thread-deciding");
const assistant = ThreadId.make(`${assistantThreadPrefix}1`);

const sent = Ref.makeUnsafe<ReadonlyArray<{ threadId: ThreadId; text: string }>>([]);

const context = (threadId: ThreadId) =>
  Layer.succeed(McpInvocationContext.McpInvocationContext, {
    environmentId: EnvironmentId.make("environment:agenda-conversation"),
    requestNamespace: "thread:agenda-conversation",
    thread: {
      threadId,
      providerSessionId: "agenda-conversation",
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    },
    client: undefined,
    capabilities: new Set(["orchestration" as const]),
    issuedAt: 1,
  });

/** A decide entry of the assistant's store, open on the thread that asked. */
const decide = (id: string, question: string, labels: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const options = labels.map((label, index) => ({
      id: `${id}:${index * 10}`,
      start: index * 10,
      end: index * 10 + label.length,
      label,
    }));
    yield* sql`INSERT OR IGNORE INTO orchestration_v2_projection_threads (thread_id,project_id,title,default_provider,
      runtime_mode,interaction_mode,created_at,updated_at,payload_json)
      VALUES (${deciding},'project-a','Deciding','codex','full-access','default','2026-12-17T00:00:00.000Z',
        '2026-12-17T00:00:00.000Z','{}')`;
    yield* sql`INSERT INTO agenda_assistant_shadow_entries (entry_id,kind,thread_id,message_id,start_offset,end_offset,
        quote,options_json,decision_state,created_at)
      VALUES (${id},'decide',${deciding},${`m-${id}`},0,10,${question},${JSON.stringify(options)},'open',
        '2026-12-17T10:00:00.000Z')`;
    return options;
  });

/** The Agenda row a decide entry joins: one per deciding message. */
const rowOf = (entryId: string) => `shadow:m-${entryId}` as never;

const stores = Notices.layer.pipe(
  Layer.provideMerge(Requests.layer),
  Layer.provideMerge(Layer.mergeAll(SqlitePersistence.layerMemory, NodeCrypto.layer)),
  Layer.provideMerge(NodeServices.layer),
);

const base = Layer.mergeAll(
  stores,
  Layer.succeed(Orchestrator.OrchestratorV2, {
    dispatch: (command: { type: string; threadId: ThreadId; text: string }) =>
      Effect.gen(function* () {
        if (command.type === "message.dispatch") {
          yield* Ref.update(sent, (list) => [
            ...list,
            { threadId: command.threadId, text: command.text },
          ]);
        }
        return {};
      }),
  } as never),
);

it.layer(Layer.provideMerge(context(assistant), base))("agenda conversation tools", (it) => {
  it.effect("lists the store's decisions that wait on the user, with their option ids", () =>
    Effect.gen(function* () {
      const options = yield* decide("shadow:host:0", "Which host first?", ["host-a", "host-b"]);
      const { items, total } = yield* agendaConversationRead({});
      assert.strictEqual(total, 1);
      assert.strictEqual(items[0]?.itemId, rowOf("shadow:host:0"));
      assert.strictEqual(items[0]?.kind, "decide");
      assert.strictEqual(items[0]?.threadId, deciding);
      assert.deepStrictEqual(
        items[0]?.questions?.[0]?.options.map((option) => [option.id, option.label]),
        options.map((option) => [option.id, option.label]),
      );
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE agenda_assistant_shadow_entries SET decision_state='answered' WHERE entry_id='shadow:host:0'`;
      const after = yield* agendaConversationRead({});
      assert.isFalse(after.items.some((item) => item.itemId === rowOf("shadow:host:0")));
    }),
  );

  it.effect("leaves out requests the user is not the one to move", () =>
    Effect.gen(function* () {
      yield* decide("shadow:open:0", "Pick?", ["x", "y"]);
      const sql = yield* SqlClient.SqlClient;
      for (const [id, workState] of [
        ["shadow:working:0", "in_progress"],
        ["shadow:yours:0", "needs_user"],
      ] as const) {
        yield* sql`INSERT INTO agenda_assistant_shadow_items (item_id,origin,state,thread_id,created_at,work_state,owner_thread_id)
          VALUES (${id},'assistant','open',${deciding},'2026-12-17T09:00:00.000Z',${workState},${deciding})`;
        yield* sql`INSERT INTO agenda_assistant_shadow_lines (item_id,line_id,quote,status,status_at,status_by)
          VALUES (${id},1,${id},'open','2026-12-17T09:00:00.000Z','test')`;
      }
      const { items } = yield* agendaConversationRead({});
      assert.deepStrictEqual(
        items.map((item) => item.itemId),
        [rowOf("shadow:open:0"), "shadow:yours:0"],
      );
    }),
  );

  it.effect("answers a decision by option id with a chat message in the deciding thread", () =>
    Effect.gen(function* () {
      const options = yield* decide("shadow:ship:0", "Ship now or later?", ["Now", "Later"]);
      yield* Ref.set(sent, []);
      const answered = yield* agendaConversationAnswer({
        itemId: rowOf("shadow:ship:0"),
        optionId: options[1]!.id,
        note: "after the release" as never,
      });
      assert.strictEqual(answered.threadId, deciding);
      assert.deepStrictEqual(yield* Ref.get(sent), [
        { threadId: deciding, text: "Later\nafter the release" },
      ]);
    }),
  );

  it.effect("answers the question it names and never guesses one of several", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* decide("shadow:multi:0", "Which host?", ["h1", "h2"]);
      yield* sql`INSERT INTO agenda_assistant_shadow_entries (entry_id,kind,thread_id,message_id,start_offset,end_offset,
          quote,options_json,decision_state,created_at)
        VALUES ('shadow:m-shadow:multi:0:50','decide',${deciding},'m-shadow:multi:0',50,60,'Which port?',
          ${JSON.stringify([{ id: "m-shadow:multi:0:60", start: 60, end: 62, label: "80" }])},'open',
          '2026-12-17T10:00:00.000Z')`;
      yield* Ref.set(sent, []);
      const item = (yield* agendaConversationRead({})).items.find(
        (candidate) => candidate.itemId === rowOf("shadow:multi:0"),
      );
      assert.deepStrictEqual(
        item?.questions?.map((question) => question.text),
        ["Which host?", "Which port?"],
      );
      const second = item!.questions![1]!;
      const unnamed = yield* Effect.flip(
        agendaConversationAnswer({ itemId: rowOf("shadow:multi:0"), reply: "x" as never }),
      );
      assert.strictEqual(unnamed.code, "invalid_request");
      yield* agendaConversationAnswer({
        itemId: rowOf("shadow:multi:0"),
        questionId: second.id,
        optionId: second.options[0]!.id,
      });
      assert.deepStrictEqual(yield* Ref.get(sent), [
        { threadId: deciding, text: "Re: Which port?\n80" },
      ]);
      const unknown = yield* Effect.flip(
        agendaConversationAnswer({
          itemId: rowOf("shadow:multi:0"),
          questionId: "nope",
          reply: "x" as never,
        }),
      );
      assert.strictEqual(unknown.code, "invalid_request");
    }),
  );

  it.effect(
    "answers with free words and refuses an unknown option, a missing choice and a ghost",
    () =>
      Effect.gen(function* () {
        yield* decide("shadow:ab:0", "A or B?", ["A", "B"]);
        yield* Ref.set(sent, []);
        const wrong = yield* Effect.flip(
          agendaConversationAnswer({ itemId: rowOf("shadow:ab:0"), optionId: "9" }),
        );
        assert.strictEqual(wrong.code, "invalid_request");
        const neither = yield* Effect.flip(
          agendaConversationAnswer({ itemId: rowOf("shadow:ab:0") }),
        );
        assert.strictEqual(neither.code, "invalid_request");
        const ghost = yield* Effect.flip(
          agendaConversationAnswer({ itemId: "shadow:none:0" as never, reply: "yes" as never }),
        );
        assert.strictEqual(ghost.code, "invalid_request");
        assert.deepStrictEqual(yield* Ref.get(sent), []);
        const free = yield* agendaConversationAnswer({
          itemId: rowOf("shadow:ab:0"),
          reply: "Neither, use C" as never,
        });
        assert.strictEqual(free.words, "Neither, use C");
        assert.deepStrictEqual(yield* Ref.get(sent), [
          { threadId: deciding, text: "Neither, use C" },
        ]);
      }),
  );

  it.effect("echoes the item it is told to show", () =>
    Effect.gen(function* () {
      const shown = yield* agendaConversationFocus({
        itemId: "shadow:focus:0" as never,
        position: 2,
        total: 5,
        title: "Focus",
      });
      assert.deepStrictEqual(shown, {
        itemId: "shadow:focus:0" as never,
        position: 2,
        total: 5,
        title: "Focus",
      });
    }),
  );

  it.effect("files a Codeguard watcher finding in the spool's waste folder", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectory({ prefix: "t3-codeguard-" });
      const filed = yield* agendaConversationReport({
        kind: "drift",
        threadId: deciding,
        summary: "Session rewrote the sync layer instead of the flagged file.",
        evidence: "rewriting the whole sync layer",
      }).pipe(
        Effect.provide(
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3_CODEGUARD_REPORTS_PATH: dir } })),
        ),
      );
      assert.strictEqual(filed.path.startsWith(path.join(dir, "waste")), true);
      const body = JSON.parse(yield* fileSystem.readFileString(filed.path)) as Record<
        string,
        unknown
      >;
      assert.strictEqual(body.title, "Session rewrote the sync layer instead of the flagged file.");
      assert.strictEqual(body.start, filed.at);
      assert.strictEqual(body.kind, "drift");
      assert.strictEqual(body.threadId, deciding);
      assert.strictEqual(body.evidence, "rewriting the whole sync layer");
      assert.strictEqual(body.noticedBy, "agenda-assistant");
      assert.strictEqual(typeof body.id, "string");
    }),
  );
});

it.layer(Layer.provideMerge(context(deciding), base))("agenda conversation access", (it) => {
  it.effect("keeps every tool to the workspace assistant's own conversation", () =>
    Effect.gen(function* () {
      const read = yield* Effect.flip(agendaConversationRead({}));
      assert.strictEqual(read.code, "capability_denied");
      const answer = yield* Effect.flip(
        agendaConversationAnswer({ itemId: "info:x" as never, reply: "yes" as never }),
      );
      assert.strictEqual(answer.code, "capability_denied");
      const report = yield* Effect.flip(
        agendaConversationReport({ kind: "drift", summary: "Nope." }),
      );
      assert.strictEqual(report.code, "capability_denied");
    }),
  );
});
