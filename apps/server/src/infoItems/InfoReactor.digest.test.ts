import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  type InfoItemId,
  MessageId,
  type OrchestrationV2DomainEvent,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as OpenItems from "../openItems/OpenItems.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { DigestKnownNames } from "./DigestKnownNames.ts";
import * as InfoItems from "./InfoItems.ts";
import * as InfoReactor from "./InfoReactor.ts";

const thread = ThreadId.make("thread-card");
const run = RunId.make("run-1");
class SignedOut extends Schema.TaggedError<SignedOut>()("SignedOut", {}) {}
const at = (ms: number) => DateTime.makeUnsafe(ms);

const message = <F extends Record<string, unknown>>(fields: F) => ({
  threadId: thread,
  nodeId: null,
  attachments: [],
  streaming: false,
  ...fields,
});

// His "Two rows" is typed; the handoff before it is stamped user/server and is not his.
const messages = [
  message({
    id: "m-handoff",
    runId: null,
    role: "user",
    createdBy: "user",
    creationSource: "server",
    text: "[context handoff]",
    createdAt: at(90_000),
  }),
  message({
    id: "m-typed",
    runId: run,
    role: "user",
    createdBy: "user",
    creationSource: "web",
    text: "Two rows",
    createdAt: at(60_000),
  }),
  message({
    id: "m-reply",
    runId: run,
    role: "assistant",
    createdBy: "agent",
    creationSource: "provider",
    text: "Both applied.\n\nThe tab row moved into the list.",
    createdAt: at(120_000),
  }),
];

const replyOf = (runId: string, createdAt: number) =>
  message({
    id: `m-${runId}`,
    runId: RunId.make(runId),
    role: "assistant",
    createdBy: "agent",
    creationSource: "provider",
    text: `Reply of ${runId}.\n\nWith a second paragraph.`,
    createdAt: at(createdAt),
  });

const turnItems = [
  { type: "user_message", ordinal: 1, messageId: "m-typed", createdBy: "user", text: "Two rows" },
  { type: "assistant_message", ordinal: 2, messageId: "m-reply" },
];

const answerWith = (decided: unknown) =>
  JSON.stringify({
    parts: [
      {
        kind: "answer",
        answers: "U1",
        topic: "Both applied",
        headline: "Both changes are in.",
        blocks: ["B1"],
        focus: null,
        facts: [],
        state: "done",
        user_action: null,
      },
    ],
    decided,
  });

const layerFor = (
  generate: (prompt: string) => Effect.Effect<string, SignedOut>,
  stored: ReadonlyArray<(typeof messages)[number]> = messages,
  options: {
    readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
    readonly providers?: ReadonlyArray<unknown>;
    /** The message that started the run; his typed one unless a test says otherwise. */
    readonly startedBy?: string;
    /** The names he knows, as the judge is told them. */
    readonly known?: ReadonlyArray<string>;
    /** Fields of the thread shell, as the run's failure left them. */
    readonly shell?: Record<string, unknown>;
    /** Fields of the thread record, as the projection holds them. */
    readonly thread?: Record<string, unknown>;
  } = {},
) => {
  const stores = InfoItems.layer.pipe(
    Layer.provideMerge(OpenItems.layer),
    Layer.provideMerge(Layer.mergeAll(SqlitePersistence.layerMemory, NodeCrypto.layer)),
  );
  return InfoReactor.layer.pipe(
    Layer.provideMerge(stores),
    // Shared with the test body, which changes the configured seat mid-run.
    Layer.provideMerge(ServerSettings.layerTest(options.settings)),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(Orchestrator.OrchestratorV2)({}),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: (() =>
            Effect.succeed({
              latestRunId: latestRun.id,
              title: "Slide log cleanup",
              projectId: "project-darts",
              ...options.shell,
            })) as never,
          getThreadRecords: ((
            _threadId: ThreadId,
            fields: ReadonlyArray<string>,
            filter?: {
              messageRoles?: ReadonlyArray<string>;
              messageRunIds?: ReadonlyArray<string>;
              recentMessageLimit?: number;
            },
          ) =>
            Effect.succeed(
              fields.includes("turnItems")
                ? {
                    thread: {
                      archivedAt: null,
                      deletedAt: null,
                      lineage: { relationshipToParent: "none", parentThreadId: null },
                      modelSelection: { model: "model-card" },
                      providerInstanceId: "dev-card",
                      settledOverride: null,
                      snoozedUntil: null,
                      ...options.thread,
                    },
                    messages: stored.filter((m) => m.role === "assistant"),
                    turnItems,
                  }
                : fields.includes("runs")
                  ? { runs: [{ id: run, userMessageId: options.startedBy ?? "m-typed" }] }
                  : {
                      // The store's own filter: roles first, then the newest `limit` of what is left.
                      messages: stored
                        .filter(
                          (m) =>
                            (filter?.messageRoles === undefined ||
                              filter.messageRoles.includes(m.role)) &&
                            (filter?.messageRunIds === undefined ||
                              (m.runId !== null && filter.messageRunIds.includes(m.runId))),
                        )
                        .toSorted(
                          (a, b) =>
                            DateTime.toEpochMillis(a.createdAt) -
                            DateTime.toEpochMillis(b.createdAt),
                        )
                        .slice(-(filter?.recentMessageLimit ?? stored.length)),
                    },
            )) as never,
        }),
        Layer.succeed(DigestKnownNames, { names: Effect.succeed(options.known ?? []) }),
        Layer.mock(ProjectStore.ProjectStoreV2)({
          get: (() => Effect.succeedSome({ title: "Darts shop" })) as never,
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed(options.providers ?? []) as never,
        }),
        Layer.mock(TextGeneration.TextGeneration)({
          generateTranscriptionPostProcessing: ((input: { prompt: string }) =>
            Effect.sync(() => prompts.push(input.prompt)).pipe(
              Effect.andThen(generate(input.prompt)),
              Effect.map((transcription) => ({ transcription, ranOn: { model: "haiku-test" } })),
            )) as never,
        }),
        NodeServices.layer,
      ),
    ),
  );
};

