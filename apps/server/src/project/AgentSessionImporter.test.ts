import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { AgentSessionSource, AgentSessionImportInput } from "@t3tools/contracts/agentSessions";
import type { ApplicationStoredEvent } from "@t3tools/contracts/applicationEvent";
import { EventId, ProjectId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerSettingsError } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as ServerConfig from "../config.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import * as TurnItemPositionStore from "../orchestration-v2/TurnItemPositionStore.ts";
import { CLAUDE_MODEL_SELECTION, CODEX_MODEL_SELECTION } from "../../testkit/fixtures/shared.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ProviderSessionRuntime from "../persistence/ProviderSessionRuntime.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ImportedHistory from "../orchestration-v2/importedHistory.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as AgentSessionImporter from "./AgentSessionImporter.ts";
import * as AgentSessionScanner from "./AgentSessionScanner.ts";
import * as ProjectEnrichmentService from "./ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "./ProjectFaviconResolver.ts";
import * as ProjectService from "./ProjectService.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "./T3ProjectFileLoader.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as Requests from "../agenda/Requests.ts";

const projectId = ProjectId.make("agent-session-import-project");
const timestamp = "2026-09-01T10:00:00.000Z";
const now = DateTime.makeUnsafe(timestamp);
// Keeps the host's own Paseo agents out of every import a test runs.
const NO_PASEO_HOME = "/nonexistent/t3code-test-paseo";
const stores = Layer.mergeAll(
  EventStore.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));
const persistence = Layer.mergeAll(
  stores,
  EventSink.layer.pipe(Layer.provide(stores)),
  ProviderSessionRuntime.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
  IdAllocator.layer,
  ProjectionMaintenance.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
).pipe(Layer.provideMerge(NodeCrypto.layerSecureRandom));

function candidate(
  modelSelection: typeof CODEX_MODEL_SELECTION,
  providerSessionId: string,
  provider: AgentSessionSource = "codex",
) {
  const providerInstanceId = modelSelection.instanceId;
  return {
    _tag: "Importable" as const,
    source: {
      provider,
      providerInstanceId,
      providerSessionId,
      filePath: `/tmp/${providerInstanceId}/${providerSessionId}.jsonl`,
      size: 100,
      mtimeMs: 2,
      device: 3,
      inode: 4,
      birthtimeMs: 1,
    },
    thread: {
      source: provider,
      providerInstanceId,
      providerSessionId,
      title: "Imported thread",
      model: modelSelection.model,
      createdAt: timestamp,
      updatedAt: timestamp,
      omittedMessageCount: 0,
      typedMessageCount: 1,
      firstTypedMessage: "Fix it" as string | null,
      messages: [
        { role: "user" as const, text: "Fix it", createdAt: timestamp },
        { role: "assistant" as const, text: "Fixed", createdAt: timestamp },
      ],
    },
    worktree: null as { path: string; branch: string | null } | null,
    windowsCwd: false as boolean,
  } satisfies AgentSessionScanner.AgentSessionRecentThread;
}

const PI_MODEL_SELECTION = { instanceId: ProviderInstanceId.make("pi"), model: "default" };

// Pi threads are owned by their session file path, not the session UUID.
const nativeId = ({ source }: ReturnType<typeof candidate>) =>
  source.provider === "pi" ? source.filePath : source.providerSessionId;

function importId(source: ReturnType<typeof candidate>) {
  return ThreadId.make(
    `import:${source.source.providerInstanceId}:${source.source.providerSessionId}`,
  );
}

const seedOwner = Effect.fn(function* (
  source: ReturnType<typeof candidate>,
  lifecycle: "active" | "archived" | "deleted" = "active",
) {
  const sink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const { providerInstanceId, providerSessionId, provider } = source.source;
  const nativeThreadId = nativeId(source);
  const threadId = ThreadId.make(`owner:${providerInstanceId}:${providerSessionId}`);
  const driver = ProviderDriverKind.make(provider);
  const providerThread: OrchestrationV2ProviderThread = {
    id: ids.derive.providerThread({ driver, nativeThreadId }),
    driver,
    providerInstanceId,
    providerSessionId: null,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: { driver, nativeId: nativeThreadId, strength: "strong" },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: 1,
    lastRunOrdinal: 1,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  };
  const thread: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId,
    title: "Native thread",
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: source.thread.model },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: providerThread.id,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: lifecycle === "archived" ? now : null,
    deletedAt: lifecycle === "deleted" ? now : null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
  };
  yield* sink.write({
    events: [
      {
        id: EventId.make(`${threadId}:created`),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: thread,
      },
      {
        id: EventId.make(`${threadId}:provider`),
        type: "provider-thread.updated",
        threadId,
        occurredAt: now,
        payload: providerThread,
      },
    ],
  });
  return threadId;
});

const makeSnapshotRuntime = (
  input: ProviderAdapter.ProviderAdapterOpenSessionInput,
  readThreadSnapshot: ProviderAdapter.ProviderAdapterSessionRuntime["readThreadSnapshot"],
  canReadThreadSnapshot = true,
): ProviderAdapter.ProviderAdapterSessionRuntime => ({
  instanceId: CODEX_MODEL_SELECTION.instanceId,
  driver: ProviderDriverKind.make("codex"),
  providerSessionId: input.providerSessionId,
  providerSession: {
    id: input.providerSessionId,
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: CODEX_MODEL_SELECTION.instanceId,
    status: "ready",
    cwd: input.runtimePolicy.cwd ?? "/workspace/project",
    model: CODEX_MODEL_SELECTION.model,
    capabilities: {
      ...CodexProviderCapabilities,
      threads: { ...CodexProviderCapabilities.threads, canReadThreadSnapshot },
    },
    createdAt: now,
    updatedAt: now,
    lastError: null,
  },
  events: Stream.empty,
  ensureThread: () => Effect.die("unused in AgentSessionImporter tests"),
  resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
  startTurn: () => Effect.die("unused in AgentSessionImporter tests"),
  steerTurn: () => Effect.die("unused in AgentSessionImporter tests"),
  interruptTurn: () => Effect.die("unused in AgentSessionImporter tests"),
  respondToRuntimeRequest: () => Effect.die("unused in AgentSessionImporter tests"),
  readThreadSnapshot,
  rollbackThread: () => Effect.die("unused in AgentSessionImporter tests"),
  forkThread: () => Effect.die("unused in AgentSessionImporter tests"),
});

const makeSnapshotAdapter = (
  openSession: ProviderAdapter.ProviderAdapter["Service"]["openSession"],
): ProviderAdapter.ProviderAdapter["Service"] => ({
  instanceId: CODEX_MODEL_SELECTION.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession,
});

