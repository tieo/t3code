import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { OpenItemId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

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
