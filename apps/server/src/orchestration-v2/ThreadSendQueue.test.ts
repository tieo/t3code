import { backupDeliveryCommandId, encodeBackupMail } from "@t3tools/shared/backupMail";
import { assert, it } from "@effect/vitest";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BackupMail from "../peer/BackupMail.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import {
  descriptorOf,
  layerLinkingEnvironment,
  linkTo,
  servePeer,
} from "../peer/PeerLinks.testkit.ts";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventStore from "./EventStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import { Provider, Story, Thread } from "../../testkit/story/Story.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Runs here never reach a provider"),
} as ProviderAdapter.ProviderAdapter["Service"];
const configuredInbox = {
  environmentId: EnvironmentId.make("backup-host"),
  threadId: ThreadId.make("thread:send-queue:configured-backup-inbox"),
};
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = ThreadManagementService.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      layerDatabase,
      ProjectionStore.layer.pipe(
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provide(layerDatabase),
      ),
      EventStore.layer.pipe(Layer.provide(layerDatabase)),
      EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "thread-send-queue" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        {
          databaseLayer: layerDatabase,
          runEffectWorker: false,
          settings: { messageBackupInboxes: [configuredInbox] },
        },
      ),
    ),
  ),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
);

const projectId = ProjectId.make("project:send-queue");

const createThread = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId,
      title: threadId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
  });

/** A thread whose first message is running, so later queue sends wait behind it. */
const busyThread = (name: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make(`thread:send-queue:${name}`);
    yield* createThread(threadId);
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`first:${threadId}`),
      threadId,
      messageId: MessageId.make(`message:${threadId}:first`),
      text: "first",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const initial = yield* orchestrator.getThreadProjection(threadId);
    const run = initial.runs[0]!;
    const now = yield* DateTime.now;
    yield* projections.apply({
      id: EventId.make(`event:${threadId}:running`),
      type: "run.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "running", startedAt: now },
    });
    return threadId;
  });

const sendTo = (
  threadId: ThreadId,
  text: string,
  mode: "auto" | "queue" | "steer" | "restart",
  requestId = text,
) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    return yield* threads.sendToThread({
      projectId,
      commandId: CommandId.make(`send:${threadId}:${requestId}`),
      threadId,
      messageId: MessageId.make(`message:${threadId}:${requestId}`),
      text,
      attachments: [],
      mode,
      createdBy: "agent",
      creationSource: "mcp",
    });
  });

it.effect("a send behind three queued messages answers position 4 of 4", () =>
  Effect.gen(function* () {
    const threadId = yield* busyThread("fourth");
    const places: Array<readonly [number | null, number]> = [];
    for (const text of ["one", "two", "three", "four"]) {
      const sent = yield* sendTo(threadId, text, "queue");
      assert.equal(sent.delivery, "queued");
      places.push([sent.queuePosition, sent.queueLength]);
    }
    assert.deepEqual(places, [
      [1, 1],
      [2, 2],
      [3, 3],
      [4, 4],
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a retry under the same request id answers the same message and place", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = yield* busyThread("retry");
    yield* sendTo(threadId, "one", "queue");
    const first = yield* sendTo(threadId, "two", "queue", "request-1");
    yield* sendTo(threadId, "three", "queue");
    const retry = yield* sendTo(threadId, "two", "queue", "request-1");

    assert.equal(retry.message.id, first.message.id);
    assert.equal(retry.run.id, first.run.id);
    assert.equal(retry.queuePosition, 2);
    assert.equal(retry.queueLength, 3);
    const queued = (yield* orchestrator.getThreadProjection(threadId)).runs.filter(
      (run) => run.status === "queued",
    );
    assert.equal(queued.length, 3);
  }).pipe(Effect.provide(layerTest)),
);

const completeFirstRun = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const initial = yield* orchestrator.getThreadProjection(threadId);
    const run = initial.runs.toSorted((a, b) => a.ordinal - b.ordinal)[0]!;
    const now = yield* DateTime.now;
    yield* projections.apply({
      id: EventId.make(`event:${threadId}:completed`),
      type: "run.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "completed" as const, completedAt: now },
    });
  });

const runForText = (threadId: ThreadId, text: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projection = yield* orchestrator.getThreadProjection(threadId);
    const message = projection.messages.find((candidate) => candidate.text === text);
    return projection.runs.find((run) => run.id === message?.runId);
  });