const prompts: Array<string> = [];
const latestRun = { id: run as RunId };
const holder = { id: "" as InfoItemId };

/** Asks a decision at the clock's epoch, before he typed, then lets a test complete the run. */
const scenario = <A, E>(
  generate: (decisionId: InfoItemId, prompt: string) => Effect.Effect<string, SignedOut>,
  body: (context: {
    readonly infos: InfoItems.InfoItems["Service"];
    /** The run's event handled, as the event stream hands it over. */
    readonly handled: Effect.Effect<void>;
    /** The event handled and the digest it started finished. */
    readonly complete: Effect.Effect<void>;
    readonly sweep: Effect.Effect<void>;
    /** One of his open requests to the thread. */
    readonly openRequest: (text: string) => Effect.Effect<void>;
    /** A run's end event, as the stream hands it over, then its digest finished. */
    readonly endRun: (
      runId: string,
      endedAtMs: number,
      status?: "completed" | "failed" | "interrupted",
    ) => Effect.Effect<void>;
  }) => Effect.Effect<A, E, ServerSettings.ServerSettingsService>,
  stored?: ReadonlyArray<(typeof messages)[number]>,
  options?: Parameters<typeof layerFor>[2],
) =>
  Effect.gen(function* () {
    latestRun.id = run;
    const infos = yield* InfoItems.InfoItems;
    const openItems = yield* OpenItems.OpenItems;
    const reactions = yield* InfoReactor.InfoReactor;
    const told = yield* infos.tell({
      threadId: thread,
      input: { kind: "decide", text: "Tab order?", options: ["One row", "Two rows"] },
    });
    holder.id = told.itemId;
    const completed = {
      type: "run.updated",
      threadId: thread,
      payload: { id: run, status: "completed", completedAt: at(150_000) },
    } as unknown as OrchestrationV2DomainEvent;
    return yield* body({
      infos,
      handled: reactions.handle(completed),
      complete: reactions.handle(completed).pipe(Effect.andThen(reactions.digestsIdle)),
      openRequest: (text) =>
        openItems
          .create({ text, kind: "request", askerThreadId: thread })
          .pipe(Effect.asVoid, Effect.orDie),
      endRun: (runId, endedAtMs, status = "completed") =>
        reactions
          .handle({
            type: "run.updated",
            threadId: thread,
            payload: { id: RunId.make(runId), status, completedAt: at(endedAtMs) },
          } as unknown as OrchestrationV2DomainEvent)
          .pipe(Effect.andThen(reactions.digestsIdle)),
      sweep: reactions.sweep().pipe(Effect.orDie, Effect.andThen(reactions.digestsIdle)),
    });
  }).pipe(Effect.provide(layerFor((prompt) => generate(holder.id, prompt), stored, options)));