const makeImporter = Effect.fn(function* (
  candidates:
    | ReadonlyArray<AgentSessionScanner.AgentSessionRecentThread>
    | ((folder: string) => ReadonlyArray<AgentSessionScanner.AgentSessionRecentThread>),
  beforeTransaction: Effect.Effect<void> = Effect.void,
  getAdapter?: ProviderAdapterRegistry.ProviderAdapterRegistryV2Shape["get"],
  threadCommands?: ThreadCommandExecutor.ThreadCommandExecutor["Service"],
  settings: Layer.Layer<
    ServerSettings.ServerSettingsService,
    ServerSettingsError
  > = ServerSettings.layerTest(),
) {
  const sql = yield* SqlClient.SqlClient;
  const events = yield* EventStore.EventStoreV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const published: Array<ApplicationStoredEvent> = [];
  let interceptTransactions = false;
  const layerDatabase = Layer.succeed(SqlClient.SqlClient, sql);
  const layerNode = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const layerWorkspacePaths = WorkspacePaths.layer.pipe(Layer.provide(NodeServices.layer));
  const layerConfig = ServerConfig.layerTest("/workspace/project", {
    prefix: "t3-agent-importer-",
  }).pipe(Layer.provide(layerNode));
  const layerProjectStore = ProjectStore.layer.pipe(Layer.provide(layerDatabase));
  const layerSeedProject = Layer.effectDiscard(
    Effect.gen(function* () {
      const store = yield* ProjectStore.ProjectStoreV2;
      yield* store.apply({
        type: "project.created",
        eventId: EventId.make(`seed:project:${projectId}`),
        sequence: 1,
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: timestamp,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        payload: {
          projectId,
          title: "Project",
          workspaceRoot: "/workspace/project",
          defaultModelSelection: null,
          scripts: [],
          createdAt: timestamp,
          updatedAt: timestamp,
        },
      });
    }),
  ).pipe(Layer.provide(layerProjectStore));
  const baseSinkLayer = Layer.fresh(EventSink.layerFromStores).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerDatabase,
        layerProjectStore,
        CommandReceiptStore.layer.pipe(
          Layer.provide(NodeCrypto.layerDigest),
          Layer.provide(layerDatabase),
        ),
        EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
        TurnItemPositionStore.layer.pipe(Layer.provide(layerDatabase)),
        ThreadViewers.layer,
        Layer.succeed(ProjectionStore.ProjectionStoreV2, projections),
        Layer.succeed(EventStore.EventStoreV2, {
          ...events,
          publishCommitted: (batch) =>
            events.publishCommitted(batch).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  published.push(...batch);
                }),
              ),
            ),
        }),
      ),
    ),
  );
  const sinkLayer = Layer.effect(
    EventSink.EventSinkV2,
    Effect.map(EventSink.EventSinkV2, (sink) => ({
      ...sink,
      write: (input) =>
        interceptTransactions
          ? beforeTransaction.pipe(Effect.andThen(sink.write(input)))
          : sink.write(input),
    })),
  ).pipe(Layer.provide(baseSinkLayer));
  const layerProjectService = ProjectService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerProjectStore,
        layerSeedProject,
        Layer.succeed(ProjectionStore.ProjectionStoreV2, projections),
        baseSinkLayer,
        Layer.succeed(IdAllocator.IdAllocatorV2, yield* IdAllocator.IdAllocatorV2),
        LegacyV1ThreadImporter.layer.pipe(Layer.provide(baseSinkLayer)),
        layerConfig,
        settings,
        ProjectEnrichmentService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
                resolve: () => Effect.succeed(null),
              }),
              ProjectFaviconResolver.layer.pipe(
                Layer.provide(
                  Layer.mergeAll(
                    layerWorkspacePaths,
                    T3ProjectFileLoader.layer.pipe(Layer.provide(NodeServices.layer)),
                    NodeServices.layer,
                  ),
                ),
              ),
            ),
          ),
        ),
      ).pipe(
        Layer.provideMerge(layerDatabase),
        Layer.provideMerge(layerWorkspacePaths),
        Layer.provideMerge(layerNode),
      ),
    ),
  );
  const layerAdapterRegistry =
    getAdapter === undefined
      ? ProviderAdapterRegistry.layerFromAdapters([])
      : Layer.succeed(
          ProviderAdapterRegistry.ProviderAdapterRegistryV2,
          ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
            get: getAdapter,
            list: () => Effect.succeed([]),
          }),
        );
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "agent-session-importer" },
    layerAdapterRegistry,
    { databaseLayer: layerDatabase, runEffectWorker: false },
  );
  const context = yield* Layer.build(
    AgentSessionImporter.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          layerOrchestrator,
          layerProjectService,
          layerAdapterRegistry,
          NodeServices.layer,
          sinkLayer,
          settings,
          Layer.succeed(IdAllocator.IdAllocatorV2, yield* IdAllocator.IdAllocatorV2),
          Layer.succeed(
            ProjectionMaintenance.ProjectionMaintenanceV2,
            yield* ProjectionMaintenance.ProjectionMaintenanceV2,
          ),
          Layer.succeed(
            ProviderSessionRuntime.ProviderSessionRuntimeRepository,
            yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository,
          ),
          Layer.succeed(
            AgentSessionScanner.AgentSessionScanner,
            AgentSessionScanner.AgentSessionScanner.of({
              scan: Effect.die("unused in AgentSessionImporter tests"),
              recentThreads: (folder) =>
                Stream.fromIterable(
                  typeof candidates === "function" ? candidates(folder) : candidates,
                ),
            }),
          ),
          Layer.succeed(
            ThreadCommandExecutor.ThreadCommandExecutor,
            threadCommands ?? (yield* ThreadCommandExecutor.make),
          ),
        ),
      ),
    ),
  );
  interceptTransactions = true;
  const importer = Context.get(context, AgentSessionImporter.AgentSessionImporter);
  const runWith = (
    input: Omit<AgentSessionImportInput, "projectId">,
    paseoHome: string = NO_PASEO_HOME,
  ) =>
    importer
      .importRecentAgentThreads({ projectId, ...input })
      .pipe(Effect.provideService(HostProcess.Environment, { PASEO_HOME: paseoHome }));
  return {
    run: runWith({}),
    runWith,
    importNativeHistory: importer.importNativeHistory,
    published,
  };
});

const runtimeOf = Effect.fn(function* (threadId: ThreadId) {
  const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
  return (yield* runtimes.list()).find((runtime) => runtime.threadId === threadId);
});

