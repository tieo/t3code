import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import * as Notices from "../../../agenda/Notices.ts";
import * as Requests from "../../../agenda/Requests.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import { assistantThreadPrefix } from "../../../orchestration-v2/workspaceAssistant.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import {
  agendaConversationAnswer,
  agendaConversationFocus,
  agendaConversationRead,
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

const stores = Notices.layer.pipe(
  Layer.provideMerge(Requests.layer),
  Layer.provideMerge(Layer.mergeAll(SqlitePersistence.layerMemory, NodeCrypto.layer)),
);

const base = Layer.mergeAll(
  stores,
  Layer.mock(Orchestrator.OrchestratorV2)({
    dispatch: (command) =>
      Effect.gen(function* () {
        if (command.type === "message.dispatch") {
          yield* Ref.update(sent, (list) => [
            ...list,
            { threadId: command.threadId, text: command.text },
          ]);
        }
        return {} as never;
      }),
  }),
);

it.layer(Layer.provideMerge(context(assistant), base))("agenda conversation tools", (it) => {
  it.effect("lists what waits on the user, decisions first, with option ids", () =>
    Effect.gen(function* () {
      const infos = yield* Notices.Notices;
      yield* infos.tell({
        threadId: deciding,
        input: { kind: "result", text: "Build is green.", zenContext: "Your build" },
      });
      const decision = yield* infos.tell({
        threadId: deciding,
        input: { kind: "decide", text: "Which host first?", options: ["host-a", "host-b"] },
      });
      const { items, total } = yield* agendaConversationRead({});
      assert.strictEqual(items[0]?.itemId, decision.itemId);
      assert.strictEqual(items[0]?.kind, "decide");
      assert.deepStrictEqual(
        items[0]?.options?.map((option) => option.label),
        ["host-a", "host-b"],
      );
      assert.isTrue(total >= 2);
      yield* infos.answer(decision.itemId, { option: "host-a" });
      const after = yield* agendaConversationRead({});
      assert.isFalse(after.items.some((item) => item.itemId === decision.itemId));
    }),
  );

  it.effect("answers a decision by option id and delivers the words to the deciding thread", () =>
    Effect.gen(function* () {
      const infos = yield* Notices.Notices;
      const decision = yield* infos.tell({
        threadId: deciding,
        input: { kind: "decide", text: "Ship now or later?", options: ["Now", "Later"] },
      });
      const { items } = yield* agendaConversationRead({});
      const later = items.find((item) => item.itemId === decision.itemId)?.options?.[1];
      assert.strictEqual(later?.label, "Later");
      yield* Ref.set(sent, []);
      const answered = yield* agendaConversationAnswer({
        itemId: decision.itemId,
        optionId: later!.id,
        note: "after the release",
      });
      assert.strictEqual(answered.threadId, deciding);
      const delivered = yield* Ref.get(sent);
      assert.strictEqual(delivered.length, 1);
      assert.strictEqual(delivered[0]?.threadId, deciding);
      assert.include(delivered[0]?.text, "Later");
      assert.include(delivered[0]?.text, "after the release");
    }),
  );

  it.effect("refuses an unknown option and a missing choice", () =>
    Effect.gen(function* () {
      const infos = yield* Notices.Notices;
      const decision = yield* infos.tell({
        threadId: deciding,
        input: { kind: "decide", text: "A or B?", options: ["A", "B"] },
      });
      const wrong = yield* Effect.flip(
        agendaConversationAnswer({ itemId: decision.itemId, optionId: "9" }),
      );
      assert.strictEqual(wrong.code, "invalid_request");
      const neither = yield* Effect.flip(agendaConversationAnswer({ itemId: decision.itemId }));
      assert.strictEqual(neither.code, "invalid_request");
    }),
  );

  it.effect("echoes the item it is told to show", () =>
    Effect.gen(function* () {
      const infos = yield* Notices.Notices;
      const decision = yield* infos.tell({
        threadId: deciding,
        input: { kind: "decide", text: "Focus?", options: ["x", "y"] },
      });
      const shown = yield* agendaConversationFocus({
        itemId: decision.itemId,
        position: 2,
        total: 5,
        title: "Focus",
      });
      assert.deepStrictEqual(shown, {
        itemId: decision.itemId,
        position: 2,
        total: 5,
        title: "Focus",
      });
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
    }),
  );
});