const digestOf = (infos: InfoItems.InfoItems["Service"]) =>
  Effect.map(infos.listLive(), (list) =>
    list.digests?.find((digest) => digest.threadId === thread),
  );
const decideOf = (infos: InfoItems.InfoItems["Service"]) =>
  Effect.map(infos.listLive(), (list) => list.items.find((item) => item.kind === "decide"));

it.effect("his reply that names an option closes the open decision with it", () =>
  scenario(
    (decisionId) => Effect.succeed(answerWith({ item: decisionId, option: "Two rows" })),
    ({ infos, complete }) =>
      Effect.gen(function* () {
        yield* complete;
        const digest = yield* digestOf(infos);
        assert.deepStrictEqual(
          [digest?.status, digest?.model, digest?.messageIds, digest?.asks],
          ["ready", "haiku-test", ["m-reply"], [{ id: "U1", messageId: "m-typed" }]],
        );
        assert.strictEqual(digest?.decided?.option, "Two rows");
        // Done items leave the live list, so the clients drop the card.
        assert.isUndefined(yield* decideOf(infos));
        const again = yield* Effect.flip(infos.answer(holder.id, "One row"));
        assert.strictEqual(again._tag, "InfoItemRefusedError");
      }),
  ),
);

const typedAs = (text: string) => messages.map((m) => (m.id === "m-typed" ? { ...m, text } : m));

it.effect("a reply that chose nothing leaves the decision open, whatever the model says", () =>
  scenario(
    (decisionId) => Effect.succeed(answerWith({ item: decisionId, option: "Two rows" })),
    ({ infos, complete }) =>
      Effect.gen(function* () {
        yield* complete;
        assert.strictEqual((yield* digestOf(infos))?.status, "ready");
        const decide = yield* decideOf(infos);
        assert.deepStrictEqual([decide?.state, decide?.answer], ["stored", undefined]);
      }),
    typedAs("what about three rows?"),
  ),
);

it.effect("a reply that matches an option closes the decision without the model naming it", () =>
  scenario(
    () => Effect.succeed(answerWith(null)),
    ({ infos, complete }) =>
      Effect.gen(function* () {
        yield* complete;
        assert.isUndefined(yield* decideOf(infos));
        assert.isTrue((yield* digestOf(infos))?.startedByHim);
      }),
    typedAs("  one ROW! "),
  ),
);

// His follow-up asked from a card is a question about it: it never answers the open decision.
const asFollowUp = (text: string) =>
  typedAs(text).map((entry) =>
    entry.id === "m-typed"
      ? { ...entry, zenFollowUp: { runId: RunId.make("run-card"), about: "Tab order?" } }
      : entry,
  );

it.effect("a follow-up whose text equals an option's label leaves the decision open", () =>
  scenario(
    (decisionId) => Effect.succeed(answerWith({ item: decisionId, option: "Two rows" })),
    ({ infos, complete }) =>
      Effect.gen(function* () {
        yield* complete;
        assert.strictEqual((yield* digestOf(infos))?.status, "ready");
        assert.strictEqual((yield* decideOf(infos))?.state, "stored");
      }),
    asFollowUp("Two rows"),
  ),
);

it.effect("the digest of a follow-up's run answers the follow-up and keeps the card it came from", () => {
  prompts.length = 0;
  return scenario(
    () => Effect.succeed(answerWith(null)),
    ({ infos, complete }) =>
      Effect.gen(function* () {
        // The card's own digest, made for the run before the follow-up was typed.
        yield* infos.beginDigest({
          threadId: thread,
          runId: "run-card",
          endedAt: "1970-01-01T00:00:30.000Z",
          messageIds: [],
        });
        yield* infos.finishDigest({
          runId: "run-card",
          status: "ready",
          model: "m",
          digest: {
            asks: [],
            title: "Tab order, two rows",
            parts: [
              {
                kind: "result" as const,
                answers: null,
                topic: "Tab order",
                headline: "Both changes are in.",
                blocks: [],
                focus: null,
                facts: [],
                state: "done" as const,
                user_action: null,
              },
            ],
            blocks: [],
          },
        });
        yield* complete;
        const digest = yield* digestOf(infos);
        // His follow-up is his newest typed message, so the answer links to it.
        assert.deepStrictEqual(digest?.asks, [{ id: "U1", messageId: MessageId.make("m-typed") }]);
        assert.strictEqual(digest?.parts[0]?.answers, "U1");
        assert.deepStrictEqual(digest?.followUpOf, {
          runId: RunId.make("run-card"),
          title: "Tab order, two rows",
          headlines: ["Both changes are in."],
        });
        // The model sees the card as context, never as something to digest again.
        assert.include(prompts.find((entry) => entry.startsWith("You turn")) ?? "", "<earlier_card>Tab order, two rows\nBoth changes are in.</earlier_card>");
      }),
    asFollowUp("why?"),
  );
});

