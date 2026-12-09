import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as OpenItems from "../../../openItems/OpenItems.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import { assertNewItemOwner, createItem, progressItem } from "./openItemCalls.ts";

const caller = ThreadId.make("thread-caller");
const owner = ThreadId.make("thread-owner");
const nobody = ThreadId.make("thread-nobody");

const layer = Layer.mergeAll(
  OpenItems.layer.pipe(
    Layer.provide(Layer.mergeAll(SqlitePersistence.layerMemory, NodeCrypto.layer)),
  ),
  Layer.mock(ThreadManagement.ThreadManagementService)({
    getThreadShell: (threadId) =>
      Effect.succeed(threadId === nobody ? null : liveThreadShell(threadId)),
  }),
  Layer.succeed(McpInvocationContext.McpInvocationContext, {
    environmentId: EnvironmentId.make("environment:open-item-calls"),
    requestNamespace: "thread:open-item-calls",
    thread: {
      threadId: caller,
      providerSessionId: "open-item-calls",
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    },
    client: undefined,
    capabilities: new Set(["orchestration" as const]),
    issuedAt: 1,
  }),
);

it.layer(layer)("open item calls", (it) => {
  it.effect("refuses an owner that is no thread here, wherever an item gets one", () =>
    Effect.gen(function* () {
      const created = yield* createItem({
        text: "ship it",
        kind: "request",
        blockedOnThreadId: owner,
      });
      const refusedCreate = yield* Effect.flip(
        createItem({ text: "ship it", kind: "request", blockedOnThreadId: nobody }),
      );
      assert.strictEqual(refusedCreate.code, "thread_not_found");

      const refusedProgress = yield* Effect.flip(
        progressItem({ itemId: created.itemId, note: "handing over", blockedOnThreadId: nobody }),
      );
      assert.strictEqual(refusedProgress.code, "thread_not_found");
      yield* progressItem({
        itemId: created.itemId,
        note: "handing over",
        blockedOnThreadId: owner,
      });

      // A send that carries a new item makes its target the owner.
      yield* assertNewItemOwner({ text: "fix the icon" }, owner);
      yield* assertNewItemOwner({ itemId: created.itemId }, nobody);
      yield* assertNewItemOwner(undefined, nobody);
      const refusedSend = yield* Effect.flip(assertNewItemOwner({ text: "fix the icon" }, nobody));
      assert.strictEqual(refusedSend.code, "thread_not_found");

      const openItems = yield* OpenItems.OpenItems;
      assert.deepStrictEqual(
        (yield* openItems.list({ state: "open", threadId: caller })).map(
          (item) => item.blockedOnThreadId,
        ),
        [owner],
      );
    }),
  );
});