it.effect(
  "ignores owned sessions, including archived and deleted threads and other instances, but imports unowned sessions",
  () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const events = yield* EventStore.EventStoreV2;
      const active = candidate(CODEX_MODEL_SELECTION, "active");
      const archived = candidate(
        CLAUDE_MODEL_SELECTION,
        "020e7f00-dce6-406b-8ec6-ed90498945d6",
        "claudeAgent",
      );
      const deleted = candidate(CODEX_MODEL_SELECTION, "deleted");
      const ownedPi = candidate(PI_MODEL_SELECTION, "owned-pi", "pi");
      const owners = [
        yield* seedOwner(active),
        yield* seedOwner(archived, "archived"),
        yield* seedOwner(deleted, "deleted"),
        yield* seedOwner(ownedPi),
      ];
      const before = yield* Effect.forEach(owners, (id) =>
        projections.getThreadRecords(id, ["providerThreads"]),
      );
      const otherInstance = candidate(
        { ...CLAUDE_MODEL_SELECTION, instanceId: ProviderInstanceId.make("claude-other") },
        archived.source.providerSessionId,
        "claudeAgent",
      );
      const unowned = candidate(CODEX_MODEL_SELECTION, "unowned");
      unowned.thread.omittedMessageCount = 1;
      unowned.worktree = { path: "/workspace/project/.claude/worktrees/feat ", branch: "feat" };
      const unownedPi = candidate(PI_MODEL_SELECTION, "unowned-pi", "pi");
      const importer = yield* makeImporter([
        active,
        archived,
        deleted,
        ownedPi,
        otherInstance,
        unowned,
        unownedPi,
      ]);

      expect(yield* importer.run).toEqual({ importedCount: 2, skippedCount: 0 });
      for (const source of [active, archived, deleted, ownedPi, otherInstance]) {
        const threadId = importId(source);
        expect(yield* Effect.option(projections.getThread(threadId))).toEqual(Option.none());
        expect(yield* events.read({ threadId }).pipe(Stream.runCollect)).toEqual([]);
        expect(yield* runtimeOf(threadId)).toBeUndefined();
      }
      expect(
        yield* Effect.forEach(owners, (id) =>
          projections.getThreadRecords(id, ["providerThreads"]),
        ),
      ).toEqual(before);
      expect(
        new Set(
          importer.published.flatMap((stored) =>
            "event" in stored ? [stored.event.threadId] : [],
          ),
        ),
      ).toEqual(new Set([importId(unowned), importId(unownedPi)]));
      for (const source of [unowned, unownedPi]) {
        const threadId = importId(source);
        const records = yield* projections.getThreadRecords(threadId, [
          "messages",
          "turnItems",
          "providerThreads",
        ]);
        expect(records.messages.map((message) => message.text)).toEqual(["Fix it", "Fixed"]);
        const notices = records.turnItems.filter((item) => item.type === "system_notice");
        if (source === unowned) {
          expect(records.turnItems[0]).toBe(notices[0]);
          expect(notices).toMatchObject([
            {
              ordinal: 1,
              runId: null,
              message: expect.stringContaining("1 earlier message was not imported"),
            },
          ]);
        } else {
          expect(notices).toEqual([]);
        }
        expect(records.thread.historyOrigin).toBe("v1_import");
        expect(records.thread.settledOverride).toBe("settled");
        expect(records.thread.worktreePath).toBe(source.worktree?.path ?? null);
        expect(records.thread.branch).toBe(source.worktree?.branch ?? null);
        expect(records.thread.activeProviderThreadId).toBe(records.providerThreads[0]?.id);
        expect(records.providerThreads[0]?.nativeThreadRef?.nativeId).toBe(nativeId(source));
        expect(yield* runtimeOf(threadId)).toMatchObject({
          providerInstanceId: source.source.providerInstanceId,
          resumeCursor:
            source.source.provider === "claudeAgent"
              ? { threadId, resume: source.source.providerSessionId }
              : { threadId: nativeId(source) },
          runtimePayload: {
            cwd: source.worktree?.path ?? "/workspace/project",
            importedTranscripts: [source.source],
          },
        });
      }
    }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect(
  "retries failed commits and runtime persistence without replaying committed history",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const events = yield* EventStore.EventStoreV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
      const source = candidate(CODEX_MODEL_SELECTION, "retry");
      const threadId = importId(source);
      const importer = yield* makeImporter([source]);
      yield* sql`CREATE TEMP TRIGGER fail_import BEFORE INSERT ON orchestration_events WHEN NEW.event_type = 'message.updated' BEGIN SELECT RAISE(ABORT, 'test publication failure'); END`;
      expect(yield* importer.run).toEqual({ importedCount: 0, skippedCount: 1 });
      expect(yield* events.read({ threadId }).pipe(Stream.runCollect)).toEqual([]);
      expect(yield* Effect.option(projections.getThread(threadId))).toEqual(Option.none());
      expect(yield* runtimes.list()).toEqual([]);
      expect(importer.published).toEqual([]);
      yield* sql`DROP TRIGGER fail_import`;

      yield* sql`CREATE TEMP TRIGGER fail_runtime BEFORE INSERT ON provider_session_runtime BEGIN SELECT RAISE(ABORT, 'test runtime failure'); END`;
      expect(yield* importer.run).toEqual({ importedCount: 0, skippedCount: 1 });
      const committed = yield* events.read({ threadId }).pipe(Stream.runCollect);
      expect(committed).toHaveLength(6);
      expect(importer.published).toHaveLength(6);
      expect(yield* runtimes.list()).toEqual([]);
      yield* sql`DROP TRIGGER fail_runtime`;

      expect(yield* importer.run).toEqual({ importedCount: 0, skippedCount: 0 });
      expect(yield* importer.run).toEqual({ importedCount: 0, skippedCount: 0 });
      expect(yield* events.read({ threadId }).pipe(Stream.runCollect)).toEqual(committed);
      expect(importer.published).toHaveLength(6);
      expect(
        (yield* projections.getThreadRecords(threadId, ["messages"])).messages.map(
          (message) => message.text,
        ),
      ).toEqual(["Fix it", "Fixed"]);
      expect(yield* runtimeOf(threadId)).toMatchObject({
        providerInstanceId: source.source.providerInstanceId,
        resumeCursor: { threadId: source.source.providerSessionId },
        runtimePayload: { importedTranscripts: [source.source] },
      });
    }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("counts only new threads when re-importing cached and recovered transcripts", () =>
  Effect.gen(function* () {
    const events = yield* EventStore.EventStoreV2;
    const cached = candidate(
      CLAUDE_MODEL_SELECTION,
      "020e7f00-dce6-406b-8ec6-ed90498945d6",
      "claudeAgent",
    );
    const recovered = candidate(CODEX_MODEL_SELECTION, "recovered");
    const initial = yield* makeImporter([cached, recovered]);
    expect(yield* initial.run).toEqual({ importedCount: 2, skippedCount: 0 });
    const before = yield* events.read({ threadId: importId(recovered) }).pipe(Stream.runCollect);
    // The file changed on disk but still holds the imported messages.
    recovered.source.size += 100;
    recovered.source.mtimeMs += 1;
    const duplicate = { ...recovered.source, filePath: "/tmp/duplicate.jsonl" };
    const fresh = candidate(CODEX_MODEL_SELECTION, "fresh");
    const repeated = yield* makeImporter([
      { _tag: "AlreadyImported", source: cached.source },
      recovered,
      { _tag: "Duplicate", source: duplicate },
      fresh,
      { _tag: "Skipped", reason: "limit" },
    ]);

    expect(yield* repeated.run).toEqual({ importedCount: 1, skippedCount: 1 });
    expect(yield* events.read({ threadId: importId(recovered) }).pipe(Stream.runCollect)).toEqual(
      before,
    );
    expect(
      new Set(
        repeated.published.flatMap((stored) => ("event" in stored ? [stored.event.threadId] : [])),
      ),
    ).toEqual(new Set([importId(fresh)]));
    expect(yield* runtimeOf(importId(recovered))).toMatchObject({
      runtimePayload: { importedTranscripts: [recovered.source, duplicate] },
    });
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect(
  "--top imports the conversations the person typed most in, the more recent on a tie",
  () =>
    Effect.gen(function* () {
      const conversation = (id: string, typedMessageCount: number, updatedAt: string) => {
        const scanned = candidate(CODEX_MODEL_SELECTION, id);
        scanned.thread.typedMessageCount = typedMessageCount;
        scanned.thread.firstTypedMessage = `Request ${id}`;
        scanned.thread.updatedAt = updatedAt;
        return scanned;
      };
      const few = conversation("few", 2, "2026-09-03T10:00:00.000Z");
      const older = conversation("older", 7, "2026-08-01T10:00:00.000Z");
      const most = conversation("most", 7, "2026-08-20T10:00:00.000Z");
      const importer = yield* makeImporter([few, older, most]);

      expect(yield* importer.runWith({ top: 2, dryRun: true })).toEqual({
        importedCount: 2,
        skippedCount: 0,
        ranked: [
          {
            folder: "/workspace/project",
            typedMessageCount: 7,
            lastActiveAt: "2026-08-20T10:00:00.000Z",
            firstTypedMessage: "Request most",
          },
          {
            folder: "/workspace/project",
            typedMessageCount: 7,
            lastActiveAt: "2026-08-01T10:00:00.000Z",
            firstTypedMessage: "Request older",
          },
        ],
      });
      expect(yield* importer.runWith({ top: 1 })).toMatchObject({ importedCount: 1 });
      expect(
        new Set(
          importer.published.flatMap((stored) =>
            "event" in stored ? [stored.event.threadId] : [],
          ),
        ),
      ).toEqual(new Set([importId(most)]));
      // The person picked it to work in, so it arrives with the active threads.
      expect(
        (yield* (yield* ProjectionStore.ProjectionStoreV2).getThread(importId(most)))
          .settledOverride,
      ).toBeNull();

      // The project holds its one conversation, so asking again imports none.
      const again = yield* makeImporter([
        few,
        older,
        { _tag: "AlreadyImported", source: most.source },
      ]);
      expect(yield* again.runWith({ top: 1 })).toEqual({
        importedCount: 0,
        skippedCount: 0,
        ranked: [],
      });
    }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("titles an import after its Paseo agent, and drops fork suffixes", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const paseoHome = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-paseo-" });
    const named = candidate(
      CLAUDE_MODEL_SELECTION,
      "1bb4aa6c-8cac-4156-a140-3a75a19dc4e2",
      "claudeAgent",
    );
    named.thread.title = "Backlog item T-233a3409 (fork) (fork)";
    const forked = candidate(CODEX_MODEL_SELECTION, "forked");
    forked.thread.title = "continue (fork) (fork)";
    const workspace = path.join(paseoHome, "agents", "home-me-project");
    yield* fileSystem.makeDirectory(workspace, { recursive: true });
    yield* fileSystem.writeFileString(
      path.join(workspace, "d2195be7-590d-405a-97d0-e6f0970652f8.json"),
      JSON.stringify({
        id: "d2195be7-590d-405a-97d0-e6f0970652f8",
        provider: "claude",
        title: "Dealer (fork)",
        runtimeInfo: { provider: "claude", sessionId: null },
        persistence: { provider: "claude", sessionId: named.source.providerSessionId },
      }),
    );
    yield* fileSystem.writeFileString(path.join(workspace, "torn.json"), '{"title": "Half');

    const importer = yield* makeImporter([named, forked]);
    expect(yield* importer.runWith({}, paseoHome)).toEqual({ importedCount: 2, skippedCount: 0 });
    expect((yield* projections.getThread(importId(named))).title).toBe("Dealer");
    expect((yield* projections.getThread(importId(forked))).title).toBe("continue");
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(persistence, NodeServices.layer))),
);

it.effect("a checkout of the project's repository imports into it, working in that checkout", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const own = candidate(CODEX_MODEL_SELECTION, "own");
    const fromClone = candidate(CODEX_MODEL_SELECTION, "from-clone");
    const importer = yield* makeImporter((folder) =>
      folder === "/workspace/project" ? [own] : folder === "/work/clone" ? [fromClone] : [],
    );

    expect(yield* importer.runWith({ folders: ["/workspace/project", "/work/clone"] })).toEqual({
      importedCount: 2,
      skippedCount: 0,
    });
    for (const [scanned, checkout] of [
      [own, null],
      [fromClone, "/work/clone"],
    ] as const) {
      const { thread } = yield* projections.getThreadRecords(importId(scanned), []);
      expect(thread).toMatchObject({ projectId, worktreePath: checkout });
      expect(yield* runtimeOf(importId(scanned))).toMatchObject({
        runtimePayload: { cwd: checkout ?? "/workspace/project" },
      });
    }
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("copies a Claude session a Windows agent recorded to where its project resumes it", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const projectsDir = path.join(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-import-place-" }),
      "projects",
    );
    const fromWindows = candidate(
      CLAUDE_MODEL_SELECTION,
      "020e7f00-dce6-406b-8ec6-ed90498945d6",
      "claudeAgent",
    );
    fromWindows.windowsCwd = true;
    fromWindows.source.filePath = path.join(
      projectsDir,
      "C--work-project",
      `${fromWindows.source.providerSessionId}.jsonl`,
    );
    const moved = candidate(
      CLAUDE_MODEL_SELECTION,
      "4a9c1d2e-5b6f-4c7d-8e9f-0a1b2c3d4e5f",
      "claudeAgent",
    );
    moved.source.filePath = path.join(
      projectsDir,
      "-old-place-project",
      `${moved.source.providerSessionId}.jsonl`,
    );
    const toolResults = path.join(
      projectsDir,
      "C--work-project",
      fromWindows.source.providerSessionId,
      "tool-results",
    );
    yield* fileSystem.makeDirectory(toolResults, { recursive: true });
    yield* fileSystem.writeFileString(path.join(toolResults, "result.txt"), "output");
    yield* fileSystem.writeFileString(fromWindows.source.filePath, "{}\n");
    yield* fileSystem.makeDirectory(path.dirname(moved.source.filePath), { recursive: true });
    yield* fileSystem.writeFileString(moved.source.filePath, "{}\n");

    const importer = yield* makeImporter([fromWindows, moved]);
    expect(yield* importer.run).toEqual({ importedCount: 2, skippedCount: 0 });

    const placed = path.join(projectsDir, "-workspace-project");
    expect((yield* fileSystem.readDirectory(placed, { recursive: true })).toSorted()).toEqual(
      [
        `${fromWindows.source.providerSessionId}.jsonl`,
        fromWindows.source.providerSessionId,
        path.join(fromWindows.source.providerSessionId, "tool-results"),
        path.join(fromWindows.source.providerSessionId, "tool-results", "result.txt"),
      ].toSorted(),
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(persistence, NodeServices.layer))),
);

const SEAT_B = ProviderInstanceId.make("seat-b");
const SEAT_C = ProviderInstanceId.make("seat-c");

it.effect("imports one session found under several instance homes as one thread", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sessionId = "b2e343c7-061f-5525-be3e-d57ffeaa27b7";
    const home = candidate(CLAUDE_MODEL_SELECTION, sessionId, "claudeAgent");
    const seatB = candidate(
      { ...CLAUDE_MODEL_SELECTION, instanceId: SEAT_B },
      sessionId,
      "claudeAgent",
    );
    const seatC = candidate(
      { ...CLAUDE_MODEL_SELECTION, instanceId: SEAT_C },
      sessionId,
      "claudeAgent",
    );
    seatC.thread.messages.push({ role: "user", text: "Later", createdAt: timestamp });

    // One scan finds it under two homes, a later scan under a third with a longer transcript.
    expect(yield* (yield* makeImporter([home, seatB])).run).toEqual({
      importedCount: 1,
      skippedCount: 0,
    });
    expect(yield* (yield* makeImporter([seatC])).run).toEqual({
      importedCount: 0,
      skippedCount: 0,
    });

    for (const other of [seatB, seatC]) {
      expect(yield* Effect.option(projections.getThread(importId(other)))).toEqual(Option.none());
    }
    expect(
      (yield* projections.getThreadRecords(importId(home), ["messages"])).messages.map(
        (message) => message.text,
      ),
    ).toEqual(["Fix it", "Fixed", "Later"]);
    expect(yield* projections.listNativeSessionThreads()).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("leaves a session T3 continued to its thread when another home shows it", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sessionId = "446bc58f-d021-59b2-b46b-af3086579a33";
    const owned = candidate(CLAUDE_MODEL_SELECTION, sessionId, "claudeAgent");
    const owner = yield* seedOwner(owned);
    const seatB = candidate(
      { ...CLAUDE_MODEL_SELECTION, instanceId: SEAT_B },
      sessionId,
      "claudeAgent",
    );
    expect(yield* (yield* makeImporter([seatB])).run).toEqual({
      importedCount: 0,
      skippedCount: 0,
    });
    expect(yield* Effect.option(projections.getThread(importId(seatB)))).toEqual(Option.none());
    expect((yield* projections.getThread(owner)).archivedAt).toBeNull();
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

const seedImportThread = Effect.fn(function* (input: {
  readonly instanceId: ProviderInstanceId;
  readonly sessionId: string;
  readonly createdAt: string;
  readonly archived?: boolean;
  readonly driver?: string;
  readonly runsAt?: ReadonlyArray<string>;
  readonly title?: string;
  /** A thread T3 started for the session rather than one imported from its transcript. */
  readonly t3Started?: boolean;
}) {
  const sink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const sql = yield* SqlClient.SqlClient;
  const threadId = ThreadId.make(
    `${input.t3Started === true ? "thread" : "import"}:${input.instanceId}:${input.sessionId}`,
  );
  const driver = ProviderDriverKind.make(input.driver ?? "claudeAgent");
  const at = DateTime.makeUnsafe(input.createdAt);
  const providerThread: OrchestrationV2ProviderThread = {
    id: ids.derive.providerThread({
      driver,
      providerInstanceId: input.instanceId,
      nativeThreadId: input.sessionId,
    }),
    driver,
    providerInstanceId: input.instanceId,
    providerSessionId: null,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: { driver, nativeId: input.sessionId, strength: "strong" },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: null,
    lastRunOrdinal: null,
    handoffIds: [],
    forkedFrom: null,
    createdAt: at,
    updatedAt: at,
  };
  const thread: OrchestrationV2AppThread = {
    createdBy: "system",
    creationSource: "server",
    id: threadId,
    projectId,
    title: input.title ?? "TV",
    providerInstanceId: input.instanceId,
    modelSelection: { instanceId: input.instanceId, model: CLAUDE_MODEL_SELECTION.model },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: providerThread.id,
    ...(input.t3Started === true ? {} : { historyOrigin: "v1_import" as const }),
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: at,
    updatedAt: at,
    archivedAt: input.archived === true ? at : null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
  };
  yield* sink.write({
    events: [
      {
        id: EventId.make(`${threadId}:created`),
        type: "thread.created",
        threadId,
        occurredAt: at,
        payload: thread,
      },
      {
        id: EventId.make(`${threadId}:provider`),
        type: "provider-thread.updated",
        threadId,
        occurredAt: at,
        payload: providerThread,
      },
    ],
  });
  for (const [index, at] of (input.runsAt ?? []).entries()) {
    yield* sql`INSERT INTO orchestration_v2_projection_runs ${sql.insert({
      run_id: `${threadId}:run:${index}`,
      thread_id: threadId,
      ordinal: index + 1,
      provider: driver,
      provider_thread_id: providerThread.id,
      status: "completed",
      requested_at: at,
      completed_at: at,
      payload_json: "{}",
      provider_instance_id: input.instanceId,
    })}`;
  }
  return threadId;
});

const archivingOrchestrator = (commands: Array<string>, refuseOnce = new Set<ThreadId>()) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sink = yield* EventSink.EventSinkV2;
      const ids = yield* IdAllocator.IdAllocatorV2;
      const accepted = new Set<string>();
      return Layer.mock(Orchestrator.OrchestratorV2)({
        dispatch: (command) => {
          commands.push(command.commandId);
          if (command.type === "thread.archive" && refuseOnce.delete(command.threadId)) {
            return Effect.fail(
              new Orchestrator.OrchestratorDispatchError({
                commandId: command.commandId,
                commandType: command.type,
                cause: "A delegated task is still running.",
              }),
            );
          }
          return Effect.gen(function* () {
            if (accepted.has(command.commandId)) {
              return { sequence: 0, storedEvents: [], replayed: true as const };
            }
            accepted.add(command.commandId);
            if (command.type !== "thread.archive") return { sequence: 0, storedEvents: [] };
            const thread = yield* projections.getThread(command.threadId);
            yield* sink.write({
              events: [
                {
                  id: yield* ids.allocate.event({ threadId: command.threadId }),
                  type: "thread.metadata-updated",
                  threadId: command.threadId,
                  occurredAt: now,
                  payload: { ...thread, archivedAt: now },
                },
              ],
            });
            return { sequence: 0, storedEvents: [] };
          }).pipe(Effect.orDie);
        },
      });
    }),
  );

const withOpenItems = Layer.provideMerge(
  Requests.layer.pipe(Layer.provide(NodeCrypto.layer)),
  persistence,
);

it.effect(
  "repairs a session imported once per instance home: keeps the thread with T3 history",
  () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sink = yield* EventSink.EventSinkV2;
      const ids = yield* IdAllocator.IdAllocatorV2;
      const openItems = yield* Requests.Requests;
      const sessionId = "c3dfeba2-b2b8-5e5b-9212-5019d561662f";
      const oldest = yield* seedImportThread({
        instanceId: CLAUDE_MODEL_SELECTION.instanceId,
        sessionId,
        createdAt: "2026-09-01T10:00:00.000Z",
      });
      const worked = yield* seedImportThread({
        instanceId: SEAT_B,
        sessionId,
        createdAt: "2026-09-01T10:00:01.000Z",
      });
      const alreadyArchived = yield* seedImportThread({
        instanceId: SEAT_C,
        sessionId,
        createdAt: "2026-09-01T10:00:02.000Z",
        archived: true,
      });
      const unrelated = yield* seedImportThread({
        instanceId: SEAT_B,
        sessionId: "dd5fe388-ac45-531c-8a68-786bebd07423",
        createdAt: "2026-09-01T10:00:00.000Z",
      });
      // The thread agents worked in holds two items, the oldest one; the oldest one's moves over.
      for (const askerThreadId of [worked, worked]) {
        yield* openItems.create({ text: "worked", kind: "request", askerThreadId });
      }
      const moved = yield* openItems.create({
        text: "asked the oldest",
        kind: "request",
        askerThreadId: unrelated,
        blockedOnThreadId: oldest,
      });
      const closed = yield* openItems.create({
        text: "closed on the oldest",
        kind: "request",
        askerThreadId: oldest,
      });
      yield* openItems.close({ itemId: closed.itemId, resolution: "done" });
      // Archived by hand, or by a start that ended before it moved the items.
      const leftBehind = yield* openItems.create({
        text: "left on the archived copy",
        kind: "request",
        askerThreadId: alreadyArchived,
      });

      const commands: Array<string> = [];
      const repair = AgentSessionImporter.repairSessionThreads().pipe(
        Effect.provide(archivingOrchestrator(commands)),
      );

      expect(yield* repair).toEqual({ archivedCount: 1, reportedCount: 0 });
      expect(commands).toEqual([
        expect.stringContaining(`session-thread-repair:archive:${oldest}`),
      ]);
      expect((yield* projections.getThread(oldest)).archivedAt).not.toBeNull();
      for (const kept of [worked, unrelated]) {
        expect((yield* projections.getThread(kept)).archivedAt).toBeNull();
      }
      expect((yield* openItems.list({ state: "open", threadId: oldest })).length).toBe(0);
      expect(
        (yield* openItems.list({ state: "open", threadId: worked })).map((item) => item.itemId),
      ).toEqual(expect.arrayContaining([moved.itemId, leftBehind.itemId]));
      expect(
        (yield* openItems.list({ state: "closed", threadId: oldest })).map((item) => item.itemId),
      ).toEqual([closed.itemId]);
      expect((yield* projections.getThread(alreadyArchived)).archivedAt).not.toBeNull();

      // Repeated, it changes nothing; a thread the user unarchives stays.
      expect(yield* repair).toEqual({ archivedCount: 0, reportedCount: 0 });
      expect(commands).toHaveLength(1);
      const archived = yield* projections.getThread(oldest);
      yield* sink.write({
        events: [
          {
            id: yield* ids.allocate.event({ threadId: oldest }),
            type: "thread.metadata-updated",
            threadId: oldest,
            occurredAt: now,
            payload: { ...archived, archivedAt: null },
          },
        ],
      });
      yield* openItems.create({ text: "after unarchive", kind: "request", askerThreadId: oldest });
      expect(yield* repair).toEqual({ archivedCount: 0, reportedCount: 0 });
      expect(commands).toHaveLength(1);
      expect((yield* projections.getThread(oldest)).archivedAt).toBeNull();
      expect((yield* openItems.list({ state: "open", threadId: oldest })).length).toBe(1);
    }).pipe(Effect.scoped, Effect.provide(withOpenItems)),
);