it.effect("a run his typed message did not start never closes a decision", () =>
  scenario(
    (decisionId) => Effect.succeed(answerWith({ item: decisionId, option: "Two rows" })),
    ({ infos, complete }) =>
      Effect.gen(function* () {
        yield* complete;
        assert.strictEqual((yield* decideOf(infos))?.state, "stored");
        assert.isFalse((yield* digestOf(infos))?.startedByHim);
      }),
    undefined,
    { startedBy: "m-handoff" },
  ),
);

it.effect("a digest the model leaves unreadable is stored failed and closes nothing", () =>
  scenario(
    () => Effect.succeed("I could not do that."),
    ({ infos, complete }) =>
      Effect.gen(function* () {
        yield* complete;
        const digest = yield* digestOf(infos);
        assert.deepStrictEqual([digest?.status, digest?.parts], ["failed", []]);
        assert.strictEqual((yield* decideOf(infos))?.state, "stored");
      }),
  ),
);

it.effect("a model that never answers fails the digest after 60 seconds", () =>
  scenario(
    () => Effect.never,
    ({ infos, complete }) =>
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(complete);
        yield* TestClock.adjust("30 seconds");
        assert.strictEqual((yield* digestOf(infos))?.status, "pending");
        yield* TestClock.adjust("31 seconds");
        yield* Fiber.join(fiber);
        assert.strictEqual((yield* digestOf(infos))?.status, "failed");
      }),
  ),
);

it.effect("a digest that never answers does not hold the next event of the stream", () =>
  scenario(
    () => Effect.never,
    ({ infos, handled, complete }) =>
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(handled.pipe(Effect.timeoutOption("1 second")));
        yield* TestClock.adjust("1 second");
        assert.isTrue(Option.isSome(yield* Fiber.join(fiber)));
        assert.strictEqual((yield* digestOf(infos))?.status, "pending");
        const rest = yield* Effect.forkChild(complete);
        yield* TestClock.adjust("61 seconds");
        yield* Fiber.join(rest);
        assert.strictEqual((yield* digestOf(infos))?.status, "failed");
      }),
  ),
);

const pend = (infos: InfoItems.InfoItems["Service"], runId: string) =>
  infos.beginDigest({
    threadId: thread,
    runId,
    endedAt: "2026-12-10T10:00:00.000Z",
    messageIds: [MessageId.make("m-reply")],
  });

it.effect("a digest left pending by a restart is made by the next sweep", () =>
  scenario(
    () => Effect.succeed(answerWith(null)),
    ({ infos, sweep }) =>
      Effect.gen(function* () {
        // The process died after the run's digest was begun: only the row is left.
        assert.isTrue(yield* pend(infos, run));
        assert.strictEqual((yield* digestOf(infos))?.status, "pending");
        yield* sweep;
        const digest = yield* digestOf(infos);
        assert.deepStrictEqual(
          [digest?.status, digest?.asks],
          ["ready", [{ id: "U1", messageId: "m-typed" }]],
        );
      }),
  ),
);

it.effect(
  "a pending digest of a run that is no longer the thread's latest is failed, not made",
  () =>
    scenario(
      () => Effect.succeed(answerWith(null)),
      ({ infos, sweep }) =>
        Effect.gen(function* () {
          assert.isTrue(yield* pend(infos, "run-older"));
          yield* sweep;
          assert.deepStrictEqual(
            [(yield* digestOf(infos))?.runId, (yield* digestOf(infos))?.status],
            ["run-older", "failed"],
          );
        }),
    ),
);