it.effect("completing the active run starts the oldest queued send next", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = yield* busyThread("drain");
    yield* sendTo(threadId, "one", "queue");
    yield* sendTo(threadId, "two", "queue");
    yield* completeFirstRun(threadId);
    yield* orchestrator.resumeQueuedRuns;
    assert.notEqual((yield* runForText(threadId, "one"))?.status, "queued");
    assert.equal((yield* runForText(threadId, "two"))?.status, "queued");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a fresh send at an idle thread does not start past an older queued send", () =>
  Effect.gen(function* () {
    const threadId = yield* busyThread("overtake");
    yield* sendTo(threadId, "one", "queue");
    yield* completeFirstRun(threadId);
    const fresh = yield* sendTo(threadId, "fresh", "auto");
    assert.notEqual((yield* runForText(threadId, "one"))?.status, "queued");
    assert.equal(fresh.delivery, "queued");
    assert.equal((yield* runForText(threadId, "fresh"))?.status, "queued");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a send does not start past a queued job result still collecting", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = yield* busyThread("collecting");
    yield* completeFirstRun(threadId);
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`job-result:${threadId}`),
      threadId,
      messageId: MessageId.make("message:t3-job:t3job-0123456789ab"),
      text: "job output",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
      notification: {
        source: { kind: "command" },
        outcome: "completed",
        summary: "Background command completed",
        detail: "job output",
      },
    });
    const collecting = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
      (run) => run.status === "queued",
    );
    assert.isDefined(collecting);
    // The drain waits out the collecting window, so the queued job result is still
    // waiting when this send arrives at the idle thread.
    assert.isDefined(collecting?.collectsUntil);
    yield* sendTo(threadId, "one", "queue");
    assert.equal((yield* runForText(threadId, "one"))?.status, "queued");
    assert.equal((yield* runForText(threadId, "job output"))?.status, "queued");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a send in the completion capture window does not jump the queued send", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const threadId = yield* busyThread("capture-window");
    yield* sendTo(threadId, "one", "queue");
    yield* completeFirstRun(threadId);
    const before = yield* orchestrator.getThreadProjection(threadId);
    const first = before.runs.toSorted((a, b) => a.ordinal - b.ordinal)[0]!;
    const scopeId =
      before.nodes.find((node) => node.id === first.rootNodeId)?.checkpointScopeId ??
      CheckpointScopeId.make(`checkpoint-scope:${threadId}`);
    // The ended run's capture is still pending, as in the gap right after a turn ends:
    // command reads hold the run as waiting, so neither the drain nor this send starts.
    yield* outbox.enqueue([
      {
        id: `effect:checkpoint.capture:${first.id}`,
        commandId: CommandId.make(`command:effect:checkpoint.capture:${first.id}`),
        threadId,
        request: { type: "checkpoint.capture", runId: first.id, scopeId },
      },
    ]);
    yield* sendTo(threadId, "fresh", "auto");
    assert.equal((yield* runForText(threadId, "one"))?.status, "queued");
    assert.equal((yield* runForText(threadId, "fresh"))?.status, "queued");
    // The capture commits; the drain must take the older queued send first.
    const now = yield* DateTime.now;
    yield* projections.apply({
      id: EventId.make(`event:${threadId}:captured`),
      type: "run.updated",
      threadId,
      runId: first.id,
      occurredAt: now,
      payload: { ...first, checkpointId: CheckpointId.make(`checkpoint:${threadId}`) },
    });
    yield* orchestrator.resumeQueuedRuns;
    assert.notEqual((yield* runForText(threadId, "one"))?.status, "queued");
    assert.equal((yield* runForText(threadId, "fresh"))?.status, "queued");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("an unread steer requeues behind sends queued before it", () =>
  Effect.gen(function* () {
    const threadId = yield* busyThread("steer-order");
    yield* sendTo(threadId, "one", "queue");
    yield* sendTo(threadId, "two", "queue");
    yield* sendTo(threadId, "steer", "steer");
    yield* completeFirstRun(threadId);
    // The fresh send first places the ended run's unread steer, then starts the queue:
    // the sends queued before the steer was sent must go first.
    yield* sendTo(threadId, "fresh", "auto");
    assert.notEqual((yield* runForText(threadId, "one"))?.status, "queued");
    assert.equal((yield* runForText(threadId, "two"))?.status, "queued");
    assert.equal((yield* runForText(threadId, "steer"))?.status, "queued");
    assert.equal((yield* runForText(threadId, "fresh"))?.status, "queued");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a send that starts the thread's turn answers no position", () =>
  Effect.gen(function* () {
    const idle = ThreadId.make("thread:send-queue:idle");
    yield* createThread(idle);
    const started = yield* sendTo(idle, "go", "auto");
    assert.equal(started.delivery, "started");
    assert.deepEqual([started.queuePosition, started.queueLength], [null, 0]);
  }).pipe(Effect.provide(layerTest)),
);

// state:svc.lifecycle=running,restart-mid-action
it.effect("queues automatic agent sends behind an aged restart hold", () => {
  const t1 = Thread.ref("restart-queued");
  return Story.make({
    name: "restart-queue-fairness",
    continueThreadsAfterServerUpdate: true,
  })(
    Story.runningTurn(t1, "first task"),
    Story.when(Thread.queue(t1, "queued follow-up")),
    Story.runs(t1, ["running", "queued"]),

    Story.reconcile("startup"),
    Story.turnStarts(t1),
    Story.projection(t1, (p) => {
      const queued = p.runs.find((r) => r.status === "queued");
      assert.isDefined(queued);
      assert.equal(queued.queueHoldReason, "restart");
    }),
    Story.advance("5 minutes"),
    Story.when(
      Thread.send(t1, "late ping", {
        createdBy: "agent",
        creationSource: "mcp",
        deliveryIntent: "auto",
      }),
    ),
    Story.runs(t1, ["cancelled", "queued:held", "running", "queued:held"]),
    Story.emit(Provider.turnCompleted(t1)),
    Story.turnStarts(t1, "queued follow-up"),
    Story.emit(Provider.turnCompleted(t1)),
    Story.turnStarts(t1, /late ping/),
    Story.emit(Provider.turnCompleted(t1)),
    Story.runs(t1, ["cancelled", "completed", "completed", "completed"]),
  );
});

// state:svc.lifecycle=running,restart-mid-action
it.effect("drains restart holds in order when the completion listener missed the end", () =>
  Effect.gen(function* () {
    const threadId = yield* busyThread("restart-drain");
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const first = yield* sendTo(threadId, "first waiting", "queue");
    const second = yield* sendTo(threadId, "second waiting", "queue");
    const now = yield* DateTime.now;
    const active = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    for (const run of [first.run, second.run]) {
      yield* store.apply({
        id: EventId.make(`held:${run.id}`),
        type: "run.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...run, queueHeld: true, queueHoldReason: "restart", queueHeldAt: now },
      });
    }
    yield* orchestrator.startQueuedRuns(threadId);
    assert.equal((yield* store.getHeldQueuedRuns(threadId)).length, 2);
    yield* store.apply({
      id: EventId.make(`ended:${active.id}`),
      type: "run.updated",
      threadId,
      runId: active.id,
      occurredAt: now,
      payload: { ...active, status: "completed", completedAt: now },
    });
    yield* orchestrator.startQueuedRuns(threadId);
    assert.isEmpty(yield* store.getHeldQueuedRuns(threadId));
    const { runs } = yield* orchestrator.getThreadProjection(threadId);
    assert.equal(runs.find((run) => run.id === first.run.id)?.status, "starting");
    assert.equal(runs.find((run) => run.id === second.run.id)?.status, "queued");
  }).pipe(Effect.provide(layerTest)),
);

// state:agent.session=idle,running
it.effect(
  "hold_in_queue stores backup mail held on an idle thread without starting a turn and cancels cleanly",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("thread:send-queue:backup-inbox");
      yield* createThread(threadId);
      const now = yield* DateTime.now;
      yield* orchestrator.dispatch({
        type: "thread.snooze",
        commandId: CommandId.make(`snooze:${threadId}`),
        threadId,
        snoozedUntil: DateTime.formatIso(DateTime.add(now, { hours: 24 })),
        snoozeReason: "Standing backup inbox",
      });
      const messageId = MessageId.make(`message:${threadId}:held-1`);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`hold:${threadId}:1`),
        threadId,
        messageId,
        text: "Held mail for the linked thread",
        attachments: [],
        dispatchMode: { type: "hold_in_queue", reason: "backup" },
        createdBy: "user",
        creationSource: "web",
      });

      const afterHold = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(afterHold.runs.length, 1);
      const heldRun = afterHold.runs[0]!;
      assert.equal(heldRun.status, "queued");
      assert.equal(heldRun.queueHeld, true);
      assert.equal(heldRun.queueHoldReason, "backup");
      assert.equal(heldRun.userMessageId, messageId);
      assert.isNotNull(afterHold.thread.snoozedUntil);

      // Automatic queue sweeps must never start held backup mail.
      yield* orchestrator.resumeQueuedRuns;
      yield* orchestrator.startQueuedRuns(threadId);
      const afterSweep = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(afterSweep.runs[0]?.status, "queued");
      assert.equal(afterSweep.runs[0]?.queueHoldReason, "backup");

      const archive = (attempt: string) =>
        orchestrator.dispatch({
          type: "thread.archive",
          commandId: CommandId.make(`archive:${threadId}:${attempt}`),
          threadId,
        });
      const heldRefusal = yield* Effect.flip(archive("held"));
      assert.include(String(heldRefusal.cause), "outstanding backup messages");
      const afterRefusal = yield* orchestrator.getThreadProjection(threadId);
      assert.isNull(afterRefusal.thread.archivedAt);
      assert.equal(afterRefusal.runs[0]?.status, "queued");

      // Forwarding to the intended thread cancels the held copy cleanly.
      yield* orchestrator.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make(`cancel:${threadId}:1`),
        threadId,
        runId: heldRun.id,
      });
      const afterCancel = yield* orchestrator.getThreadProjection(threadId);
      assert.isEmpty(afterCancel.runs.filter((run) => run.status === "queued"));
      yield* createThread(configuredInbox.threadId);
      const configuredRefusal = yield* Effect.flip(
        orchestrator.dispatch({
          type: "thread.archive",
          commandId: CommandId.make("archive:configured-backup-inbox"),
          threadId: configuredInbox.threadId,
        }),
      );
      assert.include(String(configuredRefusal.cause), "configured backup inbox");
      assert.isNull(
        (yield* orchestrator.getThreadProjection(configuredInbox.threadId)).thread.archivedAt,
      );
      yield* archive("ordinary");
      assert.isNotNull((yield* orchestrator.getThreadProjection(threadId)).thread.archivedAt);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a returning composer and backup peer share exactly one destination receipt", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = yield* busyThread("backup-delivery");
    const ref = { threadId, environmentId: EnvironmentId.make("destination") };
    const messageId = MessageId.make("1b03c301-bc89-4162-a506-794d7359d215");
    const prompt = "Keep the exact text.\n\nEven across paragraphs.";
    const recipient = descriptorOf(ref.environmentId, "Recipient");
    const sender = descriptorOf("sending-backup", "Backup");
    const inboxThreadId = ThreadId.make("fixture:inbox");
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const allowInbox = yield* Ref.make(false);
    const peerSettings = Layer.effect(
      ServerSettings.ServerSettingsService,
      Effect.gen(function* () {
        const settings = yield* ServerSettings.ServerSettingsService;
        return {
          ...settings,
          getSettings: Effect.gen(function* () {
            const current = yield* settings.getSettings;
            return (yield* Ref.get(allowInbox))
              ? {
                  ...current,
                  messageBackupInboxes: [
                    { environmentId: sender.environmentId, threadId: inboxThreadId },
                  ],
                }
              : current;
          }),
        };
      }),
    );
    const peer = yield* servePeer(
      recipient,
      Layer.empty,
      BackupMail.routeLayer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(ThreadManagementService.ThreadManagementService, threads),
            peerSettings,
          ),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const links = yield* PeerLinks.PeerLinks;
      yield* linkTo(links, peer, "full-access");
      const target = yield* links.resolve(ref.environmentId);
      const envelope = encodeBackupMail(ref, prompt, "queue");
      const send = BackupMail.sendBackupMail(target, { inboxThreadId, messageId, envelope });

      assert.equal((yield* send).status, 403);
      yield* Ref.set(allowInbox, true);
      // The backup server delivers without the composer. Retrying simulates a lost receipt.
      const first = yield* send;
      assert.equal(first.status, 204, yield* first.text);
      const [retried, composer] = yield* Effect.all(
        [
          send,
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: backupDeliveryCommandId(ref, messageId),
            threadId,
            messageId,
            text: prompt,
            attachments: [],
            createdBy: "user",
            creationSource: "web",
            dispatchMode: { type: "queue_after_active" },
          }),
        ],
        { concurrency: "unbounded" },
      );
      assert.equal(retried.status, 204);
      assert.isTrue(composer.replayed === true);
    }).pipe(Effect.provide(Layer.merge(layerLinkingEnvironment(sender), FetchHttpClient.layer)));
    const { runs, messages } = yield* orchestrator.getThreadProjection(threadId);
    assert.lengthOf(
      runs.filter((run) => run.userMessageId === messageId),
      1,
    );
    const received = messages.filter((message) => message.id === messageId);
    assert.lengthOf(received, 1);
    assert.equal(received[0]?.text, prompt);
    assert.equal(received[0]?.createdBy, "user");
  }).pipe(Effect.provide(Layer.merge(layerTest, NodeHttpServer.layerTest))),
);
