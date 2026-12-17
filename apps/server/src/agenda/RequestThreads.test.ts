import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { OpenItemId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import { MessageId } from "@t3tools/contracts";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Requests from "./Requests.ts";
import { startRequestThread } from "./RequestThreads.ts";

const asker = ThreadId.make("thread-asker");
const project = ProjectId.make("project-1");
const provider = ProviderInstanceId.make("codex");

const setup = Effect.gen(function* () {
  const launches = yield* Ref.make<ReadonlyArray<Record<string, unknown>>>([]);
  const failing = yield* Ref.make(false);
  const services = Layer.mergeAll(
    Layer.mock(ThreadLaunchService.ThreadLaunchService)({
      launch: (input) =>
        Effect.gen(function* () {
          if (yield* Ref.get(failing))
            return yield* Effect.fail(new Error("no workspace") as never);
          yield* Ref.update(launches, (all) => [...all, input as never]);
          return { threadId: input.threadId!, resumed: false, projection: {} as never };
        }),
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: () => Effect.succeed({ projectId: project } as never),
    }),
    Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeed(Option.none()) }),
    ServerSettings.layerTest(),
  );
  const layer = Requests.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(SqlitePersistence.layerMemory, NodeCrypto.layer, services)),
  );
  return { launches, failing, layer };
});

it.effect("starts one thread for a request, quotes its ask and binds it", () =>
  Effect.gen(function* () {
    const { launches, layer } = yield* setup;
    yield* Effect.gen(function* () {
      const requests = yield* Requests.Requests;
      const text = "please fix the sidebar";
      const { itemId } = yield* requests.create({
        text,
        kind: "request",
        askerThreadId: asker,
      });
      const started = yield* startRequestThread({ itemId, provider, model: "gpt-test" });
      assert.isTrue(started.created);
      const [launch] = yield* Ref.get(launches);
      assert.strictEqual(launch?.threadId, started.threadId);
      assert.strictEqual(launch?.projectId, project);
      assert.deepStrictEqual(launch?.modelSelection, { instanceId: provider, model: "gpt-test" });
      const message = launch?.initialMessage as { text: string } | undefined;
      assert.include(message?.text ?? "", text);
      const [bound] = yield* requests.list({ state: "open", itemId });
      assert.strictEqual(bound?.blockedOnThreadId, started.threadId);

      const again = yield* startRequestThread({ itemId, provider, model: "gpt-test" });
      assert.deepStrictEqual(again, { threadId: started.threadId, created: false });
      assert.lengthOf(yield* Ref.get(launches), 1);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a failed start leaves no binding and a later call starts the thread", () =>
  Effect.gen(function* () {
    const { launches, failing, layer } = yield* setup;
    yield* Effect.gen(function* () {
      const requests = yield* Requests.Requests;
      const { itemId } = yield* requests.create({
        text: "ship it",
        kind: "request",
        askerThreadId: asker,
      });
      yield* Ref.set(failing, true);
      const error = yield* Effect.flip(startRequestThread({ itemId, provider, model: "gpt-test" }));
      assert.strictEqual(error._tag, "InfoItemsError");
      const [unbound] = yield* requests.list({ state: "open", itemId });
      assert.isNull(unbound?.blockedOnThreadId);
      yield* Ref.set(failing, false);
      const started = yield* startRequestThread({ itemId, provider, model: "gpt-test" });
      assert.isTrue(started.created);
      assert.lengthOf(yield* Ref.get(launches), 1);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("refuses an unknown or closed request and a start with no model to use", () =>
  Effect.gen(function* () {
    const { layer } = yield* setup;
    yield* Effect.gen(function* () {
      const requests = yield* Requests.Requests;
      const missing = yield* Effect.flip(
        startRequestThread({ itemId: OpenItemId.make("open-item:missing"), provider, model: "m" }),
      );
      assert.strictEqual(missing._tag, "InfoItemsError");
      const { itemId } = yield* requests.create({
        text: "done",
        kind: "request",
        askerThreadId: asker,
      });
      yield* requests.close({ itemId, resolution: "done" });
      const closed = yield* Effect.flip(startRequestThread({ itemId, provider, model: "m" }));
      assert.strictEqual(closed._tag, "InfoItemsError");
      const { itemId: open } = yield* requests.create({
        text: "x",
        kind: "request",
        askerThreadId: asker,
      });
      const unset = yield* Effect.flip(startRequestThread({ itemId: open }));
      assert.strictEqual(unset._tag, "InfoItemsError");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("quotes every ask as its message wrote it, oldest first", () =>
  Effect.gen(function* () {
    const { launches, layer } = yield* setup;
    yield* Effect.gen(function* () {
      const requests = yield* Requests.Requests;
      const sql = yield* SqlClient.SqlClient;
      const at = new Date().toISOString();
      yield* sql`INSERT INTO orchestration_v2_projection_threads
        (thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
        VALUES (${asker},'project-1','Asks','codex','default','default',${at},${at},'{}')`;
      const first = "Hello. Please fix the sidebar. Thanks";
      const second = "Also make it dark.";
      for (const [id, text] of [["ask-1", first], ["ask-2", second]] as const) {
        yield* sql`INSERT INTO orchestration_v2_projection_messages
          (message_id,thread_id,role,streaming,created_at,updated_at,payload_json)
          VALUES (${id},${asker},'user',0,${at},${at},${JSON.stringify({ text })})`;
      }
      const { itemId } = yield* requests.create({
        text: "fix the sidebar and make it dark",
        kind: "request",
        askerThreadId: asker,
      });
      const quote = (id: string, start: number, end: number) => ({
        threadId: asker,
        messageId: MessageId.make(id),
        start,
        end,
      });
      yield* startRequestThread({
        itemId,
        provider,
        model: "gpt-test",
        asks: [quote("ask-1", 7, 31), quote("ask-2", 0, second.length)],
      });
      const [launch] = yield* Ref.get(launches);
      const text = (launch?.initialMessage as { text: string }).text;
      assert.include(text, "> Please fix the sidebar.\n\n> Also make it dark.");
      assert.notInclude(text, "fix the sidebar and make it dark");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("falls back to the request text when no ask can be read", () =>
  Effect.gen(function* () {
    const { launches, layer } = yield* setup;
    yield* Effect.gen(function* () {
      const requests = yield* Requests.Requests;
      const { itemId } = yield* requests.create({ text: "ship it", kind: "request", askerThreadId: asker });
      yield* startRequestThread({
        itemId,
        provider,
        model: "gpt-test",
        asks: [{ threadId: asker, messageId: MessageId.make("gone"), start: 0, end: 5 }],
      });
      const [launch] = yield* Ref.get(launches);
      assert.include((launch?.initialMessage as { text: string }).text, "> ship it");
    }).pipe(Effect.provide(layer));
  }),
);