it.effect(
  "a digest skipped while the provider is paused stays pending and is made after the pause",
  () => {
    let signedIn = false;
    return scenario(
      () => (signedIn ? Effect.succeed(answerWith(null)) : Effect.fail(new SignedOut())),
      ({ infos, complete, sweep }) =>
        Effect.gen(function* () {
          // The first digest fails and pauses the provider for 5 minutes.
          yield* complete;
          assert.strictEqual((yield* digestOf(infos))?.status, "failed");
          latestRun.id = RunId.make("run-2");
          assert.isTrue(yield* pend(infos, "run-2"));
          signedIn = true;
          yield* sweep;
          assert.strictEqual((yield* digestOf(infos))?.status, "pending");
          yield* TestClock.adjust("6 minutes");
          yield* sweep;
          assert.strictEqual((yield* digestOf(infos))?.status, "ready");
        }),
      [...messages, replyOf("run-2", 200_000)],
    );
  },
);

it.effect("a provider without a light model never runs the digest on its heavy one", () => {
  let calls = 0;
  return scenario<void, InfoItems.InfoItemsStorageError>(
    () => Effect.sync(() => (calls += 1)).pipe(Effect.as(answerWith(null))),
    ({ infos, complete }) =>
      Effect.gen(function* () {
        yield* complete;
        assert.strictEqual(calls, 0);
        assert.strictEqual((yield* digestOf(infos))?.status, "failed");
      }),
    undefined,
    {
      settings: {
        providerInstances: { muse: { driver: "muse", enabled: true, config: {} } },
        textGenerationModelSelection: { instanceId: "muse", model: "muse-heavy" },
      } as never,
    },
  );
});

it.effect("an older run's digest, finishing later, never replaces a newer run's", () =>
  scenario(
    () => Effect.succeed(answerWith(null)),
    ({ infos, endRun }) =>
      Effect.gen(function* () {
        // The newer run's digest starts first; the older run's is only started after it.
        yield* endRun("run-new", 2_000_000);
        yield* endRun("run-old", 1_000_000);
        const digest = yield* digestOf(infos);
        assert.deepStrictEqual([digest?.runId, digest?.status], ["run-new", "ready"]);
      }),
    [...messages, replyOf("run-new", 300_000), replyOf("run-old", 250_000)],
  ),
);

// A run that failed has no reply to digest: its card says what happened, with no model call.
const failedRun = (
  status: "failed" | "interrupted",
  shell: Record<string, unknown>,
  expected: unknown,
) => {
  prompts.length = 0;
  return scenario(
    () => Effect.succeed(answerWith(null)),
    ({ infos, endRun }) =>
      Effect.gen(function* () {
        yield* endRun("run-failed", 400_000, status);
        const digest = yield* digestOf(infos);
        assert.deepStrictEqual(
          [digest?.status, digest?.runId, digest?.runFailure, digest?.parts],
          ["failed", "run-failed", expected, []],
        );
        assert.strictEqual(prompts.length, 0);
      }),
    undefined,
    { shell },
  );
};

it.effect("a run stopped by a usage limit is stored failed with its kind and the reset", () =>
  failedRun(
    "failed",
    {
      lastError: "You hit your limit",
      lastErrorClass: "usage_limit",
      usageLimitResetAt: "2026-12-10T20:00:00.000Z",
    },
    { kind: "usageLimit", resetsAt: "2026-12-10T20:00:00.000Z" },
  ),
);

it.effect("a run that failed on the provider is stored failed with the provider's message", () =>
  failedRun(
    "failed",
    { lastError: "Provider closed the connection", lastErrorClass: "transport_error" },
    { kind: "providerError", message: "Provider closed the connection" },
  ),
);

it.effect("an interrupted run is stored failed as interrupted", () =>
  failedRun("interrupted", {}, { kind: "interrupted" }),
);

it.effect("a short one-line reply is skipped, and the wire says so with its run", () => {
  prompts.length = 0;
  const short = messages.map((entry) =>
    entry.id === "m-reply" ? { ...entry, text: "Done." } : entry,
  );
  return scenario(
    () => Effect.succeed(answerWith(null)),
    ({ infos, complete }) =>
      Effect.gen(function* () {
        yield* complete;
        const live = yield* infos.listLive();
        const digest = live.digests?.find((entry) => entry.threadId === thread);
        assert.deepStrictEqual([digest?.status, digest?.runId], ["skipped", run]);
        assert.strictEqual(prompts.length, 0);
      }),
    short,
  );
});