it.effect(
  "never archives a copy that ran: asks once, naming the copies, and keeps the one that ran last",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-09-20T00:00:00.000Z"));
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const openItems = yield* Requests.Requests;
      const sessionId = "b2e343c7-061f-5525-be3e-d57ffeaa27b7";
      // T3 started it a month ago and it has sat idle since; a copy imported later ran yesterday.
      const idleT3Thread = yield* seedImportThread({
        instanceId: CLAUDE_MODEL_SELECTION.instanceId,
        sessionId,
        createdAt: "2026-08-01T10:00:00.000Z",
        runsAt: ["2026-08-02T10:00:00.000Z", "2026-08-03T10:00:00.000Z"],
        title: "TV setup",
        t3Started: true,
      });
      const ranYesterday = yield* seedImportThread({
        instanceId: SEAT_B,
        sessionId,
        createdAt: "2026-09-01T10:00:00.000Z",
        runsAt: ["2026-09-19T10:00:00.000Z"],
        title: "TV",
      });
      const neverRan = yield* seedImportThread({
        instanceId: SEAT_C,
        sessionId,
        createdAt: "2026-09-01T10:00:00.000Z",
      });

      const commands: Array<string> = [];
      const repair = AgentSessionImporter.repairSessionThreads().pipe(
        Effect.provide(archivingOrchestrator(commands)),
      );
      expect(yield* repair).toEqual({ archivedCount: 1, reportedCount: 1 });
      expect(commands).toEqual([
        expect.stringContaining(`session-thread-repair:archive:${neverRan}`),
      ]);
      expect((yield* projections.getThread(idleT3Thread)).archivedAt).toBeNull();
      expect((yield* projections.getThread(ranYesterday)).archivedAt).toBeNull();
      expect((yield* projections.getThread(neverRan)).archivedAt).not.toBeNull();

      const [question, ...others] = yield* openItems.list({ state: "open" });
      expect(others).toEqual([]);
      // Asked on the copy that ran last, the one the session's transcript updates go to.
      expect(question).toMatchObject({ kind: "question", askerThreadId: ranYesterday });
      for (const part of ["TV setup", "TV", "seat-b", "claudeAgent", "2026-09-19 10:00 UTC"]) {
        expect(question?.text).toContain(part);
      }
      expect(question?.text).not.toContain("import:");

      // Asked once, not on every start.
      expect(yield* repair).toEqual({ archivedCount: 0, reportedCount: 0 });
      expect((yield* openItems.list({ state: "open" })).length).toBe(1);
    }).pipe(Effect.scoped, Effect.provide(withOpenItems)),
);

