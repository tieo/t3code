import { expect, it } from "@effect/vitest";
import { EnvironmentId, EventId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as Delivery from "./CardReviewDelivery.ts";
import * as Journal from "./CardReviewJournal.ts";

const inbox = ThreadId.make("thread:card-review-inbox");
const config = ConfigProvider.layer(
  ConfigProvider.fromUnknown({ T3CODE_CARDS_REVIEW_THREAD: inbox }),
);

it.effect("reuses the accepted batch after interruption before acknowledging the journal", () =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const journal = yield* Journal.CardReviewJournal;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("seed:card-review-inbox"),
          type: "thread.created",
          threadId: inbox,
          occurredAt: DateTime.makeUnsafe(0),
          payload: idleThreadProjection(liveThreadShell(inbox)).thread,
        },
      ],
    });
    yield* journal.record({
      cardKey: "card:closed",
      environmentId: EnvironmentId.make("source-test"),
      threadId: ThreadId.make("thread:source-test"),
      sourceId: "request:test",
      surface: "mobile-nitro",
      kind: "question",
    });

    const runDelivery = (
      acknowledge: typeof journal.acknowledge,
      completed: Deferred.Deferred<void>,
    ) =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* Layer.build(
            Delivery.layer.pipe(
              Layer.provide(config),
              Layer.provide(Layer.succeed(Journal.CardReviewJournal, { ...journal, acknowledge })),
              Layer.fresh,
            ),
          );
          yield* Deferred.await(completed);
        }),
      );
    const accepted = yield* Deferred.make<void>();
    yield* runDelivery(
      () => Deferred.succeed(accepted, undefined).pipe(Effect.andThen(Effect.never)),
      accepted,
    );
    expect(yield* journal.claim()).toHaveLength(1);
    const acknowledged = yield* Deferred.make<void>();
    yield* runDelivery(
      (sequence) =>
        journal
          .acknowledge(sequence)
          .pipe(Effect.tap(() => Deferred.succeed(acknowledged, undefined))),
      acknowledged,
    );

    expect(yield* journal.claim()).toEqual([]);
    const { messages } = yield* threads.getThreadRecords(inbox, ["messages"]);
    expect(messages.map(({ text }) => text)).toEqual([
      expect.stringContaining('"sourceId":"request:test"'),
    ]);
  }).pipe(
    Effect.provide(
      Journal.layer.pipe(
        Layer.provideMerge(
          McpToolkitSupport.makeMcpTestBaseLayer({
            name: "card-review-delivery",
            adapterRegistry: ProviderAdapterRegistry.layerSingle(
              McpToolkitSupport.makeScriptedProviderAdapter({
                instanceId: ProviderInstanceId.make("codex"),
                driver: ProviderDriverKind.make("codex"),
                model: "gpt-5",
                cwd: process.cwd(),
                capabilities: CodexProviderCapabilities,
                turns: [],
              }),
            ),
          }),
        ),
      ),
    ),
  ),
);