it.effect("a thread he settled or snoozed is not digested", () => {
  let calls = 0;
  const generate = () => Effect.sync(() => (calls += 1)).pipe(Effect.as(answerWith(null)));
  return Effect.gen(function* () {
    for (const thread of [
      { settledOverride: "settled" },
      { snoozedUntil: at(10_000_000_000_000) },
    ]) {
      yield* scenario(
        generate,
        ({ infos, complete }) =>
          Effect.gen(function* () {
            yield* complete;
            // The card is told no digest is coming, never left waiting on one.
            const digest = yield* digestOf(infos);
            assert.deepStrictEqual(
              [digest?.status, digest?.runId, digest?.parts],
              ["skipped", run, []],
            );
          }),
        undefined,
        { thread },
      );
    }
    assert.strictEqual(calls, 0);
  });
});

it.effect(
  "a later turn's digest reads only that turn's text, with the earlier card as context",
  () => {
    prompts.length = 0;
    const second = [
      ...messages,
      {
        ...replyOf("run-2", 200_000),
        id: "m-second",
        text: "Second turn result.\n\nOnly this is new.",
      },
    ];
    return scenario(
      () => Effect.succeed(answerWith(null)),
      ({ infos, complete, endRun }) =>
        Effect.gen(function* () {
          yield* complete;
          yield* endRun("run-2", 2_000_000);
          const prompt = prompts.findLast((entry) => entry.startsWith("You turn")) ?? "";
          assert.include(prompt, "Only this is new.");
          // The first turn's text stays in the earlier talk; it is never a block again.
          assert.notMatch(prompt, /<B\d+ [^>]*>[^<]*The tab row moved into the list\./);
          // The first card's headline is carried as context, in its own tag, apart from the conversation.
          assert.include(prompt, "<earlier_card>Both changes are in.</earlier_card>");
          const digest = yield* digestOf(infos);
          assert.deepStrictEqual(
            [digest?.runId, digest?.messageIds],
            ["run-2", ["m-reply", "m-second"]],
          );
        }),
      second,
    );
  },
);

it.effect(
  "the input carries the session, his open requests, the earlier talk and when he last wrote",
  () => {
    prompts.length = 0;
    const earlierTalk = [
      { ...replyOf("run-0", 10_000), id: "m-old-agent", text: "Earlier agent text.\n\nWith more." },
      ...messages,
    ];
    return scenario(
      () => Effect.succeed(answerWith(null)),
      ({ complete, openRequest }) =>
        Effect.gen(function* () {
          yield* openRequest("cheap 2 TB NVMe for the NAS");
          yield* complete;
          const prompt = prompts.findLast((entry) => entry.startsWith("You turn")) ?? "";
          assert.include(prompt, '<session project="Darts shop" title="Slide log cleanup"/>');
          assert.match(
            prompt,
            /<his_request at="[^"]+">cheap 2 TB NVMe for the NAS<\/his_request>/,
          );
          assert.include(prompt, "<earlier>\nagent: Earlier agent text.");
          assert.include(prompt, "user: Two rows");
          // His typed message was at 60 s and the unread reply at 120 s.
          assert.include(prompt, '<last_seen minutes_before="1"/>');
        }),
      earlierTalk,
    );
  },
);

it.effect(
  "the breaker follows the seat that ran: another configured seat borrowing it stays paused",
  () => {
    let calls = 0;
    const claude = {
      instanceId: "claudeAgent",
      enabled: true,
      installed: true,
      driver: "claudeAgent",
    };
    return scenario<void, InfoItems.InfoItemsStorageError>(
      () => Effect.sync(() => (calls += 1)).pipe(Effect.andThen(Effect.fail(new SignedOut()))),
      ({ complete, endRun }) =>
        Effect.gen(function* () {
          // Muse has no light model: the digest runs on claude and fails, pausing claude.
          yield* complete;
          assert.strictEqual(calls, 1);
          // Another thread's turn on a different configured seat (Pi) would borrow claude too.
          const settings = yield* ServerSettings.ServerSettingsService;
          yield* settings
            .updateSettings({
              providerInstances: { pi: { driver: "pi", enabled: true, config: {} } },
              textGenerationModelSelection: { instanceId: "pi", model: "pi-heavy" },
            } as never)
            .pipe(Effect.orDie);
          yield* endRun("run-pi", 3_000_000);
          // Paused seat: no second call, whichever seat is configured.
          assert.strictEqual(calls, 1);
        }),
      [...messages, replyOf("run-pi", 250_000)],
      {
        providers: [
          {
            ...claude,
            status: "ready",
            auth: { status: "authenticated" },
            models: [],
            slashCommands: [],
            skills: [],
            version: null,
            checkedAt: "2026-12-10T07:59:00.000Z",
          },
        ],
        settings: {
          providerInstances: { muse: { driver: "muse", enabled: true, config: {} } },
          textGenerationModelSelection: { instanceId: "muse", model: "muse-heavy" },
        } as never,
      },
    );
  },
);