it.effect("retries an archive the server refused on a later start", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-09-20T00:00:00.000Z"));
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sessionId = "dd5fe388-ac45-531c-8a68-786bebd07423";
    yield* seedImportThread({
      instanceId: CLAUDE_MODEL_SELECTION.instanceId,
      sessionId,
      createdAt: "2026-09-01T10:00:00.000Z",
    });
    const busy = yield* seedImportThread({
      instanceId: SEAT_B,
      sessionId,
      createdAt: "2026-09-01T10:00:01.000Z",
    });
    const commands: Array<string> = [];
    const repair = AgentSessionImporter.repairSessionThreads().pipe(
      Effect.provide(archivingOrchestrator(commands, new Set([busy]))),
    );
    expect(yield* repair).toEqual({ archivedCount: 0, reportedCount: 0 });
    expect((yield* projections.getThread(busy)).archivedAt).toBeNull();

    yield* TestClock.adjust("1 hour");
    expect(yield* repair).toEqual({ archivedCount: 1, reportedCount: 0 });
    expect((yield* projections.getThread(busy)).archivedAt).not.toBeNull();
    expect(new Set(commands).size).toBe(2);
  }).pipe(Effect.scoped, Effect.provide(withOpenItems)),
);

it.effect("keeps a registry agent's sessions apart from another agent's with the same id", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sessionId = "shared-acp-session";
    yield* seedImportThread({
      instanceId: ProviderInstanceId.make("acp-agent-a"),
      sessionId,
      createdAt: timestamp,
      driver: "acpRegistry",
    });
    const agentB = yield* seedImportThread({
      instanceId: ProviderInstanceId.make("acp-agent-b"),
      sessionId,
      createdAt: timestamp,
      driver: "acpRegistry",
    });
    expect(yield* projections.listNativeSessionThreads()).toEqual([]);
    expect(
      (yield* projections.listNativeSessionThreads({
        driver: ProviderDriverKind.make("acpRegistry"),
        providerInstanceId: ProviderInstanceId.make("acp-agent-b"),
        sessionId,
        nativeId: sessionId,
      })).map((thread) => thread.threadId),
    ).toEqual([agentB]);
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("re-import brings a continued transcript into an import thread with no runs", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const first = candidate(
      CLAUDE_MODEL_SELECTION,
      "7a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
      "claudeAgent",
    );
    const threadId = importId(first);
    yield* (yield* makeImporter([first])).run;
    expect((yield* projections.getThreadRecords(threadId, ["runs"])).runs).toEqual([]);

    const continued = candidate(
      CLAUDE_MODEL_SELECTION,
      first.source.providerSessionId,
      "claudeAgent",
    );
    continued.source.size = 200;
    continued.source.mtimeMs = 3;
    continued.thread.messages.push(
      { role: "user", text: "Continue in the terminal", createdAt: timestamp },
      { role: "assistant", text: "Continued in the terminal", createdAt: timestamp },
    );

    expect(yield* (yield* makeImporter([continued])).run).toMatchObject({ skippedCount: 0 });
    expect(
      (yield* projections.getThreadRecords(threadId, ["messages"])).messages.map(
        (message) => message.text,
      ),
    ).toEqual(["Fix it", "Fixed", "Continue in the terminal", "Continued in the terminal"]);
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("re-import brings back a deleted import thread with its continued transcript", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sink = yield* EventSink.EventSinkV2;
    const first = candidate(
      CLAUDE_MODEL_SELECTION,
      "8b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e",
      "claudeAgent",
    );
    const threadId = importId(first);
    yield* (yield* makeImporter([first])).run;
    const { thread } = yield* projections.getThreadRecords(threadId, []);
    yield* sink.write({
      events: [
        {
          id: EventId.make(`${threadId}:deleted`),
          type: "thread.deleted",
          threadId,
          providerInstanceId: thread.providerInstanceId,
          occurredAt: now,
          payload: { ...thread, deletedAt: now, updatedAt: now },
        },
      ],
    });
    const continued = candidate(
      CLAUDE_MODEL_SELECTION,
      first.source.providerSessionId,
      "claudeAgent",
    );
    continued.source.size = 200;
    continued.source.mtimeMs = 3;
    continued.thread.messages.push(
      { role: "user", text: "Continue in the terminal", createdAt: timestamp },
      { role: "assistant", text: "Continued in the terminal", createdAt: timestamp },
    );

    yield* (yield* makeImporter([continued])).run;
    const reimported = yield* projections.getThreadRecords(threadId, ["messages"]);
    expect({
      deletedAt: reimported.thread.deletedAt,
      messages: reimported.messages.map((message) => message.text),
    }).toEqual({
      deletedAt: null,
      messages: ["Fix it", "Fixed", "Continue in the terminal", "Continued in the terminal"],
    });
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("re-import brings back an import thread deleted with its previous project", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sink = yield* EventSink.EventSinkV2;
    const source = candidate(
      CLAUDE_MODEL_SELECTION,
      "9c4d5e6f-7a8b-4c9d-8e1f-2a3b4c5d6e7f",
      "claudeAgent",
    );
    const threadId = importId(source);
    yield* (yield* makeImporter([source])).run;
    const { thread } = yield* projections.getThreadRecords(threadId, []);
    yield* sink.write({
      events: [
        {
          id: EventId.make(`${threadId}:deleted`),
          type: "thread.deleted",
          threadId,
          providerInstanceId: thread.providerInstanceId,
          occurredAt: now,
          payload: {
            ...thread,
            projectId: ProjectId.make("deleted-project"),
            deletedAt: now,
            updatedAt: now,
          },
        },
      ],
    });

    const result = yield* (yield* makeImporter([source])).run;
    const reimported = yield* projections.getThreadRecords(threadId, ["messages"]);
    expect({
      result,
      projectId: reimported.thread.projectId,
      deletedAt: reimported.thread.deletedAt,
      messages: reimported.messages.map((message) => message.text),
    }).toEqual({
      result: { importedCount: 1, skippedCount: 0 },
      projectId,
      deletedAt: null,
      messages: ["Fix it", "Fixed"],
    });
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("re-import leaves an import thread that has runs at its stored messages", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sink = yield* EventSink.EventSinkV2;
    const first = candidate(CODEX_MODEL_SELECTION, "continued-in-t3");
    const threadId = importId(first);
    yield* (yield* makeImporter([first])).run;
    const { thread } = yield* projections.getThreadRecords(threadId, []);
    yield* sink.write({
      events: [
        {
          id: EventId.make(`${threadId}:run`),
          type: "run.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: RunId.make(`${threadId}:run`),
            threadId,
            ordinal: 1,
            providerInstanceId: thread.providerInstanceId,
            modelSelection: thread.modelSelection,
            providerThreadId: null,
            userMessageId: MessageId.make(`${threadId}:prompt`),
            rootNodeId: null,
            activeAttemptId: null,
            status: "queued",
            requestedAt: now,
            startedAt: null,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ],
    });
    const continued = candidate(CODEX_MODEL_SELECTION, first.source.providerSessionId);
    continued.source.size = 200;
    continued.source.mtimeMs = 3;
    continued.thread.messages.push(
      { role: "user", text: "Continue outside T3", createdAt: timestamp },
      { role: "assistant", text: "Native continuation", createdAt: timestamp },
    );

    // T3 holds the continued session as this thread, so neither --top nor a plain import takes it.
    expect(yield* (yield* makeImporter([continued])).runWith({ top: 1, dryRun: true })).toEqual({
      importedCount: 0,
      skippedCount: 0,
      ranked: [],
    });
    expect(yield* (yield* makeImporter([continued])).run).toEqual({
      importedCount: 0,
      skippedCount: 0,
    });
    expect(
      (yield* projections.getThreadRecords(threadId, ["messages"])).messages.map(
        (message) => message.text,
      ),
    ).toEqual(["Fix it", "Fixed"]);

    // A turn run here, then a transcript window that no longer reaches back to "Fixed".
    const turn = [
      { role: "user" as const, text: "Continue here", createdAt: timestamp },
      { role: "assistant" as const, text: "Continued here", createdAt: timestamp },
    ];
    yield* sink.write({
      events: turn.flatMap((message, index) =>
        ImportedHistory.importedMessageEvents({
          prefix: "turn",
          threadId,
          index: index + 2,
          message,
        }),
      ),
    });
    const windowed = candidate(CODEX_MODEL_SELECTION, first.source.providerSessionId);
    windowed.source.size = 300;
    windowed.source.mtimeMs = 4;
    windowed.thread.messages.splice(1, 1, ...turn);

    expect(yield* (yield* makeImporter([windowed])).run).toEqual({
      importedCount: 0,
      skippedCount: 0,
    });
    expect(
      (yield* projections.getThreadRecords(threadId, ["messages"])).messages.map(
        (message) => message.text,
      ),
    ).toEqual(["Fix it", "Fixed", "Continue here", "Continued here"]);
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect(
  "copies native session history into the imported thread once, retrying a failed read",
  () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const source = candidate(CODEX_MODEL_SELECTION, "native-history");
      const threadId = yield* seedOwner(source);
      const resolved: Array<ProviderInstanceId> = [];
      const opened: Array<ProviderAdapter.ProviderAdapterOpenSessionInput> = [];
      let closed = false;
      let failRead = true;
      const replayed = (role: "user" | "assistant", text: string) => ({
        createdBy: role === "user" ? ("user" as const) : ("agent" as const),
        creationSource: "provider" as const,
        id: MessageId.make(`replayed:${text}`),
        threadId,
        runId: null,
        nodeId: null,
        role,
        text,
        attachments: [],
        streaming: false,
        createdAt: now,
        updatedAt: now,
      });
      const adapter = makeSnapshotAdapter((input) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            opened.push(input);
            return makeSnapshotRuntime(input, ({ providerThread }) =>
              failRead
                ? Effect.fail(
                    new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                      driver: providerThread.driver,
                      providerThreadId: providerThread.id,
                    }),
                  )
                : Effect.succeed({
                    providerThread,
                    providerTurns: [],
                    runtimeRequests: [],
                    reasoningMessageIds: [MessageId.make("replayed:Check the build log")],
                    messages: [
                      replayed("user", "Fix the build"),
                      replayed("assistant", "Check the build log"),
                      replayed("assistant", "Fixed it"),
                      replayed("assistant", " "),
                    ],
                  }),
            );
          }),
          () =>
            Effect.sync(() => {
              closed = true;
            }),
        ),
      );
      const importer = yield* makeImporter([], Effect.void, (instanceId) =>
        Effect.sync(() => {
          resolved.push(instanceId);
          return adapter;
        }),
      );

      const importHistory = importer.importNativeHistory({
        threadId,
        workspaceRoot: "/workspace/project",
      });

      expect((yield* Effect.flip(importHistory))._tag).toBe(
        "ProviderAdapterReadThreadSnapshotError",
      );
      expect(closed).toBe(true);
      expect(
        (yield* projections.getThreadRecords(threadId, [])).thread.historyOrigin,
      ).toBeUndefined();

      failRead = false;
      expect(yield* importHistory).toBe(3);
      expect(resolved).toEqual([
        CODEX_MODEL_SELECTION.instanceId,
        CODEX_MODEL_SELECTION.instanceId,
      ]);
      expect(opened[1]).toMatchObject({
        threadId,
        initialNativeThreadId: source.source.providerSessionId,
        requireExistingSession: true,
        runtimePolicy: { cwd: "/workspace/project" },
      });
      // Forks keep run-less history only for this origin.
      expect((yield* projections.getThreadRecords(threadId, [])).thread.historyOrigin).toBe(
        "v1_import",
      );
      expect(yield* importHistory).toBe(0);
      expect(opened).toHaveLength(2);
      const page = yield* projections.getTimelinePage(threadId, { view: "activity", limit: 10 });
      expect(
        page.items.map(({ item }) => [
          item.type,
          item.runId,
          "text" in item ? item.text : undefined,
        ]),
      ).toEqual([
        ["user_message", null, "Fix the build"],
        ["reasoning", null, "Check the build log"],
        ["assistant_message", null, "Fixed it"],
      ]);
    }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("only marks empty native history as imported when the agent can replay it", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* seedOwner(candidate(CODEX_MODEL_SELECTION, "resume-only"));
    let canReplay = false;
    const adapter = makeSnapshotAdapter((input) =>
      Effect.succeed(
        makeSnapshotRuntime(
          input,
          ({ providerThread }) =>
            Effect.succeed({
              providerThread,
              providerTurns: [],
              runtimeRequests: [],
              messages: [],
            }),
          canReplay,
        ),
      ),
    );
    const importer = yield* makeImporter([], Effect.void, () => Effect.succeed(adapter));
    const importHistory = importer.importNativeHistory({
      threadId,
      workspaceRoot: "/workspace/project",
    });

    expect((yield* Effect.flip(importHistory))._tag).toBe("NativeHistoryUnsupportedError");
    expect(
      (yield* projections.getThreadRecords(threadId, [])).thread.historyOrigin,
    ).toBeUndefined();

    canReplay = true;
    expect(yield* importHistory).toBe(0);
    expect((yield* projections.getThreadRecords(threadId, [])).thread.historyOrigin).toBe(
      "v1_import",
    );
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("releases the ACP import lock when a native session never answers", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
    const threadId = yield* seedOwner(candidate(CODEX_MODEL_SELECTION, "native-history-hang"));
    const opened = yield* Deferred.make<void>();
    let closed = false;
    // An agent that only resumes sessions and never answers its first session/resume.
    const adapter = makeSnapshotAdapter((input) =>
      Effect.suspend(() => {
        if (!closed) {
          return Effect.addFinalizer(() =>
            Effect.sync(() => {
              closed = true;
            }),
          ).pipe(Effect.andThen(Deferred.succeed(opened, undefined)), Effect.andThen(Effect.never));
        }
        return Effect.succeed(
          makeSnapshotRuntime(input, ({ providerThread }) =>
            Effect.succeed({
              providerThread,
              providerTurns: [],
              runtimeRequests: [],
              messages: [
                {
                  createdBy: "user",
                  creationSource: "provider",
                  id: MessageId.make("replayed:hang"),
                  threadId,
                  runId: null,
                  nodeId: null,
                  role: "user",
                  text: "Fix the build",
                  attachments: [],
                  streaming: false,
                  createdAt: now,
                  updatedAt: now,
                },
              ],
            }),
          ),
        );
      }),
    );
    const importer = yield* makeImporter([], Effect.void, () => Effect.succeed(adapter));
    const importHistory = coordinator.withSessionMutation(
      importer.importNativeHistory({ threadId, workspaceRoot: "/workspace/project" }),
    );

    const importing = yield* importHistory.pipe(Effect.flip, Effect.forkChild);
    yield* Deferred.await(opened);
    // Any other ACP import or delete waits for the same lock.
    const next = yield* coordinator
      .withSessionMutation(Effect.succeed("next"))
      .pipe(Effect.forkChild);
    yield* TestClock.adjust("2 minutes");

    expect((yield* Fiber.join(importing))._tag).toBe("TimeoutError");
    expect(closed).toBe(true);
    expect(yield* Fiber.join(next)).toBe("next");
    expect(
      (yield* projections.getThreadRecords(threadId, [])).thread.historyOrigin,
    ).toBeUndefined();
    expect(yield* importHistory).toBe(1);
    expect((yield* projections.getThreadRecords(threadId, [])).thread.historyOrigin).toBe(
      "v1_import",
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.merge(persistence, AcpRegistryRuntimeCoordinator.layer)),
  ),
);

/**
 * Runs a thread command that read the thread before the history load ended and
 * writes once the importer is about to commit, as an unserialized write would.
 */
const importDuringCommand = Effect.fn(function* (
  name: string,
  command: (thread: OrchestrationV2AppThread) => ReadonlyArray<OrchestrationV2DomainEvent>,
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sink = yield* EventSink.EventSinkV2;
  const threadId = yield* seedOwner(candidate(CODEX_MODEL_SELECTION, name));
  const lock = yield* ThreadCommandExecutor.make;
  const loaded = yield* Deferred.make<void>();
  const importerCommitting = yield* Deferred.make<void>();
  const commandWritten = yield* Deferred.make<void>();
  const committing = Deferred.succeed(importerCommitting, undefined);
  const adapter = makeSnapshotAdapter((input) =>
    Effect.succeed(
      makeSnapshotRuntime(input, ({ providerThread }) =>
        Deferred.await(loaded).pipe(
          Effect.as({
            providerThread,
            providerTurns: [],
            runtimeRequests: [],
            messages: [
              {
                createdBy: "user" as const,
                creationSource: "provider" as const,
                id: MessageId.make(`replayed:${name}`),
                threadId,
                runId: null,
                nodeId: null,
                role: "user" as const,
                text: "Fix the build",
                attachments: [],
                streaming: false,
                createdAt: now,
                updatedAt: now,
              },
            ],
          }),
        ),
      ),
    ),
  );
  const importer = yield* makeImporter(
    [],
    committing.pipe(Effect.andThen(Deferred.await(commandWritten))),
    () => Effect.succeed(adapter),
    {
      ...lock,
      withLock: (key, effect) => committing.pipe(Effect.andThen(lock.withLock(key, effect))),
    },
  );
  const commanding = yield* Effect.forkScoped(
    lock.withLock(
      threadId,
      Effect.gen(function* () {
        const { thread } = yield* projections.getThreadRecords(threadId, []);
        yield* Deferred.succeed(loaded, undefined);
        yield* Deferred.await(importerCommitting);
        yield* sink.write({ events: command(thread) });
        yield* Deferred.succeed(commandWritten, undefined);
      }),
    ),
  );
  const imported = yield* importer.importNativeHistory({
    threadId,
    workspaceRoot: "/workspace/project",
  });
  yield* Fiber.join(commanding);
  const records = yield* projections.getThreadRecords(threadId, ["runs"]);
  const page = yield* projections.getTimelinePage(threadId, { view: "messages", limit: 10 });
  return { imported, thread: records.thread, runs: records.runs, items: page.items };
});

it.effect("skips the native history when a run starts while it loads", () =>
  Effect.gen(function* () {
    const result = yield* importDuringCommand("run-during-load", (thread) => [
      {
        id: EventId.make(`${thread.id}:run`),
        type: "run.updated",
        threadId: thread.id,
        occurredAt: now,
        payload: {
          id: RunId.make(`${thread.id}:run`),
          threadId: thread.id,
          ordinal: 1,
          providerInstanceId: thread.providerInstanceId,
          modelSelection: thread.modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make(`${thread.id}:prompt`),
          rootNodeId: null,
          activeAttemptId: null,
          status: "queued",
          requestedAt: now,
          startedAt: null,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      },
    ]);
    expect(result.imported).toBe(0);
    expect(result.runs).toHaveLength(1);
    expect(result.thread.historyOrigin).toBeUndefined();
    expect(result.items).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("skips the native history when the thread is deleted while it loads", () =>
  Effect.gen(function* () {
    const result = yield* importDuringCommand("deleted-during-load", (thread) => [
      {
        id: EventId.make(`${thread.id}:deleted`),
        type: "thread.deleted",
        threadId: thread.id,
        occurredAt: now,
        payload: { ...thread, deletedAt: now, updatedAt: now },
      },
    ]);
    expect(result.imported).toBe(0);
    expect(result.thread.deletedAt).toEqual(now);
    expect(result.thread.historyOrigin).toBeUndefined();
    expect(result.items).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("imports under a policy ceiling in the project's default, kept under the ceiling", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const source = candidate(CODEX_MODEL_SELECTION, "ceiling");
    const threadId = importId(source);
    const importer = yield* makeImporter(
      [source],
      Effect.void,
      undefined,
      undefined,
      ServerSettings.layerTest(
        { defaultRuntimeMode: "full-access" },
        {
          organization: "Example Corp",
          lockedSettings: [],
          limits: { maxRuntimeMode: "auto-accept-edits" },
        },
      ),
    );
    expect(yield* importer.run).toEqual({ importedCount: 1, skippedCount: 0 });
    expect((yield* projections.getThread(threadId)).runtimeMode).toBe("auto-accept-edits");
    expect((yield* runtimeOf(threadId))?.runtimeMode).toBe("auto-accept-edits");
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);