// The context gate: a digest is judged by two runs; flagged terms send it back once, then it is
// judged again, and what is still flagged is stored as contextMissing.
const questionWith = (ask: string, purpose: string | null = null) =>
  JSON.stringify({
    parts: [
      {
        kind: "question",
        answers: null,
        topic: "Mandate check",
        headline: "A choice is open.",
        blocks: ["B1"],
        focus: null,
        facts: [],
        state: "waiting_on_user",
        user_action: null,
        for: purpose,
        ask,
        options: [
          { label: "Yes", detail: null, recommended: true },
          { label: "No", detail: null, recommended: false },
        ],
      },
    ],
  });
const flags = (terms: ReadonlyArray<string>) =>
  JSON.stringify({ undefined: terms.map((term) => ({ term, why: "never stated", blocks: true })) });
const isJudge = (prompt: string) => prompt.startsWith("You check one card");
const gateCalls = () => ({
  digests: prompts.filter((entry) => entry.startsWith("You turn")).length,
  judges: prompts.filter(isJudge).length,
  regenerations: prompts.filter((entry) => entry.includes("<card_review>")).length,
});

it.effect(
  "a card that stays unclear after one regeneration is stored with its missing terms",
  () => {
    prompts.length = 0;
    return scenario(
      (_id, prompt) =>
        Effect.succeed(
          isJudge(prompt) ? flags(["your mandate"]) : questionWith("Widen your mandate?"),
        ),
      ({ infos, complete }) =>
        Effect.gen(function* () {
          yield* complete;
          const digest = yield* digestOf(infos);
          assert.deepStrictEqual(
            [digest?.status, digest?.contextMissing],
            ["ready", ["your mandate"]],
          );
          // One more digest with the terms named, and each judging twice: at most 2 judge calls a round.
          assert.deepStrictEqual(gateCalls(), { digests: 2, judges: 4, regenerations: 1 });
          const note = prompts.find((entry) => entry.includes("<card_review>")) ?? "";
          assert.include(note, '"your mandate"');
        }),
    );
  },
);

it.effect("a regeneration that says the term plainly stores no mark", () => {
  prompts.length = 0;
  return scenario(
    (_id, prompt) =>
      Effect.succeed(
        isJudge(prompt)
          ? prompt.includes("Widen your mandate?")
            ? flags(["your mandate"])
            : flags([])
          : prompt.includes("<card_review>")
            ? questionWith("Widen the rule that only PCIe 4.0 drives are bought?")
            : questionWith("Widen your mandate?"),
      ),
    ({ infos, complete }) =>
      Effect.gen(function* () {
        yield* complete;
        const digest = yield* digestOf(infos);
        assert.isUndefined(digest?.contextMissing);
        assert.include(digest?.parts[0]?.ask ?? "", "only PCIe 4.0 drives");
        assert.deepStrictEqual(gateCalls(), { digests: 2, judges: 4, regenerations: 1 });
      }),
  );
});

// A judge that flags the names a card uses which <known_names> does not list.
const NAMES_USED = ["Basement NAS", "Dealer"];
const nameJudge = (prompt: string) => {
  // The fixed head names the tag too, so the list is the one after it.
  const close = prompt.indexOf("</known_names>");
  const known = prompt.slice(prompt.lastIndexOf("<known_names>", close), close);
  const card = prompt.slice(close);
  return flags(NAMES_USED.filter((name) => card.includes(name) && !known.includes(name)));
};
const namingCard = (prompt: string, purpose = "To clear space on Basement NAS") =>
  isJudge(prompt) ? nameJudge(prompt) : questionWith("Move it?", purpose);

it.effect(
  "a card naming a linked environment's label is not flagged once it is a known name",
  () => {
    prompts.length = 0;
    return scenario<void, InfoItems.InfoItemsStorageError>(
      (_id, prompt) => Effect.succeed(namingCard(prompt)),
      ({ infos, complete }) =>
        Effect.gen(function* () {
          yield* complete;
          assert.isUndefined((yield* digestOf(infos))?.contextMissing);
          assert.deepStrictEqual(gateCalls(), { digests: 1, judges: 2, regenerations: 0 });
          const judged = prompts.find(isJudge) ?? "";
          assert.include(judged, "<known_names>Home server; Basement NAS</known_names>");
        }),
      undefined,
      { known: ["Home server", "Basement NAS"] },
    );
  },
);

it.effect("the same card is flagged when its label is not among the known names", () => {
  prompts.length = 0;
  return scenario<void, InfoItems.InfoItemsStorageError>(
    (_id, prompt) => Effect.succeed(namingCard(prompt)),
    ({ infos, complete }) =>
      Effect.gen(function* () {
        yield* complete;
        assert.deepStrictEqual((yield* digestOf(infos))?.contextMissing, ["Basement NAS"]);
      }),
    undefined,
    { known: ["Home server"] },
  );
});

it.effect("a card naming only a session title is still flagged: titles are not known names", () => {
  prompts.length = 0;
  return scenario<void, InfoItems.InfoItemsStorageError>(
    (_id, prompt) => Effect.succeed(namingCard(prompt, "To hand the order to Dealer")),
    ({ infos, complete }) =>
      Effect.gen(function* () {
        yield* complete;
        assert.deepStrictEqual((yield* digestOf(infos))?.contextMissing, ["Dealer"]);
        // The judge's list is the environment, project and provider names, never a session's title.
        const judged = prompts.find(isJudge) ?? "";
        assert.notInclude(judged, "<known_names>Dealer");
      }),
    undefined,
    { known: ["Home server", "Darts shop", "Claude"] },
  );
});

it.effect("a card that stands on its own is judged twice and never regenerated", () => {
  prompts.length = 0;
  return scenario(
    (_id, prompt) =>
      Effect.succeed(isJudge(prompt) ? flags([]) : questionWith("Close this thread?")),
    ({ infos, complete }) =>
      Effect.gen(function* () {
        yield* complete;
        assert.isUndefined((yield* digestOf(infos))?.contextMissing);
        assert.deepStrictEqual(gateCalls(), { digests: 1, judges: 2, regenerations: 0 });
      }),
  );
});

it.effect("the judge never runs for a digest that failed", () => {
  prompts.length = 0;
  return scenario(
    () => Effect.succeed("I could not do that."),
    ({ infos, complete }) =>
      Effect.gen(function* () {
        yield* complete;
        assert.strictEqual((yield* digestOf(infos))?.status, "failed");
        assert.deepStrictEqual(gateCalls(), { digests: 1, judges: 0, regenerations: 0 });
      }),
  );
});

it.effect("a failing provider fails the digest and does not pause the result check", () =>
  scenario(
    () => Effect.fail(new SignedOut()),
    ({ infos, complete }) =>
      Effect.gen(function* () {
        yield* complete;
        assert.strictEqual((yield* digestOf(infos))?.status, "failed");
        // The result check has its own breaker: a digest failure tells nobody the check paused.
        const live = yield* infos.listLive();
        assert.deepStrictEqual(
          live.items.filter((item) => item.key?.startsWith("check:") === true),
          [],
        );
      }),
  ),
);

// A busy thread: 100 agent messages after his last typed one push it out of a window that counts
// every role, but his own messages are read by their own filter.
const busy = [
  messages[1]!,
  ...Array.from({ length: 99 }, (_, index) =>
    message({
      id: `m-step-${index}`,
      runId: run,
      role: "assistant",
      createdBy: "agent",
      creationSource: "provider",
      text: `Step ${index} done.`,
      createdAt: at(100_000 + index * 1000),
    }),
  ),
  message({
    id: "m-reply",
    runId: run,
    role: "assistant",
    createdBy: "agent",
    creationSource: "provider",
    text: "Both applied.\n\nThe tab row moved into the list.",
    createdAt: at(300_000),
  }),
];

it.effect("his last typed message is read even with 100 agent messages after it", () =>
  scenario(
    () => Effect.succeed(answerWith(null)),
    ({ infos, complete }) =>
      Effect.gen(function* () {
        yield* complete;
        const digest = yield* digestOf(infos);
        assert.deepStrictEqual(
          [digest?.status, digest?.asks],
          ["ready", [{ id: "U1", messageId: "m-typed" }]],
        );
      }),
    busy,
  ),
);
