import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as SecretResolver from "../secrets/SecretResolver.ts";
import * as SourceControlBuiltInDrivers from "../sourceControl/builtInDrivers.ts";
import * as ServerSourceControlHost from "../sourceControl/ServerSourceControlHost.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as WorkflowAgentThreads from "../workflows/WorkflowAgentThreads.ts";
import { agentMessageId, WorkflowAgents } from "../workflows/WorkflowAgents.ts";
import { WorkflowForge, unavailable as unavailableForge } from "../workflows/WorkflowForge.ts";
import * as WorkflowStore from "../workflows/WorkflowStore.ts";
import * as MilestoneHub from "../milestones/MilestoneHub.ts";
import * as ThreadIssueService from "./ThreadIssueService.ts";
import { limitRecoveryCommand } from "./usageLimitRecovery.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { canSuggestPrompt } from "@t3tools/provider-core/server/promptSuggestion";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import type { ApplicationStoredEvent } from "@t3tools/contracts/applicationEvent";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  RuntimeRequestId,
  TurnItemId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2Run,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2Command,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { createAttachmentId } from "../attachmentStore.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as LegacyV1ThreadImporter from "./legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { ROLLBACK_FAILED_MESSAGE } from "./CheckpointRollbackService.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import * as EventStore from "./EventStore.ts";
import {
  makeMessage,
  makeRun,
  makeThread,
  makeTurnItem,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProjectionReplay from "../../testkit/ProjectionReplay.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { resolveAutoSettlementAt } from "./ThreadSettlementService.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import { layerNoTaskFolders } from "../../testkit/ProviderTurnStartFixtures.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import { shellStreamItemFromThreadShell } from "./ShellStream.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ThreadWorkspaceService from "../project/ThreadWorkspaceService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as DeviceHost from "../device/DeviceHost.ts";
import * as DeviceService from "../device/DeviceService.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as ResourceCleanupService from "./ResourceCleanupService.ts";
import * as ThreadLaunchService from "./ThreadLaunchService.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as DelegatedTaskQuestionReactor from "./DelegatedTaskQuestionReactor.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as Exit from "effect/Exit";
import * as SeatUsageReadings from "./SeatUsageReadings.ts";
import * as RunStopNotice from "./RunStopNotice.ts";

const layerProjectSetupScriptRunnerNoScript = Layer.succeed(
  ProjectSetupScriptRunner.ProjectSetupScriptRunner,
  {
    runForThread: () => Effect.succeed({ status: "no-script" }),
  },
);

const layerWorkspacePathsNoop = Layer.succeed(WorkspacePaths.WorkspacePaths, {
  normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
  resolveRelativePathWithinRoot: ({ workspaceRoot, relativePath }) =>
    Effect.succeed({ absolutePath: `${workspaceRoot}/${relativePath}`, relativePath }),
});

const layerProjectEnrichmentNoop = Layer.succeed(
  ProjectEnrichmentService.ProjectEnrichmentService,
  {
    peek: () =>
      Effect.succeed({
        repositoryIdentity: null,
        faviconPath: null,
        repositoryIdentityResolved: false,
      }),
    request: () => Effect.void,
    readRepositoryIdentity: () => Effect.succeed(null),
    getAvailable: () =>
      Effect.succeed({
        repositoryIdentity: null,
        faviconPath: null,
        repositoryIdentityResolved: false,
      }),
    invalidate: () => Effect.void,
    refreshRepositoryIdentity: () => Effect.void,
    subscribeChanges: Effect.never,
  },
);

const layerServerEnvironmentTest = Layer.succeed(ServerEnvironment.ServerEnvironment, {
  getEnvironmentId: Effect.succeed(EnvironmentId.make("runtime-layer-test")),
  getDescriptor: Effect.die("unused ServerEnvironment.getDescriptor"),
});

const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-orchestration-v2-runtime-layer-",
}).pipe(Layer.provide(NodeServices.layer));

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const alternateInstanceId = ProviderInstanceId.make("codex_alternate");

const layerVcsProcess = VcsProcess.layer.pipe(Layer.provide(NodeServices.layer));

const layerGitVcsDriverTest = GitVcsDriver.layer.pipe(
  Layer.provide(layerVcsProcess),
  Layer.provide(NodeServices.layer),
);

const layerVcsDriverRegistryTest = VcsDriverRegistry.layer.pipe(
  Layer.provide(layerVcsProcess),
  Layer.provide(layerServerConfig),
  Layer.provide(NodeServices.layer),
);

const layerSourceControlProviderRegistryTest = SourceControlProviderRegistry.layer.pipe(
  Layer.provide(SourceControlBuiltInDrivers.layer),
  Layer.provide(ServerSourceControlHost.layer),
  Layer.provide(layerVcsDriverRegistryTest),
  Layer.provide(layerVcsProcess),
  Layer.provide(layerGitVcsDriverTest),
  Layer.provide(layerServerConfig),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(FeatureFlags.layer),
  Layer.provide(FetchHttpClient.layer),
  Layer.provide(ProcessRunner.layer),
  Layer.provide(NodeCrypto.layer),
  Layer.provide(NodeServices.layer),
);

const layerPlatformTest = Layer.mergeAll(
  layerProjectSetupScriptRunnerNoScript,
  layerSourceControlProviderRegistryTest,
  layerGitVcsDriverTest,
  layerVcsDriverRegistryTest,
  layerProjectEnrichmentNoop,
  layerWorkspacePathsNoop,
  FeatureFlags.layer,
  FetchHttpClient.layer,
  WorktreeSetupTracker.layer,
  ProjectCloneTracker.layer.pipe(
    Layer.provide(
      SourceControlRepositoryService.layer.pipe(
        Layer.provide(layerGitVcsDriverTest),
        Layer.provide(layerSourceControlProviderRegistryTest),
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provide(layerServerConfig),
);

const layerCheckpointStoreTest = CheckpointStore.layer.pipe(
  Layer.provide(layerVcsDriverRegistryTest),
);

const driver = ProviderDriverKind.make("codex");
const orchestrationAdapter = {
  instanceId: modelSelection.instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("sessions are not used by lifecycle tests"),
} as ProviderAdapter.ProviderAdapter["Service"];
const providerInstance = {
  instanceId: modelSelection.instanceId,
  driverKind: driver,
  continuationIdentity: {
    driverKind: driver,
    continuationKey: "codex:test",
  },
  displayName: "Codex test",
  enabled: true,
  snapshot: { getSnapshot: Effect.succeed({}) } as unknown as ProviderInstance["snapshot"],
  orchestrationAdapter,
  textGeneration: {} as ProviderInstance["textGeneration"],
} satisfies ProviderInstance;
const alternateProviderInstance = {
  ...providerInstance,
  instanceId: alternateInstanceId,
  continuationIdentity: {
    driverKind: driver,
    continuationKey: "codex:test:alternate",
  },
  displayName: "Codex alternate test",
  orchestrationAdapter: {
    ...orchestrationAdapter,
    instanceId: alternateInstanceId,
  },
} satisfies ProviderInstance;
const claudeInstanceId = ProviderInstanceId.make("claude_test");
const claudeDriver = ProviderDriverKind.make("claudeAgent");
const claudeProviderInstance = {
  ...providerInstance,
  instanceId: claudeInstanceId,
  driverKind: claudeDriver,
  continuationIdentity: { driverKind: claudeDriver, continuationKey: "claude:test" },
  displayName: "Claude test",
  orchestrationAdapter: {
    ...orchestrationAdapter,
    instanceId: claudeInstanceId,
    driver: claudeDriver,
  },
} satisfies ProviderInstance;

const antigravityInstanceId = ProviderInstanceId.make("antigravity_test");
const antigravityDriver = ProviderDriverKind.make("antigravity");
const antigravityProviderInstance = {
  ...providerInstance,
  instanceId: antigravityInstanceId,
  driverKind: antigravityDriver,
  continuationIdentity: { driverKind: antigravityDriver, continuationKey: "antigravity:test" },
  displayName: "Antigravity test",
  orchestrationAdapter: {
    ...orchestrationAdapter,
    instanceId: antigravityInstanceId,
    driver: antigravityDriver,
    getCapabilities: () =>
      Effect.succeed({
        ...CodexProviderCapabilities,
        turns: { ...CodexProviderCapabilities.turns, supportsNativeGoals: true },
      }),
  },
} satisfies ProviderInstance;

const layerTestProviderInstanceRegistry = Layer.merge(
  ModelManifest.layerTest,
  Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
    getInstance: (instanceId) =>
      Effect.succeed(
        [
          providerInstance,
          alternateProviderInstance,
          claudeProviderInstance,
          antigravityProviderInstance,
        ].find((instance) => instanceId === instance.instanceId),
      ),
    listInstances: Effect.succeed([
      providerInstance,
      alternateProviderInstance,
      claudeProviderInstance,
      antigravityProviderInstance,
    ]),
    listUnavailable: Effect.succeed([]),
    streamChanges: Stream.empty,
    subscribeChanges: Effect.never,
  }),
);

const layerProjectServiceTest = RuntimeLayer.layerProjectService.pipe(
  Layer.provide(layerProjectEnrichmentNoop),
  Layer.provide(layerWorkspacePathsNoop),
  Layer.provide(layerGitVcsDriverTest),
);

const layerGitWorkflowTest = Layer.merge(
  GitWorkflow.layerGitOnly.pipe(
    Layer.provide(layerGitVcsDriverTest),
    Layer.provide(layerVcsDriverRegistryTest),
    Layer.provide(NodeServices.layer),
  ),
  layerNoTaskFolders,
);

const seedProject = (input: {
  readonly projectId: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly defaultModelSelection: ModelSelection | null;
  readonly createdAt: string;
}) =>
  Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
    projects.apply({
      sequence: 0,
      eventId: EventId.make(`seed:${input.projectId}`),
      aggregateKind: "project",
      aggregateId: input.projectId,
      occurredAt: input.createdAt,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId: input.projectId,
        title: input.title,
        workspaceRoot: input.workspaceRoot,
        defaultModelSelection: input.defaultModelSelection,
        scripts: [],
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
      },
    }),
  );

const moveProject = (projectId: ProjectId, workspaceRoot: string, updatedAt: string) =>
  Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
    projects.apply({
      sequence: 0,
      eventId: EventId.make(`move:${projectId}:${workspaceRoot}`),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: updatedAt,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.meta-updated",
      payload: { projectId, workspaceRoot, updatedAt },
    }),
  );

// Read-only oracle: projections still equal a replay of these unpruned test logs.
const layerProjectionReplayTest = ProjectionReplay.layer.pipe(
  Layer.provide(
    Layer.merge(
      EventStore.layerFromOrchestrationEventStore.pipe(
        Layer.provide(RuntimeLayer.layerEventInfrastructure),
      ),
      ProjectionStore.layer,
    ),
  ),
);

const layerTest = Layer.mergeAll(
  RuntimeLayer.layer,
  layerProjectionReplayTest,
  RuntimeLayer.layerEventSink,
  ProjectStore.layer,
  ProjectionStore.layer,
  EffectOutbox.layer,
  ThreadCommandExecutor.layer,
).pipe(
  Layer.provide(layerGitWorkflowTest),
  Layer.provide(layerProjectServiceTest),
  Layer.provide(McpSessionRegistryTestkit.layer),
  Layer.provide(McpProviderSessions.layer),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(layerCheckpointStoreTest),
  Layer.provide(layerServerConfig),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provide(layerTestProviderInstanceRegistry),
  Layer.provide(layerPlatformTest),
);

const layerLegacyImportTest = Layer.merge(RuntimeLayer.layer, layerProjectionReplayTest).pipe(
  Layer.provide(layerGitWorkflowTest),
  Layer.provide(layerProjectServiceTest),
  Layer.provide(McpSessionRegistryTestkit.layer),
  Layer.provide(McpProviderSessions.layer),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(layerCheckpointStoreTest),
  Layer.provide(layerServerConfig),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(layerTestProviderInstanceRegistry),
  Layer.provide(layerPlatformTest),
);

const layerTerminalManagerTest = Layer.effect(
  TerminalManager.TerminalManager,
  Effect.flatMap(ServerConfig.ServerConfig, (config) =>
    TerminalManager.makeWithOptions({
      logsDir: config.terminalLogsDir,
      ptyAdapter: { spawn: () => Effect.die("unused pty") },
    }),
  ),
).pipe(Layer.provide(ProcessRunner.layer));
const bootedSimulatorReady: DeviceHost.DeviceHostAgentReady = {
  nodePath: process.execPath,
  hub: { origin: "http://device.test" },
  agentDevice: null,
  helpers: { serveSimAxSettings: null, serveSimCli: null },
  run: () => Effect.die("Thread cleanup must not run host commands"),
  releaseAgentSession: () => Effect.void,
  devices: {
    list: Effect.succeed({
      devices: [
        {
          id: "phone",
          name: "iPhone",
          platform: "ios",
          version: "26",
          booted: true,
          physical: false,
        },
      ],
      detail: undefined,
    }),
    boot: () => Effect.die("The simulator is already booted"),
    attach: () => Effect.void,
    shutdown: () => Effect.die("Thread cleanup must keep the simulator booted"),
    screenshot: () => Effect.die("unused screenshot"),
  },
};
const bootedSimulatorHost = DeviceHost.DeviceHost.of({
  id: "local",
  label: "Local",
  summary: Effect.succeed({
    id: "local",
    label: "Local",
    kind: "local",
    hubInstalled: true,
    agentDeviceInstalled: true,
    platforms: [{ platform: "ios", available: true }],
  }),
  platformAvailability: (platform) => Effect.succeed({ platform, available: true }),
  ensureReady: () => Effect.succeed(bootedSimulatorReady),
  ensureAgentReady: () => Effect.succeed(bootedSimulatorReady),
  current: Effect.succeed(bootedSimulatorReady),
  stopAgent: Effect.void,
  stop: Effect.void,
});
const layerThreadLaunchBase = ThreadLaunchService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerProjectSetupScriptRunnerNoScript,
      ManagedProjectFolders.layer,
      CommandReceiptStore.layer,
      RuntimeLayer.layerEventSink,
      IdAllocator.layer,
    ),
  ),
);

const layerBaseRuntime = Layer.mergeAll(
  RuntimeLayer.layer,
  RuntimeLayer.layerEventSink,
  RuntimeLayer.layerEventInfrastructure,
  EffectOutbox.layer,
  ProjectionStore.layer,
  ThreadCommandExecutor.layer,
);

const layerScheduledTasksForCleanup = RuntimeLayer.layerScheduledTask.pipe(
  Layer.provide(
    Layer.mergeAll(
      ManagedPolicy.layerTest(),
      ServerSecretStore.layer,
      SecretResolver.layer,
      Scheduler.layer,
      layerTerminalManagerTest,
      ProviderRegistry.layerEmpty,
    ),
  ),
);

const layerProjectDeletionTest = Layer.mergeAll(
  layerBaseRuntime,
  layerScheduledTasksForCleanup,
).pipe(
  Layer.provideMerge(
    ResourceCleanupService.layer.pipe(
      Layer.provide(layerScheduledTasksForCleanup),
      Layer.provide(PreviewManager.layer),
      Layer.provide(layerTerminalManagerTest),
    ),
  ),
  Layer.provideMerge(
    Layer.effect(
      DeviceService.DeviceService,
      DeviceService.makeWithHosts(new Map([[bootedSimulatorHost.id, bootedSimulatorHost]])),
    ),
  ),
  Layer.provideMerge(layerProjectServiceTest),
  Layer.provide(layerGitWorkflowTest),
  Layer.provide(McpSessionRegistryTestkit.layer),
  Layer.provide(McpProviderSessions.layer),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(layerCheckpointStoreTest),
  // Exposed so tests can reach the attachments directory that resource cleanup removes from.
  Layer.provideMerge(layerServerConfig),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(layerTestProviderInstanceRegistry),
  Layer.provideMerge(layerPlatformTest),
);

it.layer(layerProjectDeletionTest)("project deletion during thread commands", (it) => {
  it.effect(
    "cleanupAttachments removes attachment files, extracted sidecars, and orphaned sidecars",
    () =>
      Effect.gen(function* () {
        const cleanup = yield* ResourceCleanupService.ResourceCleanupService;
        const config = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const attachmentId = "thread-1-00000000-0000-4000-8000-0000000000aa-ipynb";
        const filePath = path.join(config.attachmentsDir, `${attachmentId}.ipynb`);
        yield* fileSystem.writeFileString(filePath, "{}");
        yield* fileSystem.writeFileString(`${filePath}.txt`, "extracted");
        yield* cleanup.cleanupAttachments([attachmentId]);
        assert.isFalse(yield* fileSystem.exists(filePath));
        assert.isFalse(yield* fileSystem.exists(`${filePath}.txt`));
        yield* fileSystem.writeFileString(`${filePath}.txt`, "orphaned extraction");
        yield* cleanup.cleanupAttachments([attachmentId]);
        assert.isFalse(yield* fileSystem.exists(`${filePath}.txt`));
      }),
  );

  it.effect.each(["thread"] as const)(
    "deleting a %s removes its thread-bound automations through the effect worker",
    (deletion) =>
      Effect.gen(function* () {
        const projects = yield* ProjectService.ProjectService;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const tasks = yield* ScheduledTaskService.ScheduledTaskService;
        const projectId = ProjectId.make(`automation-delete-project:${deletion}`);
        const threadId = ThreadId.make(`automation-delete-thread:${deletion}`);
        const otherThreadId = ThreadId.make(`automation-surviving-thread:${deletion}`);
        const otherProjectId = ProjectId.make("automation-other-project");
        yield* projects.create({
          commandId: CommandId.make(`automation-create-project:${deletion}`),
          projectId,
          title: "Automation lifecycle",
          workspaceRoot: `/work/automation-lifecycle/${deletion}`,
        });
        for (const id of [threadId, otherThreadId]) {
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`automation-create:${id}`),
            createdBy: "user",
            creationSource: "web",
            threadId: id,
            projectId: id === threadId ? projectId : otherProjectId,
            title: "Automation target",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
        }
        const save = (name: string, target: ThreadId | null, webhook = false) =>
          tasks.upsert({
            // As schedule_task sends it, so clearing the thread unbinds the task.
            threadMode: target === null ? "new_thread" : "continue",
            id: ScheduledTaskId.make(`automation:${deletion}:${name}`),
            title: name,
            prompt: "Check orchestration progress",
            enabled: !webhook,
            schedule: webhook ? { type: "webhook" } : { type: "interval", everyMs: 60_000 },
            projectId: target === otherThreadId ? otherProjectId : projectId,
            threadId: target,
            workspaceStrategy: { type: "root" },
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            createdBy: "agent",
            creationSource: "mcp",
          });
        const { task: bound } = yield* save("bound", threadId);
        const { task: webhook } = yield* save("webhook", threadId, true);
        const { task: independent } = yield* save("independent", null);
        yield* save("detached", threadId);
        const { task: detached } = yield* save("detached", null);
        yield* save("moved", threadId);
        const { task: moved } = yield* save("moved", otherThreadId);
        const { task: other } = yield* save("other", otherThreadId);
        yield* tasks.triggerWebhook({
          hookId: webhook.id,
          token: webhook.webhook!.path.split("/").at(-1)!,
          method: "POST",
          path: webhook.webhook!.path,
          query: "",
          headers: {},
          body: new Uint8Array(),
          bodyText: "",
        });
        assert.lengthOf((yield* tasks.listWebhookDeliveries({ id: webhook.id })).deliveries, 1);

        yield* orchestrator.dispatch({
          type: "thread.archive",
          commandId: CommandId.make(`automation-archive:${deletion}`),
          threadId,
        });
        yield* worker.drain();
        assert.include(
          (yield* tasks.list()).tasks.map((task) => task.id),
          bound.id,
        );

        if (deletion === "thread") {
          yield* orchestrator.dispatch({
            type: "thread.delete",
            commandId: CommandId.make(`automation-delete:${deletion}`),
            threadId,
          });
        } else {
          yield* projects.delete({
            commandId: CommandId.make(`automation-delete:${deletion}`),
            projectId,
            force: true,
          });
        }
        yield* worker.drain();
        const remainingIds = (yield* tasks.list()).tasks.map((task) => task.id);
        assert.notInclude(remainingIds, bound.id);
        assert.notInclude(remainingIds, webhook.id);
        assert.includeMembers(remainingIds, [independent.id, detached.id, moved.id, other.id]);
        assert.lengthOf((yield* tasks.listWebhookDeliveries({ id: webhook.id })).deliveries, 0);
        const rejected = yield* tasks.runNow({ id: bound.id }).pipe(Effect.flip);
        assert.equal(rejected.message, "Schedule task not found.");
        assert.equal(
          (yield* tasks.triggerWebhook({
            hookId: webhook.id,
            token: webhook.webhook!.path.split("/").at(-1)!,
            method: "POST",
            path: webhook.webhook!.path,
            query: "",
            headers: {},
            body: new Uint8Array(),
            bodyText: "",
          }))._tag,
          "not_found",
        );
        // Retried cleanup is harmless and cannot affect unrelated tasks.
        yield* tasks.deleteForThread(threadId);
        assert.sameMembers(
          (yield* tasks.list()).tasks.map((task) => task.id),
          remainingIds,
        );
      }),
  );

  it.effect.each(["archive", "thread delete", "project delete"] as const)(
    "%s releases the thread's devices and keeps them booted",
    (lifecycle) =>
      Effect.gen(function* () {
        const projects = yield* ProjectService.ProjectService;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const devices = yield* DeviceService.DeviceService;
        yield* devices.configure({ enabled: true, agentAccessEnabled: true });
        const projectId = ProjectId.make(`device-cleanup-project:${lifecycle}`);
        const threadId = ThreadId.make(`device-cleanup-thread:${lifecycle}`);
        const otherThreadId = ThreadId.make(`device-surviving-thread:${lifecycle}`);
        yield* projects.create({
          commandId: CommandId.make(`device-cleanup-create-project:${lifecycle}`),
          projectId,
          title: "Device cleanup",
          workspaceRoot: `/work/device-cleanup/${lifecycle}`,
        });
        for (const id of [threadId, otherThreadId]) {
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`device-cleanup-create:${id}`),
            createdBy: "user",
            creationSource: "web",
            threadId: id,
            projectId: id === threadId ? projectId : ProjectId.make("device-cleanup-other-project"),
            title: "Device user",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          yield* devices.open({ threadId: id, deviceId: "phone", platform: "ios" });
        }
        const otherSessions = yield* devices.sessionsForThread(otherThreadId);

        const commandId = CommandId.make(`device-cleanup:${lifecycle}`);
        if (lifecycle === "project delete") {
          yield* projects.delete({ commandId, projectId, force: true });
        } else {
          yield* orchestrator.dispatch({
            type: lifecycle === "archive" ? "thread.archive" : "thread.delete",
            commandId,
            threadId,
          });
        }
        yield* worker.drain();

        assert.deepEqual(yield* devices.sessionsForThread(threadId), []);
        assert.deepEqual(yield* devices.sessionsForThread(otherThreadId), otherSessions);
        assert.isTrue((yield* devices.state).devices[0]?.booted);
      }),
  );

  it.effect.each(["no fork", "a live fork"] as const)(
    "a queued edit's cleanup keeps a file earlier history still shows, with %s",
    (fork) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const config = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const key = `queued-edit-shared-file-${fork.replaceAll(" ", "-")}`;
        const threadId = ThreadId.make(key);
        const storedFile = (name: string) =>
          ({
            type: "image",
            id: createAttachmentId(threadId)!,
            name: `${name}.png`,
            mimeType: "image/png",
            sizeBytes: 5,
          }) as const;
        const shared = storedFile("shared");
        const dropped = storedFile("dropped");
        const filePath = (file: typeof shared) =>
          path.join(config.attachmentsDir, `${file.id}.png`);
        yield* fileSystem.writeFileString(filePath(shared), "bytes");
        yield* fileSystem.writeFileString(filePath(dropped), "bytes");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`${key}:create`),
          createdBy: "user",
          creationSource: "web",
          threadId,
          projectId: ProjectId.make("queued-edit-shared-file-project"),
          title: "Shared file",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        const writeRun = Effect.fn("test.writeQueuedEditRun")(function* (input: {
          readonly name: string;
          readonly ordinal: number;
          readonly status: "completed" | "queued";
          readonly attachments: ReadonlyArray<typeof shared>;
        }) {
          const now = yield* DateTime.now;
          const runId = RunId.make(`${key}:${input.name}`);
          const messageId = MessageId.make(`${key}:${input.name}`);
          const completed = input.status === "completed";
          yield* eventSink.write({
            events: [
              {
                id: EventId.make(`${key}:${input.name}:run`),
                type: "run.created",
                threadId,
                runId,
                occurredAt: now,
                payload: {
                  id: runId,
                  threadId,
                  ordinal: input.ordinal,
                  providerInstanceId: modelSelection.instanceId,
                  modelSelection,
                  providerThreadId: null,
                  userMessageId: messageId,
                  rootNodeId: null,
                  activeAttemptId: null,
                  status: input.status,
                  requestedAt: now,
                  startedAt: completed ? now : null,
                  completedAt: completed ? now : null,
                  checkpointId: null,
                  contextHandoffId: null,
                },
              },
              {
                id: EventId.make(`${key}:${input.name}:message`),
                type: "message.updated",
                threadId,
                runId,
                occurredAt: now,
                payload: {
                  id: messageId,
                  threadId,
                  runId,
                  nodeId: null,
                  role: "user",
                  text: `Send ${input.name} work`,
                  attachments: input.attachments,
                  streaming: false,
                  createdBy: "user",
                  creationSource: "web",
                  createdAt: now,
                  updatedAt: now,
                },
              },
            ],
          });
          return runId;
        });

        const sourceRunId = yield* writeRun({
          name: "source",
          ordinal: 1,
          status: "completed",
          attachments: [shared],
        });
        if (fork !== "no fork") {
          const forkThreadId = ThreadId.make(`${key}:fork`);
          yield* orchestrator.dispatch({
            type: "thread.fork",
            commandId: CommandId.make(`${key}:fork`),
            sourceThreadId: threadId,
            targetThreadId: forkThreadId,
            sourcePoint: { type: "run", runId: sourceRunId },
            createdBy: "user",
            creationSource: "web",
          });
        }
        const queuedRunId = yield* writeRun({
          name: "queued",
          ordinal: 2,
          status: "queued",
          attachments: [shared, dropped],
        });
        yield* orchestrator.dispatch({
          type: "queued-run.edit",
          commandId: CommandId.make(`${key}:edit`),
          threadId,
          runId: queuedRunId,
          text: "Send queued work without files",
          attachments: [],
        });
        yield* worker.drain();

        assert.isFalse(yield* fileSystem.exists(filePath(dropped)));
        assert.equal(yield* fileSystem.readFileString(filePath(shared)), "bytes");

        if (fork !== "no fork") {
          const laterRunId = yield* writeRun({
            name: "later",
            ordinal: 3,
            status: "completed",
            attachments: [shared],
          });
          const laterForkId = ThreadId.make(`${key}:later-fork`);
          yield* orchestrator.dispatch({
            type: "thread.fork",
            commandId: CommandId.make(`${key}:later-fork`),
            sourceThreadId: threadId,
            targetThreadId: laterForkId,
            sourcePoint: { type: "run", runId: laterRunId },
            createdBy: "user",
            creationSource: "web",
          });
          for (const id of [threadId, laterForkId]) {
            yield* orchestrator.dispatch({
              type: "thread.delete",
              commandId: CommandId.make(`${key}:delete:${id}`),
              threadId: id,
            });
            yield* worker.drain();
            assert.equal(yield* fileSystem.readFileString(filePath(shared)), "bytes");
          }
          yield* orchestrator.dispatch({
            type: "thread.delete",
            commandId: CommandId.make(`${key}:delete-first-fork`),
            threadId: ThreadId.make(`${key}:fork`),
          });
          yield* worker.drain();
          assert.isFalse(yield* fileSystem.exists(filePath(shared)));
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("waits for an in-flight thread update before planning deletion", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const projectId = ProjectId.make("runtime-project-delete-concurrent");
      const threadId = ThreadId.make("runtime-thread-delete-concurrent");
      const updateCommandId = CommandId.make("runtime-thread-delete-concurrent-update");
      yield* projects.create({
        commandId: CommandId.make("runtime-project-delete-concurrent-create"),
        projectId,
        title: "Concurrent deletion",
        workspaceRoot: "/work/concurrent-deletion",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("runtime-thread-delete-concurrent-create"),
        createdBy: "user",
        creationSource: "web",
        threadId,
        projectId,
        title: "Original title",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });

      const updateReady = yield* Deferred.make<void>();
      const releaseUpdate = yield* Deferred.make<void>();
      const deletionQueued = yield* Deferred.make<void>();
      const commitCommand = eventSink.commitCommand;
      const withLock = executor.withLock;
      let threadLockRequests = 0;
      const commitSpy = vi
        .spyOn(eventSink, "commitCommand")
        .mockImplementation((input) =>
          input.commandId === updateCommandId
            ? Deferred.succeed(updateReady, undefined).pipe(
                Effect.andThen(Deferred.await(releaseUpdate)),
                Effect.andThen(commitCommand(input)),
              )
            : commitCommand(input),
        );
      const observeLock: ThreadCommandExecutor.ThreadCommandExecutor["Service"]["withLock"] = (
        key,
        effect,
      ) => {
        if (key !== threadId || ++threadLockRequests !== 2) return withLock(key, effect);
        return Deferred.succeed(deletionQueued, undefined).pipe(
          Effect.andThen(withLock(key, effect)),
        );
      };
      const lockSpy = vi.spyOn(executor, "withLock").mockImplementation(observeLock);
      yield* Effect.gen(function* () {
        const updateFiber = yield* orchestrator
          .dispatch({
            type: "thread.metadata.update",
            commandId: updateCommandId,
            threadId,
            title: "Updated before deletion",
          })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Effect.raceFirst(
          Deferred.await(updateReady),
          Fiber.join(updateFiber).pipe(
            Effect.andThen(Effect.die("The update completed before reaching its commit barrier.")),
          ),
        );
        const deleteFiber = yield* projects
          .delete({
            commandId: CommandId.make("runtime-project-delete-concurrent-delete"),
            projectId,
            force: true,
          })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Effect.raceFirst(
          Deferred.await(deletionQueued),
          Fiber.join(deleteFiber).pipe(
            Effect.andThen(Effect.die("Project deletion bypassed the in-flight thread command.")),
          ),
        );
        yield* Deferred.succeed(releaseUpdate, undefined);
        yield* Fiber.join(updateFiber);
        const deletedProject = yield* Fiber.join(deleteFiber);
        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.isNotNull(deletedProject.deletedAt);
        assert.isNotNull(projection.thread.deletedAt);
        assert.equal(projection.thread.title, "Updated before deletion");
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            commitSpy.mockRestore();
            lockSpy.mockRestore();
          }),
        ),
      );
    }),
  );

  it.effect("deleted sources keep the html_render pages any live fork shows", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const fileSystem = yield* FileSystem.FileSystem;
      const projectId = ProjectId.make("html-fork-project");
      const sourceThreadId = ThreadId.make("html-fork-source");
      const forkThreadId = ThreadId.make("html-fork-target");
      yield* projects.create({
        commandId: CommandId.make("html-fork-project"),
        projectId,
        title: "Page family",
        workspaceRoot: "/work/html-fork",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("html-fork-create"),
        threadId: sourceThreadId,
        projectId,
        title: "Page source",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      const inherited = yield* writeHtmlRenderRun({
        threadId: sourceThreadId,
        key: "inherited",
        ordinal: 1,
      });
      const fork = (sourceThreadId: ThreadId, runId: RunId, targetThreadId: ThreadId) =>
        orchestrator.dispatch({
          type: "thread.fork",
          commandId: CommandId.make(`html-fork:${targetThreadId}`),
          sourceThreadId,
          targetThreadId,
          sourcePoint: { type: "run", runId },
          createdBy: "user",
          creationSource: "web",
        });
      yield* fork(sourceThreadId, inherited.runId, forkThreadId);
      const forkPage = yield* writeHtmlRenderRun({
        threadId: forkThreadId,
        key: "fork",
        ordinal: 1,
      });
      const [first, second] = [ThreadId.make("html-fork-first"), ThreadId.make("html-fork-second")];
      yield* fork(forkThreadId, forkPage.runId, first);
      // Project deletion goes newest first, so it reaches `second` before `first`.
      yield* TestClock.adjust("1 second");
      yield* fork(forkThreadId, forkPage.runId, second);
      const firstRun = yield* writeHtmlRenderRun({ threadId: first, key: "first", ordinal: 1 });
      const later = yield* writeHtmlRenderRun({
        threadId: sourceThreadId,
        key: "later",
        ordinal: 2,
      });
      const deleteThread = (threadId: ThreadId) =>
        orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make(`html-fork-delete:${threadId}`),
          threadId,
        });
      const pagesOnDisk = Effect.gen(function* () {
        yield* worker.drain();
        return yield* Effect.forEach([inherited, forkPage, later], (page) =>
          fileSystem.exists(page.pagePath),
        );
      });
      yield* deleteThread(forkThreadId);
      yield* deleteThread(sourceThreadId);
      assert.deepEqual(yield* pagesOnDisk, [true, true, false]);

      // `first` still shows the deleted source's inherited response, but nothing shows its later one.
      yield* fork(sourceThreadId, inherited.runId, ThreadId.make("html-fork-of-inherited"));
      const forkOfUnshown = yield* fork(
        sourceThreadId,
        later.runId,
        ThreadId.make("html-fork-of-unshown"),
      ).pipe(Effect.flip);
      assert.include(String("cause" in forkOfUnshown && forkOfUnshown.cause), "was deleted");

      // `first`'s delete pauses after reading what to free. A fork of it and the project delete,
      // which reaches `second`, must each wait on a lock it holds rather than decide on the same
      // state; `blocked` hears each request for one.
      const firstPlanned = yield* Deferred.make<void>();
      const releaseFirst = yield* Deferred.make<void>();
      const blocked = yield* Queue.unbounded<void>();
      const readAttachmentIds = projections.getThreadAttachmentIds;
      const attachmentSpy = vi
        .spyOn(projections, "getThreadAttachmentIds")
        .mockImplementation((threadId) =>
          threadId === first
            ? readAttachmentIds(threadId).pipe(
                Effect.tap(() => Deferred.succeed(firstPlanned, undefined)),
                Effect.tap(() => Deferred.await(releaseFirst)),
              )
            : readAttachmentIds(threadId),
        );
      const deletionHeld = yield* Ref.make(false);
      const requestsHeld = (held: Effect.Effect<boolean>) =>
        Effect.all([Deferred.isDone(firstPlanned), held]).pipe(
          Effect.flatMap(([planned, isHeld]) =>
            planned && isHeld ? Queue.offer(blocked, undefined) : Effect.void,
          ),
        );
      const { withLock, withDeletionLock } = executor;
      const observeLock: ThreadCommandExecutor.ThreadCommandExecutor["Service"]["withLock"] = (
        key,
        effect,
      ) => requestsHeld(Effect.succeed(key === first)).pipe(Effect.andThen(withLock(key, effect)));
      const observeDeletion: ThreadCommandExecutor.ThreadCommandExecutor["Service"]["withDeletionLock"] =
        (effect) =>
          requestsHeld(Ref.get(deletionHeld)).pipe(
            Effect.andThen(
              withDeletionLock(
                Ref.set(deletionHeld, true).pipe(
                  Effect.andThen(effect),
                  Effect.ensuring(Ref.set(deletionHeld, false)),
                ),
              ),
            ),
          );
      const lockSpy = vi.spyOn(executor, "withLock").mockImplementation(observeLock);
      const deletionSpy = vi
        .spyOn(executor, "withDeletionLock")
        .mockImplementation(observeDeletion);
      const forkOfDeleted = yield* Effect.gen(function* () {
        const firstFiber = yield* deleteThread(first).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Deferred.await(firstPlanned);
        const forkFiber = yield* fork(first, firstRun.runId, ThreadId.make("html-fork-late")).pipe(
          Effect.match({
            onSuccess: () => "created",
            onFailure: (error) => ("cause" in error ? String(error.cause) : error._tag),
          }),
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Effect.raceFirst(Queue.take(blocked), Fiber.await(forkFiber));
        const projectFiber = yield* projects
          .delete({ commandId: CommandId.make("html-fork-project-delete"), projectId, force: true })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Effect.raceFirst(Queue.take(blocked), Fiber.await(projectFiber));
        yield* Deferred.succeed(releaseFirst, undefined);
        yield* Fiber.join(firstFiber);
        yield* Fiber.join(projectFiber);
        return yield* Fiber.join(forkFiber);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            lockSpy.mockRestore();
            deletionSpy.mockRestore();
            attachmentSpy.mockRestore();
          }),
        ),
      );
      assert.deepEqual(
        { afterLastForks: yield* pagesOnDisk, forkOfDeleted },
        { afterLastForks: [false, false, false], forkOfDeleted: `Thread ${first} was deleted.` },
      );
    }),
  );
});

const layerSharedApplicationDataPlaneTest = Layer.mergeAll(
  layerProjectionReplayTest,
  layerBaseRuntime,
).pipe(
  Layer.provideMerge(layerProjectServiceTest),
  Layer.provide(layerGitWorkflowTest),
  Layer.provide(McpSessionRegistryTestkit.layer),
  Layer.provide(McpProviderSessions.layer),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(layerCheckpointStoreTest),
  Layer.provide(layerServerConfig),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(layerTestProviderInstanceRegistry),
  Layer.provide(layerPlatformTest),
);

it.layer(layerTest)("OrchestrationV2LayerLive", (it) => {
  const seedFailingRollbackThread = (name: string) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make(name);
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${name}-create`),
        threadId,
        projectId: ProjectId.make(`${name}-project`),
        title: "Rollback failure",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: `/tmp/t3-${name}`,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${name}-message`),
        threadId,
        messageId: MessageId.make(`${name}-message`),
        text: "Create the provider thread and checkpoint scope.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      const scope = (yield* orchestrator.getThreadProjection(threadId)).checkpointScopes[0]!;
      const now = yield* DateTime.now;
      const checkpointId = CheckpointId.make(`${name}-checkpoint`);
      yield* eventSink.write({
        commandId: CommandId.make(`${name}-seed`),
        events: [
          {
            id: EventId.make(`${name}-checkpoint-event`),
            type: "checkpoint.captured",
            threadId,
            occurredAt: now,
            payload: {
              id: checkpointId,
              threadId,
              scopeId: scope.id,
              runId: null,
              nodeId: scope.nodeId,
              parentCheckpointId: null,
              ordinalWithinScope: 0,
              appRunOrdinal: null,
              ref: CheckpointRef.make(`refs/t3/${name}`),
              status: "ready",
              files: [],
              capturedAt: now,
            },
          },
        ],
      });
      yield* outbox.cancelUnsettled({
        threadId,
        effectTypes: ["provider-turn.start"],
        reason: "not under test",
      });
      return {
        threadId,
        rollback: (commandId: CommandId) =>
          orchestrator.dispatch({
            type: "checkpoint.rollback",
            commandId,
            threadId,
            checkpointId,
            scopeId: scope.id,
            restoreFiles: false,
          }),
      };
    });

  it.effect("projects a rollback that fails every attempt and clears it on the next one", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const { threadId, rollback } = yield* seedFailingRollbackThread("runtime-rollback-failure");

      const rollbackCommandId = CommandId.make("runtime-rollback-failure-rollback");
      yield* rollback(rollbackCommandId);
      for (let attempt = 0; attempt < 5; attempt++) {
        yield* worker.drain();
        yield* TestClock.adjust("30 seconds");
      }

      const [rollbackEffect] = yield* outbox.listByCommandId(rollbackCommandId);
      assert.equal(rollbackEffect?.status, "failed");
      const failed = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(failed.thread.rollbackFailure, {
        requestId: rollbackCommandId,
        message: ROLLBACK_FAILED_MESSAGE,
      });

      yield* rollback(CommandId.make("runtime-rollback-failure-retry"));
      const retried = yield* orchestrator.getThreadProjection(threadId);
      assert.isNull(retried.thread.rollbackFailure);
    }),
  );

  it.effect("captures and repeatedly rewinds non-Git conversations without losing run links", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-non-git-rewind-" });
      const threadId = ThreadId.make("runtime-non-git-rewind");
      const rollbackThread = vi.fn(
        ({ providerThread }: ProviderAdapter.ProviderAdapterRollbackThreadInput) =>
          Effect.succeed({
            providerThread: {
              ...providerThread,
              nativeThreadRef: {
                driver,
                nativeId: "rewound-native-thread",
                strength: "strong" as const,
              },
            },
          }),
      );
      const sessionSpy = vi.spyOn(sessions, "open").mockReturnValue(
        Effect.succeed({
          rollbackThread,
        } as unknown as ProviderAdapter.ProviderAdapterSessionRuntime),
      );
      yield* Effect.addFinalizer(() => Effect.sync(() => sessionSpy.mockRestore()));
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("non-git-create"),
        createdBy: "user",
        creationSource: "web",
        threadId,
        projectId: ProjectId.make("non-git-project"),
        title: "Non-Git rewind",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
      });

      const completeMessage = (name: string) =>
        Effect.gen(function* () {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(name),
            createdBy: "user",
            creationSource: "web",
            threadId,
            messageId: MessageId.make(name),
            text: name,
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
          const projection = yield* orchestrator.getThreadProjection(threadId);
          const run = projection.runs.find((candidate) => candidate.userMessageId === name)!;
          const node = projection.nodes.find((candidate) => candidate.id === run.rootNodeId)!;
          const providerThread = projection.providerThreads.find(
            (candidate) => candidate.id === run.providerThreadId,
          )!;
          const now = yield* DateTime.now;
          const commandId = CommandId.make(`${name}-complete`);
          // The provider completion is the fixture boundary; capture and rollback use real effects.
          yield* outbox.cancelUnsettled({
            threadId,
            effectTypes: ["provider-turn.start"],
            reason: "provider completion supplied by fixture",
          });
          yield* eventSink.writeWithEffects({
            commandId,
            events: [
              {
                id: EventId.make(`${name}-run`),
                type: "run.updated",
                threadId,
                runId: run.id,
                occurredAt: now,
                payload: { ...run, status: "waiting", startedAt: now },
              },
              {
                id: EventId.make(`${name}-node`),
                type: "node.updated",
                threadId,
                runId: run.id,
                nodeId: node.id,
                occurredAt: now,
                payload: { ...node, status: "completed", completedAt: now },
              },
              {
                id: EventId.make(`${name}-turn`),
                type: "provider-turn.updated",
                threadId,
                runId: run.id,
                occurredAt: now,
                payload: {
                  id: ProviderTurnId.make(`${name}-turn`),
                  providerThreadId: providerThread.id,
                  nodeId: node.id,
                  runAttemptId: run.activeAttemptId,
                  nativeTurnRef: null,
                  ordinal: run.ordinal,
                  status: "completed",
                  startedAt: now,
                  completedAt: now,
                },
              },
            ],
            effects: [
              {
                id: `${name}-capture`,
                commandId,
                threadId,
                request: {
                  type: "checkpoint.capture",
                  runId: run.id,
                  scopeId: node.checkpointScopeId!,
                },
              },
            ],
          });
          yield* worker.drain();
          const captured = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(
            captured.runs.find((candidate) => candidate.id === run.id)?.status,
            "completed",
          );
          const checkpoint = captured.checkpoints.find((candidate) => candidate.runId === run.id)!;
          assert.equal(checkpoint.status, "missing");
          return { run, checkpoint };
        });

      const first = yield* completeMessage("non-git-first");
      const second = yield* completeMessage("non-git-second");
      const before = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        before.checkpoints.find((checkpoint) => checkpoint.id === first.checkpoint.id)?.runId,
        first.run.id,
        "capturing a later run must preserve the earlier checkpoint's run link",
      );
      const baseline = before.checkpoints.find(
        (checkpoint) => checkpoint.ordinalWithinScope === 0,
      )!;
      assert.equal(baseline.status, "missing");
      for (const checkpoint of [baseline, first.checkpoint]) {
        for (const restoreFiles of [undefined, true]) {
          const commandId = CommandId.make(`non-git-files-${checkpoint.id}-${restoreFiles}`);
          yield* orchestrator
            .dispatch({
              type: "checkpoint.rollback",
              commandId,
              threadId,
              checkpointId: checkpoint.id,
              scopeId: checkpoint.scopeId,
              ...(restoreFiles === undefined ? {} : { restoreFiles }),
            })
            .pipe(Effect.flip);
          assert.deepEqual(yield* outbox.listByCommandId(commandId), []);
        }
      }
      assert.equal(rollbackThread.mock.calls.length, 0);

      const rewind = (name: string) =>
        Effect.gen(function* () {
          const commandId = CommandId.make(name);
          yield* orchestrator.dispatch({
            type: "checkpoint.rollback",
            commandId,
            threadId,
            checkpointId: baseline.id,
            scopeId: baseline.scopeId,
            restoreFiles: false,
          });
          yield* worker.drain();
          assert.deepEqual(
            (yield* outbox.listByCommandId(commandId)).map((effect) => effect.status),
            ["succeeded"],
          );
          const projection = yield* orchestrator.getThreadProjection(threadId);
          assert.ok(projection.runs.every((run) => run.status === "rolled_back"));
          assert.isNull(projection.providerThreads[0]!.lastRunOrdinal);
          assert.equal(
            projection.providerThreads[0]!.nativeThreadRef?.nativeId,
            "rewound-native-thread",
          );
          assert.isNull(projection.thread.rollbackFailure);
        });

      yield* rewind("non-git-rewind-first");
      assert.equal(rollbackThread.mock.calls[0]![0].target.type, "thread_start");
      assert.isFalse(rollbackThread.mock.calls[0]![0].restoreFiles);
      assert.deepEqual(
        rollbackThread.mock.calls[0]![0].providerThreadTurns.map((turn) => turn.id),
        [ProviderTurnId.make("non-git-first-turn"), ProviderTurnId.make("non-git-second-turn")],
      );
      const discardedCommandId = CommandId.make("non-git-discarded-target");
      yield* orchestrator
        .dispatch({
          type: "checkpoint.rollback",
          commandId: discardedCommandId,
          threadId,
          checkpointId: second.checkpoint.id,
          scopeId: second.checkpoint.scopeId,
          restoreFiles: false,
        })
        .pipe(Effect.flip);
      assert.deepEqual(yield* outbox.listByCommandId(discardedCommandId), []);
      assert.equal(rollbackThread.mock.calls.length, 1);

      const resent = yield* completeMessage("non-git-resent");
      assert.isAbove(resent.run.ordinal, second.run.ordinal);
      yield* rewind("non-git-rewind-again");
      assert.equal(rollbackThread.mock.calls.length, 2);
      assert.equal(rollbackThread.mock.calls[1]![0].target.type, "thread_start");
      assert.deepEqual(
        rollbackThread.mock.calls[1]![0].providerThreadTurns.map((turn) => turn.id),
        [ProviderTurnId.make("non-git-resent-turn")],
      );
    }).pipe(Effect.provide(Layer.merge(Layer.fresh(layerTest), NodeServices.layer))),
  );

  it.effect("rejects non-ready rollback targets before persisting events or effects", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("runtime-rollback-readiness");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-rollback-readiness-create"),
        threadId,
        projectId: ProjectId.make("runtime-rollback-readiness-project"),
        title: "Rollback readiness",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-rollback-readiness-message"),
        threadId,
        messageId: MessageId.make("runtime-rollback-readiness-message"),
        text: "Create the provider thread and checkpoint scope.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const scope = projection.checkpointScopes[0]!;
      const now = yield* DateTime.now;

      for (const status of ["missing", "error", "stale", "ready"] as const) {
        const checkpointId = CheckpointId.make("runtime-rollback-checkpoint");
        const commandId = CommandId.make(`runtime-rollback-${status}`);
        yield* eventSink.write({
          commandId: CommandId.make(`runtime-rollback-${status}-seed`),
          events: [
            {
              id: EventId.make(`runtime-rollback-${status}-event`),
              type: "checkpoint.captured",
              threadId,
              occurredAt: now,
              payload: {
                id: checkpointId,
                threadId,
                scopeId: scope.id,
                runId: null,
                nodeId: scope.nodeId,
                parentCheckpointId: null,
                ordinalWithinScope: 0,
                appRunOrdinal: null,
                ref: CheckpointRef.make(`refs/t3/runtime-rollback-${status}`),
                status,
                files: [],
                capturedAt: now,
              },
            },
          ],
        });
        const previousSequence = yield* orchestrator.getThreadEventSequence(threadId);
        const rollback = orchestrator.dispatch({
          type: "checkpoint.rollback",
          commandId,
          threadId,
          checkpointId,
          scopeId: scope.id,
        });

        if (status === "ready") {
          const accepted = yield* rollback;
          assert.deepEqual(
            accepted.storedEvents.map((stored) => stored.event.type),
            ["thread.metadata-updated", "checkpoint.rollback-requested"],
          );
          assert.deepEqual(
            (yield* outbox.listByCommandId(commandId)).map((effect) => effect.request.type),
            ["provider-thread.rollback"],
          );
          const path = yield* Path.Path.pipe(
            Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          );
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("runtime-rollback-ancestor-create"),
            threadId: ThreadId.make("runtime-rollback-ancestor"),
            projectId: ProjectId.make("runtime-rollback-readiness-project"),
            title: "Ancestor workspace owner",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: path.dirname(process.cwd()),
          });
          const overlapCommandId = CommandId.make("runtime-rollback-overlap");
          const overlapSequence = yield* orchestrator.getThreadEventSequence(threadId);
          const overlap = yield* orchestrator
            .dispatch({
              type: "checkpoint.rollback",
              commandId: overlapCommandId,
              threadId,
              checkpointId,
              scopeId: scope.id,
            })
            .pipe(Effect.flip);
          assert.match(String(overlap.cause), /isolated worktree/);
          assert.equal(yield* orchestrator.getThreadEventSequence(threadId), overlapSequence);
          assert.deepEqual(yield* outbox.listByCommandId(overlapCommandId), []);
          yield* orchestrator.dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make("runtime-rollback-share"),
            threadId,
            worktreePath: null,
          });
          const sharedCommandId = CommandId.make("runtime-rollback-shared");
          const sequence = yield* orchestrator.getThreadEventSequence(threadId);
          const shared = yield* orchestrator
            .dispatch({
              type: "checkpoint.rollback",
              commandId: sharedCommandId,
              threadId,
              checkpointId,
              scopeId: scope.id,
            })
            .pipe(Effect.flip);
          assert.match(String(shared.cause), /isolated worktree/);
          assert.equal(yield* orchestrator.getThreadEventSequence(threadId), sequence);
          assert.deepEqual(yield* outbox.listByCommandId(sharedCommandId), []);
          const conversationOnly = yield* orchestrator.dispatch({
            type: "checkpoint.rollback",
            commandId: CommandId.make("runtime-rollback-conversation"),
            threadId,
            checkpointId,
            scopeId: scope.id,
            restoreFiles: false,
          });
          assert.deepEqual(
            conversationOnly.storedEvents.map((stored) => stored.event.type),
            ["thread.metadata-updated", "checkpoint.rollback-requested"],
          );
          yield* orchestrator.dispatch({
            type: "thread.delete",
            commandId: CommandId.make("runtime-rollback-delete"),
            threadId,
          });
          const deletedCommandId = CommandId.make("runtime-rollback-deleted");
          const deletedSequence = yield* orchestrator.getThreadEventSequence(threadId);
          const deleted = yield* orchestrator
            .dispatch({
              type: "checkpoint.rollback",
              commandId: deletedCommandId,
              threadId,
              checkpointId,
              scopeId: scope.id,
              restoreFiles: false,
            })
            .pipe(Effect.flip);
          assert.instanceOf(deleted, Orchestrator.OrchestratorDispatchError);
          assert.equal(deleted.cause, `Thread ${threadId} is deleted.`);
          assert.equal(yield* orchestrator.getThreadEventSequence(threadId), deletedSequence);
          assert.deepEqual(yield* outbox.listByCommandId(deletedCommandId), []);
        } else {
          const error = yield* rollback.pipe(Effect.flip);
          assert.instanceOf(error, Orchestrator.OrchestratorDispatchError);
          assert.equal(
            error.cause,
            `Checkpoint ${checkpointId} is ${status} and cannot be restored.`,
          );
          assert.equal(yield* orchestrator.getThreadEventSequence(threadId), previousSequence);
          assert.deepEqual(
            yield* eventSink.readByCommandId({ commandId }).pipe(Stream.runCollect),
            [],
          );
          assert.deepEqual(yield* outbox.listByCommandId(commandId), []);
          if (status === "error") {
            // A failed capture still pins the conversation.
            const conversationCommandId = CommandId.make("runtime-rollback-error-conversation");
            const conversationOnly = yield* orchestrator.dispatch({
              type: "checkpoint.rollback",
              commandId: conversationCommandId,
              threadId,
              checkpointId,
              scopeId: scope.id,
              restoreFiles: false,
            });
            assert.deepEqual(
              conversationOnly.storedEvents.map((stored) => stored.event.type),
              ["thread.metadata-updated", "checkpoint.rollback-requested"],
            );
            assert.deepEqual(
              (yield* outbox.listByCommandId(conversationCommandId)).map(
                (effect) => effect.request.type,
              ),
              ["provider-thread.rollback"],
            );
          }
        }
      }
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect("starts an idle thread's queued run while another thread's lock is busy", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const now = yield* DateTime.now;
      const startRun = Effect.fnUntraced(function* (threadId: ThreadId) {
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${threadId}:create`),
          threadId,
          projectId: ProjectId.make("runtime-run-end-isolation-project"),
          title: threadId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${threadId}:first`),
          threadId,
          messageId: MessageId.make(`${threadId}:first`),
          text: "Start work.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        yield* eventSink.write({
          commandId: CommandId.make(`${threadId}:running`),
          events: [
            {
              id: EventId.make(`${threadId}:running-event`),
              type: "run.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "running", startedAt: now },
            },
          ],
        });
        return run;
      });
      const endRun = (run: OrchestrationV2Run) =>
        eventSink.write({
          commandId: CommandId.make(`${run.threadId}:completed`),
          events: [
            {
              id: EventId.make(`${run.threadId}:completed-event`),
              type: "run.updated",
              threadId: run.threadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "completed", startedAt: now, completedAt: now },
            },
          ],
        });
      const busyThreadId = ThreadId.make("runtime-run-end-isolation-busy");
      const idleThreadId = ThreadId.make("runtime-run-end-isolation-idle");
      const busyRun = yield* startRun(busyThreadId);
      const idleRun = yield* startRun(idleThreadId);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${idleThreadId}:queue`),
        threadId: idleThreadId,
        messageId: MessageId.make(`${idleThreadId}:queued`),
        text: "Run this after the current turn.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
      });
      const queuedRun = (yield* orchestrator.getThreadProjection(idleThreadId)).runs.find(
        (run) => run.status === "queued",
      );
      assert.isDefined(queuedRun);

      const queuedRunStarted = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === queuedRun.id &&
            event.payload.status !== "queued",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      // Stands in for a long send or delegated bookkeeping holding the busy thread's lock.
      const lockHeld = yield* Deferred.make<void>();
      const releaseBusyLock = yield* Deferred.make<void>();
      const busyLock = yield* executor
        .withLock(
          busyThreadId,
          Deferred.succeed(lockHeld, undefined).pipe(
            Effect.andThen(Deferred.await(releaseBusyLock)),
          ),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(lockHeld);

      yield* endRun(busyRun);
      yield* endRun(idleRun);
      yield* Fiber.join(queuedRunStarted);
      yield* Deferred.succeed(releaseBusyLock, undefined);
      yield* Fiber.join(busyLock);
    }),
  );

  it.effect("releases restart holds past a stopped run for unattended messages only", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("runtime-restart-holds-stopped-run");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${threadId}:create`),
        threadId,
        projectId: ProjectId.make("runtime-run-end-isolation-project"),
        title: threadId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${threadId}:first`),
        threadId,
        messageId: MessageId.make(`${threadId}:first`),
        text: "Start work.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      const activeRun = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      yield* eventSink.write({
        commandId: CommandId.make(`${threadId}:running`),
        events: [
          {
            id: EventId.make(`${threadId}:running-event`),
            type: "run.updated",
            threadId,
            runId: activeRun.id,
            occurredAt: now,
            payload: { ...activeRun, status: "running", startedAt: now },
          },
        ],
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make(`${threadId}:agent-cmd`),
        threadId,
        messageId: MessageId.make(`${threadId}:agent`),
        text: "Agent follow-up.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${threadId}:person-cmd`),
        threadId,
        messageId: MessageId.make(`${threadId}:person`),
        text: "Person follow-up.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
      });
      const before = yield* orchestrator.getThreadProjection(threadId);
      const agentRun = before.runs.find(
        (run) => run.userMessageId === MessageId.make(`${threadId}:agent`),
      )!;
      const userRun = before.runs.find(
        (run) => run.userMessageId === MessageId.make(`${threadId}:person`),
      )!;
      yield* eventSink.write({
        commandId: CommandId.make(`${threadId}:restart-holds`),
        events: [agentRun, userRun].map((run) => ({
          id: EventId.make(`${run.id}:restart-hold`),
          type: "run.updated" as const,
          threadId,
          runId: run.id,
          occurredAt: now,
          payload: {
            ...run,
            queueHeld: true,
            queueHoldReason: "restart" as const,
            queueHeldAt: now,
          },
        })),
      });
      const agentStarted = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === agentRun.id &&
            event.payload.status !== "queued",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* eventSink.write({
        commandId: CommandId.make(`${threadId}:stop`),
        events: [
          {
            id: EventId.make(`${threadId}:stop-item`),
            type: "turn-item.updated",
            threadId,
            runId: activeRun.id,
            nodeId: activeRun.rootNodeId!,
            occurredAt: now,
            payload: {
              id: TurnItemId.make(`${threadId}:stop`),
              type: "run_interrupt_request",
              threadId,
              runId: activeRun.id,
              nodeId: activeRun.rootNodeId,
              providerThreadId: activeRun.providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 99,
              status: "completed",
              title: "Interrupt requested",
              message: "Stop",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          },
          {
            id: EventId.make(`${threadId}:cancelled-event`),
            type: "run.updated",
            threadId,
            runId: activeRun.id,
            occurredAt: now,
            payload: { ...activeRun, status: "cancelled", startedAt: now, completedAt: now },
          },
        ],
      });
      yield* Fiber.join(agentStarted);
      const after = yield* orchestrator.getThreadProjection(threadId);
      const heldUserRun = after.runs.find((run) => run.id === userRun.id)!;
      assert.equal(heldUserRun.status, "queued");
      assert.isTrue(
        heldUserRun.queueHeld,
        "a person's own restart-held message still waits behind the Stop",
      );
    }),
  );

  it.effect("queues a new immediate send behind an already queued run", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("runtime-queue-jump-behind-held");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${threadId}:create`),
        threadId,
        projectId: ProjectId.make("runtime-run-end-isolation-project"),
        title: threadId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${threadId}:first`),
        threadId,
        messageId: MessageId.make(`${threadId}:first`),
        text: "Start work.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      const activeRun = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      yield* eventSink.write({
        commandId: CommandId.make(`${threadId}:running`),
        events: [
          {
            id: EventId.make(`${threadId}:running-event`),
            type: "run.updated",
            threadId,
            runId: activeRun.id,
            occurredAt: now,
            payload: { ...activeRun, status: "running", startedAt: now },
          },
        ],
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${threadId}:person-cmd`),
        threadId,
        messageId: MessageId.make(`${threadId}:person`),
        text: "Person follow-up.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
      });
      const personRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.userMessageId === MessageId.make(`${threadId}:person`),
      )!;
      yield* eventSink.write({
        commandId: CommandId.make(`${threadId}:restart-hold`),
        events: [
          {
            id: EventId.make(`${personRun.id}:restart-hold`),
            type: "run.updated" as const,
            threadId,
            runId: personRun.id,
            occurredAt: now,
            payload: {
              ...personRun,
              queueHeld: true,
              queueHoldReason: "restart" as const,
              queueHeldAt: now,
            },
          },
        ],
      });
      // Stop the active run and let the drain start the held run, then seed the
      // live orphan state directly: that run queued again with nothing active,
      // which is where the production queue sat while newer sends jumped it.
      const personStarted = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === personRun.id &&
            event.payload.status !== "queued",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* eventSink.write({
        commandId: CommandId.make(`${threadId}:cancelled`),
        events: [
          {
            id: EventId.make(`${threadId}:cancelled-event`),
            type: "run.updated",
            threadId,
            runId: activeRun.id,
            occurredAt: now,
            payload: { ...activeRun, status: "cancelled", startedAt: now, completedAt: now },
          },
        ],
      });
      yield* Fiber.join(personStarted);
      const startedPerson = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.id === personRun.id,
      )!;
      yield* eventSink.write({
        commandId: CommandId.make(`${threadId}:orphaned`),
        events: [
          {
            id: EventId.make(`${personRun.id}:orphaned`),
            type: "run.updated" as const,
            threadId,
            runId: personRun.id,
            occurredAt: now,
            payload: {
              ...startedPerson,
              status: "queued" as const,
              startedAt: null,
              completedAt: null,
              queueHeld: true,
              queueHoldReason: "restart" as const,
              queueHeldAt: now,
            },
          },
        ],
      });
      const idle = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        idle.runs.find((run) => run.id === personRun.id)?.status,
        "queued",
        "older run sits queued with nothing active",
      );
      // A new immediate send in this idle-but-queued state must queue behind it,
      // not jump the queue and start while the older run still waits.
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make(`${threadId}:later-cmd`),
        threadId,
        messageId: MessageId.make(`${threadId}:later`),
        text: "Later send.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      const after = yield* orchestrator.getThreadProjection(threadId);
      const laterRun = after.runs.find(
        (run) => run.userMessageId === MessageId.make(`${threadId}:later`),
      )!;
      assert.equal(
        laterRun.status,
        "queued",
        "new send queues behind the already queued run instead of jumping it",
      );
    }),
  );

  it.effect("starts a queued run once its predecessor's checkpoint capture gives up", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("runtime-capture-failure-queue");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${threadId}:create`),
        threadId,
        projectId: ProjectId.make("runtime-capture-failure-queue-project"),
        title: "Capture failure",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${threadId}:first`),
        threadId,
        messageId: MessageId.make(`${threadId}:first`),
        text: "Start work.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${threadId}:queue`),
        threadId,
        messageId: MessageId.make(`${threadId}:queued`),
        text: "Run this after the current turn.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
      });
      const { runs, checkpointScopes } = yield* orchestrator.getThreadProjection(threadId);
      const run = runs.find((candidate) => candidate.status !== "queued")!;
      const queuedRun = runs.find((candidate) => candidate.status === "queued")!;
      yield* outbox.cancelUnsettled({
        threadId,
        effectTypes: ["provider-turn.start"],
        reason: "provider start not under test",
      });
      const queuedRunStarted = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === queuedRun.id &&
            event.payload.status !== "queued",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      const captureEffectId = `effect:checkpoint.capture:${run.id}`;
      // The run-end reaction must see the capture in flight before it fails.
      const captureSeenInFlight = yield* Deferred.make<void>();
      const readEffect = outbox.get;
      const getSpy = vi
        .spyOn(outbox, "get")
        .mockImplementation((effectId) =>
          readEffect(effectId).pipe(
            Effect.tap((effect) =>
              effectId === captureEffectId &&
              Option.exists(effect, ({ status }) => status === "pending" || status === "running")
                ? Deferred.succeed(captureSeenInFlight, undefined)
                : Effect.void,
            ),
          ),
        );
      yield* Effect.addFinalizer(() => Effect.sync(() => getSpy.mockRestore()));
      const now = yield* DateTime.now;
      yield* eventSink.writeWithEffects({
        commandId: CommandId.make(`${threadId}:completed`),
        events: [
          {
            id: EventId.make(`${threadId}:completed-event`),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "completed", startedAt: now, completedAt: now },
          },
        ],
        effects: [
          {
            id: captureEffectId,
            commandId: CommandId.make(`${threadId}:capture`),
            threadId,
            request: {
              type: "checkpoint.capture",
              runId: run.id,
              scopeId: checkpointScopes[0]!.id,
            },
            // Claimed ahead of effects other tests in this layer left pending.
            availableAt: DateTime.makeUnsafe(0),
          },
        ],
      });
      yield* Deferred.await(captureSeenInFlight);
      const workerId = "runtime-capture-failure-worker";
      const claimed = yield* outbox.claimNext({ workerId });
      assert.equal(Option.getOrThrow(claimed).id, captureEffectId);
      assert.equal(
        (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (candidate) => candidate.id === queuedRun.id,
        )?.status,
        "queued",
      );

      assert.isTrue(
        yield* outbox.fail({ effectId: captureEffectId, workerId, error: "checkpoint not saved" }),
      );
      yield* Fiber.join(queuedRunStarted);
    }),
  );

  // regression: a wake the provider already runs waited out the last turn's capture, then a queued message
  it.effect(
    "starts a provider's wake during the last turn's capture, ahead of queued messages",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const threadId = ThreadId.make("runtime-wake-during-capture");
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${threadId}:create`),
          threadId,
          projectId: ProjectId.make("runtime-wake-during-capture-project"),
          title: "Wake during capture",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${threadId}:first`),
          threadId,
          messageId: MessageId.make(`${threadId}:first`),
          text: "Start work.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        yield* outbox.cancelUnsettled({
          threadId,
          effectTypes: ["provider-turn.start"],
          reason: "provider start not under test",
        });
        const { runs, checkpointScopes } = yield* orchestrator.getThreadProjection(threadId);
        const run = runs[0]!;
        const now = yield* DateTime.now;
        // The turn ended and its capture has not run yet.
        yield* eventSink.writeWithEffects({
          commandId: CommandId.make(`${threadId}:completed`),
          events: [
            {
              id: EventId.make(`${threadId}:completed-event`),
              type: "run.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "completed", startedAt: now, completedAt: now },
            },
          ],
          effects: [
            {
              id: `effect:checkpoint.capture:${run.id}`,
              commandId: CommandId.make(`${threadId}:capture`),
              threadId,
              request: {
                type: "checkpoint.capture",
                runId: run.id,
                scopeId: checkpointScopes[0]!.id,
              },
              availableAt: DateTime.add(now, { hours: 1 }),
            },
          ],
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${threadId}:queued`),
          threadId,
          messageId: MessageId.make(`${threadId}:queued`),
          text: "Run this after the current turn.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "provider",
          commandId: CommandId.make(`${threadId}:wake`),
          threadId,
          messageId: MessageId.make(`${threadId}:wake`),
          text: "Background task completed.",
          notification: {
            source: { kind: "background_task" },
            outcome: "updated",
            summary: "Background activity updated",
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });

        const before = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(
          before.runs.find((candidate) => candidate.userMessageId === `${threadId}:wake`)?.status,
          "starting",
        );
        // A person can take over until the provider turn begins.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${threadId}:later`),
          threadId,
          messageId: MessageId.make(`${threadId}:later`),
          text: "And this one.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });

        const after = yield* orchestrator.getThreadProjection(threadId);
        const statusOf = (messageId: string) =>
          after.runs.find((candidate) => candidate.userMessageId === messageId)?.status;
        assert.equal(statusOf(`${threadId}:wake`), "interrupted");
        assert.equal(statusOf(`${threadId}:queued`), "queued");
        assert.equal(statusOf(`${threadId}:later`), "starting");
        const capture = yield* outbox.get(`effect:checkpoint.capture:${run.id}`);
        assert.equal(Option.getOrThrow(capture).status, "pending");
      }),
  );

  // regression: a wake queued behind a running turn waited out that turn's capture, and while it
  // waited, a steer at the ended turn started ahead of it before the capture committed
  it.effect("starts a wake queued behind a turn during its capture, and keeps a steer behind", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("runtime-wake-behind-turn");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${threadId}:create`),
        threadId,
        projectId: ProjectId.make("runtime-wake-behind-turn-project"),
        title: "Wake behind a turn",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${threadId}:first`),
        threadId,
        messageId: MessageId.make(`${threadId}:first`),
        text: "Start work.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      // The provider wakes while the turn still runs, so its wake queues behind it.
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "agent",
        creationSource: "provider",
        commandId: CommandId.make(`${threadId}:wake`),
        threadId,
        messageId: MessageId.make(`${threadId}:wake`),
        text: "Background task completed.",
        notification: {
          source: { kind: "background_task" },
          outcome: "updated",
          summary: "Background activity updated",
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
      });
      yield* outbox.cancelUnsettled({
        threadId,
        effectTypes: ["provider-turn.start"],
        reason: "provider start not under test",
      });
      const { runs, checkpointScopes } = yield* orchestrator.getThreadProjection(threadId);
      const run = runs.find((candidate) => candidate.userMessageId === `${threadId}:first`)!;
      assert.equal(
        runs.find((candidate) => candidate.userMessageId === `${threadId}:wake`)?.status,
        "queued",
      );
      const wakeStarted = orchestrator
        .streamStoredEventsFrom({
          threadId,
          afterSequence: yield* eventSink.latestSequence(),
          eventType: "run.updated",
        })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              event.payload.userMessageId === `${threadId}:wake` &&
              event.payload.status !== "queued",
          ),
          Stream.take(1),
          Stream.runDrain,
        );
      const now = yield* DateTime.now;
      yield* eventSink.writeWithEffects({
        commandId: CommandId.make(`${threadId}:completed`),
        events: [
          {
            id: EventId.make(`${threadId}:completed-event`),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "completed", startedAt: now, completedAt: now },
          },
        ],
        effects: [
          {
            id: `effect:checkpoint.capture:${run.id}`,
            commandId: CommandId.make(`${threadId}:capture`),
            threadId,
            request: {
              type: "checkpoint.capture",
              runId: run.id,
              scopeId: checkpointScopes[0]!.id,
            },
            availableAt: DateTime.add(now, { hours: 1 }),
          },
        ],
      });
      // A steer at the ended turn becomes a new turn, which waits for the capture and the wake.
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${threadId}:steer`),
        threadId,
        messageId: MessageId.make(`${threadId}:steer`),
        text: "One more thing.",
        attachments: [],
        dispatchMode: { type: "steer_active", targetRunId: run.id },
      });
      const steer = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (candidate) => candidate.userMessageId === `${threadId}:steer`,
      );
      assert.equal(steer?.status, "queued");
      yield* wakeStarted;
      const capture = yield* outbox.get(`effect:checkpoint.capture:${run.id}`);
      assert.equal(Option.getOrThrow(capture).status, "pending");
    }),
  );

  // regression: a wake on a usage-limited seat sorted first, never started, and held the queue
  it.effect("starts a provider's wake queued for a usage-limited seat", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("runtime-wake-on-limited-seat");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${threadId}:create`),
        threadId,
        projectId: ProjectId.make("runtime-wake-on-limited-seat-project"),
        title: "Wake on a limited seat",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
      });
      const send = (name: string, selection: typeof modelSelection, start: boolean) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${threadId}:${name}`),
          threadId,
          messageId: MessageId.make(`${threadId}:${name}`),
          text: name,
          attachments: [],
          modelSelection: selection,
          dispatchMode: { type: start ? "start_immediately" : "queue_after_active" },
        });
      yield* send("limited", modelSelection, true);
      // Runs on another seat once the first one hits its limit.
      yield* send("elsewhere", { instanceId: alternateInstanceId, model: "gpt-5.3" }, false);
      yield* outbox.cancelUnsettled({
        threadId,
        effectTypes: ["provider-turn.start"],
        reason: "provider start not under test",
      });
      const runByMessage = Effect.fnUntraced(function* (name: string) {
        const { runs } = yield* orchestrator.getThreadProjection(threadId);
        return runs.find((candidate) => candidate.userMessageId === `${threadId}:${name}`)!;
      });
      const awaitStarted = (name: string) =>
        orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.payload.userMessageId === `${threadId}:${name}` &&
              event.payload.status !== "queued",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
      const limited = yield* runByMessage("limited");
      const now = yield* DateTime.now;
      const elsewhereStarted = yield* awaitStarted("elsewhere");
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(`${threadId}:error`),
            type: "turn-item.updated",
            threadId,
            runId: limited.id,
            nodeId: limited.rootNodeId!,
            providerInstanceId: limited.providerInstanceId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make(`${threadId}:error`),
              type: "error",
              threadId,
              runId: limited.id,
              nodeId: limited.rootNodeId!,
              providerThreadId: limited.providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 2,
              status: "failed",
              title: "Usage limit",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              failure: {
                class: "usage_limit",
                message: "Usage limit reached",
                code: "usage_limit",
                retryable: null,
                resetAt: DateTime.formatIso(DateTime.add(now, { hours: 1 })),
              },
            },
          },
          {
            id: EventId.make(`${threadId}:failed`),
            type: "run.updated",
            threadId,
            runId: limited.id,
            providerInstanceId: limited.providerInstanceId,
            occurredAt: now,
            payload: { ...limited, status: "failed", startedAt: now, completedAt: now },
          },
        ],
      });
      yield* Fiber.join(elsewhereStarted);
      yield* outbox.cancelUnsettled({
        threadId,
        effectTypes: ["provider-turn.start"],
        reason: "provider start not under test",
      });
      // The limited seat's process wakes while the other seat's turn runs.
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "agent",
        creationSource: "provider",
        commandId: CommandId.make(`${threadId}:wake`),
        threadId,
        messageId: MessageId.make(`${threadId}:wake`),
        text: "Background task completed.",
        notification: {
          source: { kind: "background_task" },
          outcome: "updated",
          summary: "Background activity updated",
        },
        attachments: [],
        modelSelection,
        dispatchMode: { type: "queue_after_active" },
      });
      assert.equal((yield* runByMessage("wake")).status, "queued");
      const wakeStarted = yield* awaitStarted("wake");
      const elsewhere = yield* runByMessage("elsewhere");
      const ended = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(`${threadId}:elsewhere-done`),
            type: "run.updated",
            threadId,
            runId: elsewhere.id,
            providerInstanceId: elsewhere.providerInstanceId,
            occurredAt: ended,
            payload: { ...elsewhere, status: "completed", startedAt: ended, completedAt: ended },
          },
        ],
      });
      yield* Fiber.join(wakeStarted);
    }),
  );

  it.effect("starts the Send now message once its predecessor's checkpoint capture settles", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("runtime-capture-send-now");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${threadId}:create`),
        threadId,
        projectId: ProjectId.make("runtime-capture-send-now-project"),
        title: "Send now during capture",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${threadId}:first`),
        threadId,
        messageId: MessageId.make(`${threadId}:first`),
        text: "Start work.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      for (const name of ["older", "selected"]) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${threadId}:${name}`),
          threadId,
          messageId: MessageId.make(`${threadId}:${name}`),
          text: `Queued ${name}.`,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
      }
      const { runs, checkpointScopes } = yield* orchestrator.getThreadProjection(threadId);
      const run = runs.find((candidate) => candidate.status !== "queued")!;
      const selectedRun = runs.find(
        (candidate) => candidate.userMessageId === MessageId.make(`${threadId}:selected`),
      )!;
      yield* outbox.cancelUnsettled({
        threadId,
        effectTypes: ["provider-turn.start"],
        reason: "provider start not under test",
      });
      const firstStarted = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.payload.threadId === threadId &&
            event.payload.id !== run.id &&
            event.payload.status !== "queued",
        ),
        Stream.take(1),
        Stream.runCollect,
        Effect.forkScoped,
      );
      const captureEffectId = `effect:checkpoint.capture:${run.id}`;
      const captureSeenInFlight = yield* Deferred.make<void>();
      const readEffect = outbox.get;
      const getSpy = vi
        .spyOn(outbox, "get")
        .mockImplementation((effectId) =>
          readEffect(effectId).pipe(
            Effect.tap((effect) =>
              effectId === captureEffectId &&
              Option.exists(effect, ({ status }) => status === "pending" || status === "running")
                ? Deferred.succeed(captureSeenInFlight, undefined)
                : Effect.void,
            ),
          ),
        );
      yield* Effect.addFinalizer(() => Effect.sync(() => getSpy.mockRestore()));
      const now = yield* DateTime.now;
      yield* eventSink.writeWithEffects({
        commandId: CommandId.make(`${threadId}:stopped`),
        events: [
          {
            id: EventId.make(`${threadId}:stopped-event`),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "completed", startedAt: now, completedAt: now },
          },
          ...runs
            .filter((candidate) => candidate.status === "queued")
            .map((candidate) => ({
              id: EventId.make(`${threadId}:hold:${candidate.id}`),
              type: "run.updated" as const,
              threadId,
              runId: candidate.id,
              occurredAt: now,
              payload: { ...candidate, queueHeld: true },
            })),
        ],
        effects: [
          {
            id: captureEffectId,
            commandId: CommandId.make(`${threadId}:capture`),
            threadId,
            request: {
              type: "checkpoint.capture",
              runId: run.id,
              scopeId: checkpointScopes[0]!.id,
            },
            availableAt: DateTime.makeUnsafe(0),
          },
        ],
      });
      yield* Deferred.await(captureSeenInFlight);
      yield* orchestrator.dispatch({
        type: "queued-run.start",
        commandId: CommandId.make(`${threadId}:send-now`),
        threadId,
        runId: selectedRun.id,
      });
      const workerId = "runtime-capture-send-now-worker";
      const claimed = yield* outbox.claimNext({ workerId });
      assert.equal(Option.getOrThrow(claimed).id, captureEffectId);
      assert.isTrue(
        yield* outbox.fail({ effectId: captureEffectId, workerId, error: "checkpoint not saved" }),
      );

      const [started] = yield* Fiber.join(firstStarted);
      assert.equal(
        started?.type === "run.updated" ? started.payload.id : undefined,
        selectedRun.id,
      );
    }),
  );

  // regression: one coordinator's busy lock held up every other coordinator's question wake
  it.effect("wakes an idle coordinator for its task's question while another's lock is busy", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const now = yield* DateTime.now;
      const delegate = Effect.fnUntraced(function* (parentThreadId: ThreadId) {
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${parentThreadId}:create`),
          threadId: parentThreadId,
          projectId: ProjectId.make("runtime-question-wake-project"),
          title: parentThreadId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${parentThreadId}:first`),
          threadId: parentThreadId,
          messageId: MessageId.make(`${parentThreadId}:first`),
          text: "Delegate the research.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: CommandId.make(`${parentThreadId}:delegate`),
          parentThreadId,
          parentRunId: parentRun.id,
          parentNodeId: parentRun.rootNodeId!,
          task: "Research the sources.",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          completionWake: "settled_only",
        });
        const childThreadId = (yield* orchestrator.getThreadProjection(parentThreadId))
          .subagents[0]!.childThreadId!;
        const childRun = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
        const requestId = RuntimeRequestId.make(`${childThreadId}:question`);
        return {
          wakeMessageId: MessageId.make(
            `message:delegated-task-question:${parentThreadId}:${requestId}`,
          ),
          ask: eventSink.write({
            events: [
              {
                id: EventId.make(`${childThreadId}:question-event`),
                type: "runtime-request.updated",
                threadId: childThreadId,
                runId: childRun.id,
                occurredAt: now,
                payload: {
                  id: requestId,
                  nodeId: childRun.rootNodeId!,
                  providerTurnId: null,
                  nativeRequestRef: null,
                  kind: "user_input",
                  status: "pending",
                  responseCapability: { type: "message" },
                  createdAt: now,
                  resolvedAt: null,
                },
              },
            ],
          }),
        };
      });
      // Started as server.ts starts it, so its wakes come from its own event stream.
      yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor.pipe(
        Effect.flatMap((reactor) => reactor.start()),
        Effect.provide(DelegatedTaskQuestionReactor.layer),
      );
      const busyThreadId = ThreadId.make("runtime-question-wake-busy");
      const busy = yield* delegate(busyThreadId);
      const idle = yield* delegate(ThreadId.make("runtime-question-wake-idle"));

      const order: string[] = [];
      const idleWoken = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) => event.type === "message.updated" && event.payload.id === idle.wakeMessageId,
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.andThen(Effect.sync(() => order.push("idle coordinator woken"))),
        Effect.forkScoped,
      );
      // Stands in for a long send or delegated bookkeeping holding the busy coordinator's lock.
      const lockHeld = yield* Deferred.make<void>();
      const busyLock = yield* executor
        .withLock(
          busyThreadId,
          Deferred.succeed(lockHeld, undefined).pipe(
            Effect.andThen(Effect.sleep("1 minute")),
            Effect.andThen(Effect.sync(() => order.push("busy coordinator's lock released"))),
          ),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(lockHeld);

      yield* busy.ask;
      yield* idle.ask;
      // The wake reads the workspace from disk; behind the busy lock it would never arrive here.
      yield* Fiber.join(idleWoken);
      yield* TestClock.adjust("1 minute");
      yield* Fiber.join(busyLock);

      assert.deepEqual(order, ["idle coordinator woken", "busy coordinator's lock released"]);
    }),
  );

  const seedPendingQuestion = Effect.fnUntraced(function* (
    threadId: ThreadId,
    runId: RunId | null,
    responseCapability: OrchestrationV2RuntimeRequest["responseCapability"],
    colorOptions: ReadonlyArray<{ label: string; description: string; value: string }> = [],
  ) {
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const requestId = RuntimeRequestId.make(`${threadId}:request`);
    const nodeId = NodeId.make(`${threadId}:node`);
    const itemId = TurnItemId.make(`${threadId}:item`);
    yield* eventSink.write({
      commandId: CommandId.make(`${threadId}:seed`),
      events: [
        {
          id: EventId.make(`${threadId}:node-event`),
          type: "node.updated",
          threadId,
          nodeId,
          occurredAt: now,
          payload: {
            id: nodeId,
            threadId,
            runId,
            parentNodeId: null,
            rootNodeId: nodeId,
            kind: "user_input_request",
            status: "waiting",
            countsForRun: false,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: requestId,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          },
        },
        {
          id: EventId.make(`${threadId}:request-event`),
          type: "runtime-request.updated",
          threadId,
          nodeId,
          occurredAt: now,
          payload: {
            id: requestId,
            nodeId,
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "user_input",
            status: "pending",
            responseCapability,
            createdAt: now,
            resolvedAt: null,
          },
        },
        {
          id: EventId.make(`${threadId}:item-event`),
          type: "turn-item.updated",
          threadId,
          nodeId,
          occurredAt: now,
          payload: {
            id: itemId,
            type: "user_input_request",
            threadId,
            runId,
            nodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 0,
            status: "waiting",
            title: null,
            startedAt: now,
            completedAt: null,
            updatedAt: now,
            requestId,
            questions: [
              { id: "color", header: "Color", question: "Which color?", options: colorOptions },
              {
                id: "sizes",
                header: "Sizes",
                question: "Which sizes?",
                options: [],
                multiSelect: true,
              },
              {
                id: "note",
                header: "Note",
                question: "Anything else?",
                options: [],
                required: false,
              },
            ],
          },
        },
      ],
    });
    return { requestId, nodeId, itemId };
  });

  it.effect("answers an async question after its provider exits and commits the answer once", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make("runtime-async-question");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("runtime-async-question-create"),
        createdBy: "user",
        creationSource: "web",
        threadId,
        projectId: ProjectId.make("runtime-async-question-project"),
        title: "Async question",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
      });
      const { requestId, nodeId, itemId } = yield* seedPendingQuestion(threadId, null, {
        type: "message",
      });
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const now = yield* DateTime.now;
      const beforeSnooze = yield* orchestrator.getThreadProjection(threadId);
      const snooze = {
        type: "thread.snooze" as const,
        commandId: CommandId.make("runtime-async-question-snooze"),
        threadId,
        snoozedUntil: "2099-07-25T09:00:00.000Z",
        snoozeReason: "test: snooze",
      };
      yield* orchestrator.dispatch({
        ...snooze,
        commandId: CommandId.make("runtime-async-automatic-snooze"),
        snapshotAt: beforeSnooze.thread.updatedAt,
      });
      assert.isNull(
        (yield* orchestrator.getThreadProjection(threadId)).thread.snoozedUntil ?? null,
      );
      yield* orchestrator.dispatch(snooze);
      const snoozed = yield* orchestrator.getThreadProjection(threadId);
      assert.isNotNull(snoozed.thread.snoozedUntil);
      yield* orchestrator.dispatch({
        type: "thread.unsnooze",
        commandId: CommandId.make("runtime-async-stale-unsnooze"),
        threadId,
        snapshotAt: DateTime.subtract(snoozed.thread.updatedAt, { seconds: 1 }),
        reason: "system",
      });
      assert.deepEqual(
        (yield* orchestrator.getThreadProjection(threadId)).thread.snoozedUntil,
        snoozed.thread.snoozedUntil,
      );
      assert.deepEqual(snoozed.runtimeRequests, beforeSnooze.runtimeRequests);
      assert.deepEqual(snoozed.turnItems, beforeSnooze.turnItems);
      assert.deepEqual(snoozed.nodes, beforeSnooze.nodes);
      assert.deepEqual(snoozed.runs, beforeSnooze.runs);

      // A question arriving after an earlier snooze must be acknowledged even
      // when the user picks the same wake time again.
      const priorSnooze = DateTime.makeUnsafe(DateTime.toEpochMillis(now) - 1_000);
      yield* eventSink.write({
        commandId: CommandId.make("runtime-async-question-earlier-snooze"),
        events: [
          {
            id: EventId.make("runtime-async-question-earlier-snooze-event"),
            type: "thread.snoozed",
            threadId,
            occurredAt: priorSnooze,
            payload: { ...snoozed.thread, snoozedAt: priorSnooze },
          },
        ],
      });
      yield* orchestrator.dispatch({
        ...snooze,
        commandId: CommandId.make("runtime-async-question-resnooze"),
      });
      assert.deepEqual((yield* orchestrator.getThreadProjection(threadId)).thread.snoozedAt, now);
      yield* orchestrator.dispatch({
        type: "thread.unsnooze",
        commandId: CommandId.make("runtime-async-question-wake"),
        threadId,
        reason: "user",
      });
      const awake = yield* orchestrator.getThreadProjection(threadId);
      assert.isNull(awake.thread.snoozedUntil);
      assert.deepEqual(awake.runtimeRequests, beforeSnooze.runtimeRequests);

      const beforeInvalid = yield* orchestrator.getThreadProjection(threadId);
      const beforeSequence = yield* eventSink.latestSequence();
      for (const [index, answers] of [
        { color: " ", sizes: ["Small"] },
        { color: "Blue", sizes: ["Small", " "] },
        { color: "Blue", sizes: ["Small"], extra: " " },
      ].entries()) {
        const commandId = CommandId.make(`runtime-async-question-invalid:${index}`);
        const invalid = yield* orchestrator
          .dispatch({
            type: "runtime-request.respond",
            commandId,
            threadId,
            requestId,
            answers,
          })
          .pipe(Effect.result);
        assert.equal(invalid._tag, "Failure", JSON.stringify(answers));
        assert.deepEqual(yield* orchestrator.getThreadProjection(threadId), beforeInvalid);
        assert.equal(yield* eventSink.latestSequence(), beforeSequence);
        assert.deepEqual(yield* outbox.listByCommandId(commandId), []);
      }

      const command = {
        type: "runtime-request.respond" as const,
        commandId: CommandId.make("runtime-async-question-answer"),
        threadId,
        requestId,
        answers: { color: "  Blue  ", sizes: [], note: "" },
      };
      const accepted = yield* orchestrator.dispatch(command);
      const repeated = yield* orchestrator.dispatch(command);
      assert.equal(repeated.sequence, accepted.sequence);
      const answered = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(answered.runtimeRequests[0]?.status, "resolved");
      assert.deepEqual(answered.runtimeRequests[0]?.answers, command.answers);
      assert.equal(answered.nodes.find((node) => node.id === nodeId)?.status, "completed");
      assert.equal(answered.turnItems.find((item) => item.id === itemId)?.status, "completed");
      const answeredItem = answered.turnItems.find((item) => item.id === itemId);
      assert.equal(answeredItem?.type, "user_input_request");
      if (answeredItem?.type === "user_input_request") {
        assert.deepEqual(answeredItem.questionAnswer, {
          requestId,
          answers: command.answers,
          attachmentsByQuestionId: {},
          questionTextById: {
            color: "Which color?",
            sizes: "Which sizes?",
            note: "Anything else?",
          },
        });
      }
      assert.equal(answered.messages.length, 1);
      assert.equal(answered.messages[0]?.text, "Which color?\nBlue\n\nWhich sizes?\nNone selected");
      assert.equal(answered.messages[0]?.role, "user");
      assert.equal(answered.runs.length, 1);
      assert.deepEqual(
        (yield* outbox.listByCommandId(command.commandId)).map((effect) => effect.request.type),
        ["provider-turn.start"],
      );

      const duplicate = yield* orchestrator
        .dispatch({
          ...command,
          commandId: CommandId.make("runtime-async-question-duplicate"),
        })
        .pipe(Effect.result);
      assert.equal(duplicate._tag, "Failure");
      assert.equal((yield* orchestrator.getThreadProjection(threadId)).messages.length, 1);
    }),
  );

  it.effect("answers a recovered question with an option whose value is empty", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-async-question-empty-value");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("runtime-async-question-empty-value-create"),
        createdBy: "user",
        creationSource: "web",
        threadId,
        projectId: ProjectId.make("runtime-async-question-empty-value-project"),
        title: "Async question",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
      });
      const { requestId } = yield* seedPendingQuestion(threadId, null, { type: "message" }, [
        { label: "Default", description: "Default", value: "" },
      ]);
      yield* orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("runtime-async-question-empty-value-answer"),
        threadId,
        requestId,
        answers: { color: "", sizes: [], note: "" },
      });
      const answered = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        answered.messages[0]?.text,
        "Which color?\nDefault\n\nWhich sizes?\nNone selected",
      );
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect.each(["departing"] as const)(
    "does not start a turn on the source if a question is answered while %s",
    (state) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make("runtime-async-question-moving");
        const projectId = ProjectId.make("runtime-async-question-moving-project");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("async-question-moving-create"),
          createdBy: "user",
          creationSource: "web",
          threadId,
          projectId,
          title: "Async question",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
        });
        const { requestId } = yield* seedPendingQuestion(threadId, null, { type: "message" });
        yield* orchestrator.dispatch({
          type: "thread.handoff.update",
          commandId: CommandId.make("async-question-moving-departing"),
          threadId,
          expected: null,
          handoff: {
            handoffId: "test-move",
            environmentId: EnvironmentId.make("box"),
            label: "Box",
            ...(state === "departing" ? { state, projectId } : { state, threadId }),
          },
        });

        const error = yield* orchestrator
          .dispatch({
            type: "runtime-request.respond",
            commandId: CommandId.make("async-question-moving-answer"),
            threadId,
            requestId,
            answers: { color: "Blue", sizes: [], note: "" },
          })
          .pipe(Effect.match({ onFailure: (error) => error, onSuccess: () => ({}) }));
        const { runs, runtimeRequests } = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(runs, 0);
        assert.include(error, { _tag: "OrchestratorThreadMovedError", state, label: "Box" });
        assert.strictEqual(
          runtimeRequests.find((request) => request.id === requestId)?.status,
          "pending",
        );
      }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect("refuses an async answer on an archived thread and leaves the question cancelled", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("runtime-archived-question");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("runtime-archived-question-create"),
        createdBy: "user",
        creationSource: "web",
        threadId,
        projectId: ProjectId.make("runtime-archived-question-project"),
        title: "Archived question",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
      });
      const { requestId } = yield* seedPendingQuestion(threadId, null, { type: "message" });
      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("runtime-archived-question-archive"),
        threadId,
      });
      const archived = (yield* orchestrator.getThreadProjection(threadId)).runtimeRequests.find(
        (request) => request.id === requestId,
      );
      assert.equal(archived?.status, "cancelled");
      assert.equal(archived?.responseCapability.type, "not_resumable");
      const commandId = CommandId.make("runtime-archived-question-answer");
      const answered = yield* orchestrator
        .dispatch({
          type: "runtime-request.respond",
          commandId,
          threadId,
          requestId,
          answers: { color: "Blue", sizes: ["Small"] },
        })
        .pipe(Effect.result);
      assert.equal(answered._tag, "Failure");
      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        projection.runtimeRequests.find((request) => request.id === requestId),
        archived,
      );
      assert.deepEqual(projection.messages, []);
      assert.deepEqual(yield* outbox.listByCommandId(commandId), []);
    }),
  );

  it.effect("sends an idle thread's async answer and its files to the selected provider", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-async-question-files");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("runtime-async-question-files-create"),
        createdBy: "user",
        creationSource: "web",
        threadId,
        projectId: ProjectId.make("runtime-async-question-files-project"),
        title: "Async question with files",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
      });
      const { requestId } = yield* seedPendingQuestion(threadId, null, { type: "message" });
      const screenshot = {
        type: "image" as const,
        id: createAttachmentId(threadId)!,
        name: "screen.png",
        mimeType: "image/png",
        sizeBytes: 3,
      };
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateProviderInstance({
        operation: "upsert",
        instanceId: alternateInstanceId,
        instance: { driver, enabled: true },
      });
      const selection = { instanceId: alternateInstanceId, model: "gpt-5.5" };
      yield* orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("runtime-async-question-files-answer"),
        modelSelection: selection,
        threadId,
        requestId,
        answers: { color: "", sizes: ["Small"], note: "" },
        attachmentsByQuestionId: { color: [screenshot] },
      });
      const answered = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(answered.runs[0]?.modelSelection, selection);
      assert.equal(answered.messages.length, 1);
      assert.equal(answered.messages[0]?.text, "Which color?\n\nWhich sizes?\nSmall");
      assert.deepEqual(answered.messages[0]?.attachments, [screenshot]);
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect("a question card answer from the web preserves suggestions and queue holds", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-async-question-suggestion");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("runtime-async-question-suggestion-create"),
        createdBy: "user",
        creationSource: "web",
        threadId,
        projectId: ProjectId.make("runtime-async-question-suggestion-project"),
        title: "Async question answered from the web",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
      });
      for (const text of ["ask", "later"]) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`${threadId}:${text}`),
          messageId: MessageId.make(`${threadId}:${text}`),
          threadId,
          createdBy: "user",
          creationSource: "web",
          text,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
      }
      const { runs } = yield* orchestrator.getThreadProjection(threadId);
      const { requestId } = yield* seedPendingQuestion(threadId, runs[0]!.id, {
        type: "message",
      });
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make(`${threadId}:stop`),
        threadId,
      });
      const stopped = yield* orchestrator.getThreadProjection(threadId);
      const held = stopped.runs.find((run) => run.status === "queued");
      assert.isTrue(held?.queueHeld);

      // An agent can start a turn without releasing the user's queue. The answer must wait its turn.
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`${threadId}:agent`),
        messageId: MessageId.make(`${threadId}:agent`),
        threadId,
        createdBy: "agent",
        creationSource: "server",
        text: "Agent follow-up",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      yield* orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("runtime-async-question-suggestion-answer"),
        createdBy: "user",
        creationSource: "web",
        threadId,
        requestId,
        answers: { color: "Blue", sizes: [], note: "" },
      });
      const answered = yield* orchestrator.getThreadProjection(threadId);
      const answer = answered.messages.find(
        (message) => message.id === `async-answer:${requestId}`,
      );
      assert.isDefined(answer);
      assert.isTrue(canSuggestPrompt({ appThread: answered.thread, message: answer }));
      const answerRun = answered.runs.find((run) => run.userMessageId === answer.id);
      assert.equal(answerRun?.status, "queued");
      assert.isNotTrue(answerRun?.queueHeld);
      assert.isTrue(answered.runs.find((run) => run.id === held?.id)?.queueHeld);
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect("dismisses message-capable questions directly and while settling", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;

      const seedQuestion = Effect.fn("runtimeLayerTest.seedQuestion")(function* (name: string) {
        const threadId = ThreadId.make(`${name}-thread`);
        const requestId = RuntimeRequestId.make(`${name}-request`);
        const nodeId = NodeId.make(`${name}-node`);
        const itemId = TurnItemId.make(`${name}-item`);
        const now = yield* DateTime.now;
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`${name}-create`),
          createdBy: "user",
          creationSource: "web",
          threadId,
          projectId: ProjectId.make(`${name}-project`),
          title: "Dismissible question",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
        });
        yield* eventSink.write({
          commandId: CommandId.make(`${name}-seed`),
          events: [
            {
              id: EventId.make(`${name}-node-event`),
              type: "node.updated",
              threadId,
              nodeId,
              occurredAt: now,
              payload: {
                id: nodeId,
                threadId,
                runId: null,
                parentNodeId: null,
                rootNodeId: nodeId,
                kind: "user_input_request",
                status: "waiting",
                countsForRun: false,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                runtimeRequestId: requestId,
                checkpointScopeId: null,
                startedAt: now,
                completedAt: null,
              },
            },
            {
              id: EventId.make(`${name}-request-event`),
              type: "runtime-request.updated",
              threadId,
              nodeId,
              occurredAt: now,
              payload: {
                id: requestId,
                nodeId,
                providerTurnId: null,
                nativeRequestRef: null,
                kind: "user_input",
                status: "pending",
                responseCapability: { type: "message" },
                createdAt: now,
                resolvedAt: null,
              },
            },
            {
              id: EventId.make(`${name}-item-event`),
              type: "turn-item.updated",
              threadId,
              nodeId,
              occurredAt: now,
              payload: {
                id: itemId,
                type: "user_input_request",
                threadId,
                runId: null,
                nodeId,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 0,
                status: "waiting",
                title: null,
                startedAt: now,
                completedAt: null,
                updatedAt: now,
                requestId,
                responseMode: "message",
                questions: [{ id: "choice", header: "Choice", question: "Continue?", options: [] }],
              },
            },
          ],
        });
        return { threadId, requestId, nodeId, itemId };
      });

      const dismissed = yield* seedQuestion("runtime-dismiss-question");
      yield* orchestrator.dispatch({
        type: "thread.user-input.dismiss",
        commandId: CommandId.make("runtime-dismiss-question-command"),
        threadId: dismissed.threadId,
        requestId: dismissed.requestId,
      });
      const dismissedProjection = yield* orchestrator.getThreadProjection(dismissed.threadId);
      assert.equal(dismissedProjection.runtimeRequests[0]?.status, "resolved");
      assert.equal(dismissedProjection.runtimeRequests[0]?.decision, "cancel");
      assert.equal(
        dismissedProjection.nodes.find((node) => node.id === dismissed.nodeId)?.status,
        "cancelled",
      );
      assert.equal(
        dismissedProjection.turnItems.find((item) => item.id === dismissed.itemId)?.status,
        "cancelled",
      );
      assert.lengthOf(dismissedProjection.messages, 0);

      const settled = yield* seedQuestion("runtime-settle-question");
      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("runtime-settle-question-command"),
        threadId: settled.threadId,
      });
      const settledProjection = yield* orchestrator.getThreadProjection(settled.threadId);
      assert.equal(settledProjection.thread.settledOverride, "settled");
      assert.equal(settledProjection.runtimeRequests[0]?.status, "resolved");
      assert.equal(settledProjection.runtimeRequests[0]?.decision, "cancel");
      assert.equal(
        settledProjection.nodes.find((node) => node.id === settled.nodeId)?.status,
        "cancelled",
      );
      assert.equal(
        settledProjection.turnItems.find((item) => item.id === settled.itemId)?.status,
        "cancelled",
      );
    }),
  );

  // state:agent.session=running,queued
  it.effect("cancelling a run releases its live question cards but keeps durable and unrelated ones", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const live = {
        type: "live",
        providerSessionId: ProviderSessionId.make("cancel-cards-session"),
      } as const;
      const createThread = (name: string) =>
        orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`cancel-cards-${name}:create`),
          threadId: ThreadId.make(`cancel-cards-${name}`),
          projectId: ProjectId.make(`cancel-cards-${name}:project`),
          title: "Cancel cards",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
        });
      const send = (threadId: ThreadId, key: string, queued: boolean) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${threadId}:message:${key}`),
          threadId,
          messageId: MessageId.make(`${threadId}:message:${key}`),
          text: `Message ${key}`,
          attachments: [],
          modelSelection,
          dispatchMode: { type: queued ? "queue_after_active" : "start_immediately" },
        });
      const cancelRun = Effect.fn(function* (threadId: ThreadId, runId: RunId) {
        const run = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (candidate) => candidate.id === runId,
        )!;
        const now = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`${runId}:cancelled-card`),
              type: "run.updated",
              threadId,
              runId,
              occurredAt: now,
              payload: { ...run, status: "cancelled", startedAt: now, completedAt: now },
            },
          ],
        });
      });

      // Live card owned by the cancelled run: released with the run.
      const liveThreadId = ThreadId.make("cancel-cards-live");
      yield* createThread("live");
      yield* send(liveThreadId, "only", false);
      const liveRun = (yield* orchestrator.getThreadProjection(liveThreadId)).runs.find(
        (run) => run.status === "starting",
      )!;
      const liveSeed = yield* seedPendingQuestion(liveThreadId, liveRun.id, live);
      yield* cancelRun(liveThreadId, liveRun.id);
      yield* send(liveThreadId, "after", false);
      const liveAfter = yield* orchestrator.getThreadProjection(liveThreadId);
      assert.equal(
        liveAfter.runtimeRequests.find((request) => request.id === liveSeed.requestId)?.status,
        "cancelled",
      );
      assert.equal(
        liveAfter.nodes.find((node) => node.id === liveSeed.nodeId)?.status,
        "cancelled",
      );
      assert.equal(
        liveAfter.turnItems.find((item) => item.id === liveSeed.itemId)?.status,
        "cancelled",
      );

      // Message-capable card is an intentionally durable decision: it stays pending.
      const durableThreadId = ThreadId.make("cancel-cards-durable");
      yield* createThread("durable");
      yield* send(durableThreadId, "only", false);
      const durableRun = (yield* orchestrator.getThreadProjection(durableThreadId)).runs.find(
        (run) => run.status === "starting",
      )!;
      const durableSeed = yield* seedPendingQuestion(durableThreadId, durableRun.id, {
        type: "message",
      });
      yield* cancelRun(durableThreadId, durableRun.id);
      yield* send(durableThreadId, "after", false);
      const durableAfter = yield* orchestrator.getThreadProjection(durableThreadId);
      assert.equal(
        durableAfter.runtimeRequests.find((request) => request.id === durableSeed.requestId)
          ?.status,
        "pending",
      );

      // A live card owned by a different, still-queued run is unrelated: it stays pending.
      const unrelatedThreadId = ThreadId.make("cancel-cards-unrelated");
      yield* createThread("unrelated");
      yield* send(unrelatedThreadId, "first", false);
      yield* send(unrelatedThreadId, "second", true);
      const unrelatedRuns = (yield* orchestrator.getThreadProjection(unrelatedThreadId)).runs;
      const unrelatedFirst = unrelatedRuns.find((run) => run.status === "starting")!;
      const unrelatedSecond = unrelatedRuns.find((run) => run.status === "queued")!;
      const unrelatedSeed = yield* seedPendingQuestion(unrelatedThreadId, unrelatedSecond.id, live);
      yield* cancelRun(unrelatedThreadId, unrelatedFirst.id);
      yield* send(unrelatedThreadId, "third", true);
      const unrelatedAfter = yield* orchestrator.getThreadProjection(unrelatedThreadId);
      assert.equal(
        unrelatedAfter.runtimeRequests.find((request) => request.id === unrelatedSeed.requestId)
          ?.status,
        "pending",
      );
    }),
  );
});

it.layer(layerLegacyImportTest)("OrchestrationV2 legacy import", (it) => {
  it.effect("hydrates imported transcripts before commands and propagates hydration failures", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const importer = yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter;
      const maintenance = yield* ProjectionReplay.ProjectionReplay;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const metadataThreadId = ThreadId.make("runtime-layer-legacy-metadata-thread");
      const failureThreadId = ThreadId.make("runtime-layer-legacy-failure-thread");
      const projectId = ProjectId.make("runtime-layer-legacy-project");

      yield* sql`
        INSERT INTO projection_projects (
          project_id,
          title,
          workspace_root,
          default_model_selection_json,
          scripts_json,
          created_at,
          updated_at,
          deleted_at
        ) VALUES (
          ${projectId},
          'Legacy project',
          '/tmp/runtime-layer-legacy-project',
          '{"instanceId":"codex","model":"gpt-5.4"}',
          '[]',
          '2026-01-01T00:00:00.000Z',
          '2026-01-04T00:00:00.000Z',
          NULL
        )
      `;
      yield* sql`
        INSERT INTO projection_threads (
          thread_id,
          project_id,
          title,
          model_selection_json,
          runtime_mode,
          interaction_mode,
          branch,
          worktree_path,
          latest_turn_id,
          created_at,
          updated_at,
          archived_at,
          settled_override,
          settled_at,
          deleted_at
        ) VALUES
          (
            ${metadataThreadId},
            ${projectId},
            'Legacy metadata title',
            '{"instanceId":"codex","model":"gpt-5.4"}',
            'full-access',
            'default',
            'main',
            '/tmp/runtime-layer-legacy-project',
            NULL,
            '2026-01-01T00:00:00.000Z',
            '2026-01-04T00:00:00.000Z',
            NULL,
            NULL,
            NULL,
            NULL
          ),
          (
            ${failureThreadId},
            ${projectId},
            'Legacy failure title',
            '{"instanceId":"codex","model":"gpt-5.4"}',
            'full-access',
            'default',
            'main',
            '/tmp/runtime-layer-legacy-project',
            NULL,
            '2026-01-01T00:00:00.000Z',
            '2026-01-04T00:00:00.000Z',
            NULL,
            NULL,
            NULL,
            NULL
          )
      `;
      yield* sql`
        INSERT INTO projection_thread_messages (
          message_id,
          thread_id,
          turn_id,
          role,
          text,
          attachments_json,
          is_streaming,
          created_at,
          updated_at
        ) VALUES
          (
            'message:runtime-layer-legacy:1',
            ${metadataThreadId},
            NULL,
            'user',
            'First imported question',
            '[]',
            0,
            '2026-01-01T01:00:00.000Z',
            '2026-01-01T01:00:00.000Z'
          ),
          (
            'message:runtime-layer-legacy:2',
            ${metadataThreadId},
            NULL,
            'assistant',
            'First imported answer',
            '[]',
            0,
            '2026-01-02T01:00:00.000Z',
            '2026-01-02T01:00:00.000Z'
          ),
          (
            'message:runtime-layer-legacy:3',
            ${metadataThreadId},
            NULL,
            'user',
            'Latest imported question',
            '[]',
            0,
            '2026-01-03T01:00:00.000Z',
            '2026-01-03T01:00:00.000Z'
          ),
          (
            'message:runtime-layer-legacy:failure',
            ${failureThreadId},
            NULL,
            'user',
            'Imported context must load before archive',
            '[]',
            0,
            '2026-01-03T01:00:00.000Z',
            '2026-01-03T01:00:00.000Z'
          )
      `;

      yield* importer.reconcileShells;
      assert.isTrue((yield* maintenance.verify).valid);

      yield* threadManagement.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("runtime-layer-legacy-metadata-update"),
        threadId: metadataThreadId,
        title: "Updated after import",
      });
      const updatedProjection = yield* threadManagement.getThreadProjection(metadataThreadId);
      assert.equal(updatedProjection.thread.title, "Updated after import");
      assert.deepEqual(
        updatedProjection.messages.map((message) => message.text),
        ["First imported question", "First imported answer", "Latest imported question"],
      );

      yield* sql`
        ALTER TABLE projection_thread_messages
        RENAME TO projection_thread_messages_unavailable
      `;
      const { projectionFailure, hydrationFailure } = yield* Effect.all({
        projectionFailure: threadManagement.getThreadProjection(failureThreadId).pipe(Effect.flip),
        hydrationFailure: threadManagement
          .dispatch({
            type: "thread.archive",
            commandId: CommandId.make("runtime-layer-legacy-failed-archive"),
            threadId: failureThreadId,
          })
          .pipe(Effect.flip),
      }).pipe(
        Effect.ensuring(
          sql`
            ALTER TABLE projection_thread_messages_unavailable
            RENAME TO projection_thread_messages
          `.pipe(Effect.orDie),
        ),
      );
      assert.instanceOf(projectionFailure, Orchestrator.OrchestratorProjectionError);
      assert.instanceOf(projectionFailure.cause, LegacyV1ThreadImporter.LegacyV1ThreadImportError);
      assert.instanceOf(hydrationFailure, Orchestrator.OrchestratorDispatchError);
      assert.instanceOf(hydrationFailure.cause, LegacyV1ThreadImporter.LegacyV1ThreadImportError);

      const projectionAfterFailure = yield* orchestrator.getThreadProjection(failureThreadId);
      assert.isNull(projectionAfterFailure.thread.archivedAt);

      yield* threadManagement.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("runtime-layer-legacy-retried-archive"),
        threadId: failureThreadId,
      });
      const projectionAfterRetry = yield* threadManagement.getThreadProjection(failureThreadId);
      assert.isNotNull(projectionAfterRetry.thread.archivedAt);
    }),
  );
});

const writeHtmlRenderRun = Effect.fn("test.writeHtmlRenderRun")(function* (input: {
  readonly threadId: ThreadId;
  readonly key: string;
  readonly ordinal: number;
}) {
  const eventSink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const runId = RunId.make(`html-fork-run:${input.key}`);
  const messageId = MessageId.make(`html-fork-message:${input.key}`);
  const attachmentId = createAttachmentId(input.threadId, "html")!;
  const fileSystem = yield* FileSystem.FileSystem;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const pagePath = (yield* Path.Path).join(attachmentsDir, `${attachmentId}.html`);
  yield* fileSystem.makeDirectory(attachmentsDir, { recursive: true });
  yield* fileSystem.writeFileString(pagePath, "<p>Page</p>");
  yield* eventSink.write({
    events: [
      {
        id: EventId.make(`html-fork-run:${input.key}`),
        type: "run.created",
        threadId: input.threadId,
        runId,
        occurredAt: now,
        payload: {
          id: runId,
          threadId: input.threadId,
          ordinal: input.ordinal,
          providerInstanceId: modelSelection.instanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: messageId,
          rootNodeId: null,
          activeAttemptId: null,
          status: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        },
      },
      {
        id: EventId.make(`html-fork-message:${input.key}`),
        type: "message.updated",
        threadId: input.threadId,
        runId,
        occurredAt: now,
        payload: {
          id: messageId,
          threadId: input.threadId,
          runId,
          nodeId: null,
          role: "user",
          text: "Publish a page",
          attachments: [],
          streaming: false,
          createdBy: "user",
          creationSource: "web",
          createdAt: now,
          updatedAt: now,
        },
      },
      {
        id: EventId.make(`html-fork-item:${input.key}`),
        type: "turn-item.updated",
        threadId: input.threadId,
        runId,
        occurredAt: now,
        payload: {
          id: TurnItemId.make(`html-fork-item:${input.key}`),
          type: "dynamic_tool",
          threadId: input.threadId,
          runId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 0,
          status: "completed",
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          toolName: "mcp__t3-code__html_render",
          input: {},
          output: [
            {
              type: "text",
              text: JSON.stringify({ htmlRender: { attachmentId, title: "Page", height: 300 } }),
            },
          ],
        },
      },
    ],
  });
  return { runId, pagePath };
});

it.layer(layerTest)("OrchestrationV2LayerLive lifecycle", (it) => {
  it.effect("deleting a thread deletes nested and archived subagent threads", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const parentId = ThreadId.make("runtime-delete-nested-parent");
      const childId = ThreadId.make("runtime-delete-nested-child");
      const grandchildId = ThreadId.make("runtime-delete-nested-grandchild");
      const otherId = ThreadId.make("runtime-delete-nested-other");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("runtime-delete-nested-create"),
        createdBy: "user",
        creationSource: "web",
        threadId: parentId,
        projectId: ProjectId.make("runtime-delete-nested-project"),
        title: "Parent",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const parent = (yield* orchestrator.getThreadProjection(parentId)).thread;
      const subagentOf = (id: ThreadId, parentThreadId: ThreadId, archived: boolean) => ({
        id: EventId.make(`runtime-delete-nested-${id}-created`),
        type: "thread.created" as const,
        threadId: id,
        occurredAt: now,
        payload: {
          ...parent,
          id,
          creationSource: "provider" as const,
          archivedAt: archived ? now : null,
          lineage: {
            parentThreadId,
            rootThreadId: parentId,
            relationshipToParent: "subagent" as const,
          },
        },
      });
      yield* eventSink.write({
        events: [
          subagentOf(childId, parentId, true),
          subagentOf(grandchildId, childId, false),
          // A sibling's subagent in the same family stays.
          subagentOf(otherId, ThreadId.make("runtime-delete-nested-sibling"), false),
        ],
      });

      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("runtime-delete-nested-delete"),
        threadId: parentId,
      });

      assert.isNotNull((yield* orchestrator.getThreadProjection(childId)).thread.deletedAt);
      assert.isNotNull((yield* orchestrator.getThreadProjection(grandchildId)).thread.deletedAt);
      assert.isNull((yield* orchestrator.getThreadProjection(otherId)).thread.deletedAt);
    }),
  );

  it.effect("applies lifecycle commands idempotently and emits archive/removal shell deltas", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-layer-lifecycle-thread");
      const projectId = ProjectId.make("runtime-layer-lifecycle-project");
      const project = {
        projectId,
        title: "Lifecycle project",
        workspaceRoot: "/workspace/project",
        defaultModelSelection: null,
        createdAt: "2026-09-07T00:00:00.000Z",
      } as const;
      yield* seedProject(project);
      const create = {
        type: "thread.create" as const,
        createdBy: "user" as const,
        creationSource: "web" as const,
        commandId: CommandId.make("runtime-layer-lifecycle-create"),
        threadId,
        projectId,
        title: "Lifecycle thread",
        modelSelection,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        branch: null,
        worktreePath: null,
      };

      const firstCreate = yield* orchestrator.dispatch(create);
      const retriedCreate = yield* orchestrator.dispatch(create);
      assert.equal(retriedCreate.sequence, firstCreate.sequence);
      assert.lengthOf(retriedCreate.storedEvents, 1);

      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("runtime-layer-lifecycle-metadata"),
        threadId,
        title: "Renamed lifecycle thread",
        branch: "feature/v2",
        worktreePath: "/tmp/t3-v2-worktree",
      });
      const staleWorkspaceUpdate = yield* orchestrator
        .dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("runtime-layer-lifecycle-stale-workspace"),
          threadId,
          branch: "feature/stale",
          worktreePath: "/tmp/stale-worktree",
          expectedWorktreePath: null,
        })
        .pipe(Effect.flip);
      assert.instanceOf(staleWorkspaceUpdate, Orchestrator.OrchestratorDispatchError);
      const projectionAfterStaleWorkspaceUpdate = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(projectionAfterStaleWorkspaceUpdate.thread.branch, "feature/v2");
      assert.equal(projectionAfterStaleWorkspaceUpdate.thread.worktreePath, "/tmp/t3-v2-worktree");
      const pullRequestSnapshot = yield* orchestrator.getShellSnapshot();
      const pullRequest = {
        projectId,
        repository: "owner/repository",
        number: 24,
        url: "https://github.com/owner/repository/pull/24",
      };
      yield* moveProject(projectId, "/workspace/moved", "2026-09-07T00:01:00.000Z");
      const staleProjectWorkspace = yield* orchestrator
        .dispatch({
          type: "thread.pull-request.sync",
          commandId: CommandId.make("runtime-layer-lifecycle-pr-sync-stale-project-workspace"),
          threadId,
          projectId,
          snapshotSequence: pullRequestSnapshot.snapshotSequence,
          expected: {
            workspaceRoot: "/workspace/project",
            branch: "feature/v2",
            worktreePath: "/tmp/t3-v2-worktree",
            linkedPullRequest: null,
            branchPullRequest: null,
          },
          branchPullRequest: pullRequest,
        })
        .pipe(Effect.flip);
      assert.instanceOf(staleProjectWorkspace, Orchestrator.OrchestratorDispatchError);
      yield* moveProject(projectId, project.workspaceRoot, "2026-09-07T00:02:00.000Z");
      // An unrelated thread event during discovery must not drop the branch pull request.
      yield* orchestrator.dispatch({
        type: "thread.visit",
        commandId: CommandId.make("runtime-layer-lifecycle-visit-during-pr-sync"),
        threadId,
        visitedAt: "2026-09-07T00:02:30.000Z",
      });
      yield* orchestrator.dispatch({
        type: "thread.pull-request.sync",
        commandId: CommandId.make("runtime-layer-lifecycle-pr-sync"),
        threadId,
        projectId,
        snapshotSequence: pullRequestSnapshot.snapshotSequence,
        expected: {
          workspaceRoot: "/workspace/project",
          branch: "feature/v2",
          worktreePath: "/tmp/t3-v2-worktree",
          linkedPullRequest: null,
          branchPullRequest: null,
        },
        branchPullRequest: pullRequest,
      });
      assert.deepEqual(
        (yield* orchestrator.getThreadProjection(threadId)).thread.branchPullRequest,
        pullRequest,
      );
      const stalePullRequestSync = yield* orchestrator
        .dispatch({
          type: "thread.pull-request.sync",
          commandId: CommandId.make("runtime-layer-lifecycle-pr-sync-stale"),
          threadId,
          projectId,
          snapshotSequence: pullRequestSnapshot.snapshotSequence,
          expected: {
            workspaceRoot: "/workspace/project",
            branch: "feature/v2",
            worktreePath: "/tmp/t3-v2-worktree",
            linkedPullRequest: null,
            branchPullRequest: null,
          },
          branchPullRequest: null,
        })
        .pipe(Effect.flip);
      assert.instanceOf(stalePullRequestSync, Orchestrator.OrchestratorDispatchError);
      const staleLinkedPullRequestReplacement = yield* orchestrator
        .dispatch({
          type: "thread.pull-request.sync",
          commandId: CommandId.make("runtime-layer-lifecycle-pr-sync-stale-replacement"),
          threadId,
          projectId,
          snapshotSequence: pullRequestSnapshot.snapshotSequence,
          expected: {
            workspaceRoot: "/workspace/project",
            branch: "feature/v2",
            worktreePath: "/tmp/t3-v2-worktree",
            linkedPullRequest: null,
            branchPullRequest: pullRequest,
          },
          branchPullRequest: pullRequest,
          linkedPullRequest: pullRequest,
        })
        .pipe(Effect.flip);
      assert.instanceOf(staleLinkedPullRequestReplacement, Orchestrator.OrchestratorDispatchError);
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("runtime-layer-lifecycle-runtime"),
        threadId,
        runtimeMode: "approval-required",
      });
      yield* orchestrator.dispatch({
        type: "thread.interaction-mode.set",
        commandId: CommandId.make("runtime-layer-lifecycle-interaction"),
        threadId,
        interactionMode: "plan",
      });
      yield* orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make("runtime-layer-lifecycle-model"),
        threadId,
        modelSelection: { ...modelSelection, model: "gpt-5.5" },
      });
      yield* orchestrator.dispatch({
        type: "thread.active.reorder",
        commandId: CommandId.make("runtime-layer-lifecycle-active-order"),
        threadId,
        orderKey: "a0",
      });
      assert.equal((yield* orchestrator.getThreadProjection(threadId)).thread.activeOrderKey, "a0");

      const shellOf = (shell: Pick<OrchestrationV2ShellSnapshot, "threads">) =>
        shell.threads.find((thread) => thread.id === threadId)!;
      const untaggedShell = shellOf(yield* orchestrator.getShellSnapshot());
      assert.deepEqual(untaggedShell.activeOrderAt, yield* DateTime.now);
      yield* TestClock.adjust("1 minute");
      for (const [step, tag, tagged, expected] of [
        ["add", "demo", true, ["demo"]],
        ["retry", "demo", true, ["demo"]],
        ["add-other", "private", true, ["demo", "private"]],
        ["remove", "demo", false, ["private"]],
        ["remove-last", "private", false, []],
      ] as const) {
        yield* orchestrator.dispatch({
          type: "thread.tag.set",
          commandId: CommandId.make(`runtime-layer-lifecycle-tag-${step}`),
          threadId,
          tag,
          tagged,
        });
        assert.deepEqual(
          shellOf(yield* orchestrator.getShellSnapshot()).tags ?? [],
          expected,
          step,
        );
      }
      const taggedShell = shellOf(yield* orchestrator.getShellSnapshot());
      // Tags are not activity, so the thread keeps its place in thread lists.
      assert.equal(
        DateTime.toEpochMillis(taggedShell.updatedAt),
        DateTime.toEpochMillis(untaggedShell.updatedAt),
      );

      const group = { id: "handoff", name: "Remote work" };
      const setGroup = (commandId: string, expectedGroup: typeof group | null = null) =>
        orchestrator.dispatch({
          type: "thread.group.set",
          commandId: CommandId.make(commandId),
          threadId,
          group,
          expectedGroup,
        });
      // Clients hide groups while the Labs setting is off. One that still writes is refused.
      assert.instanceOf(
        yield* setGroup("lifecycle-group-off").pipe(Effect.flip),
        Orchestrator.OrchestratorDispatchError,
      );
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({ threadGroupsEnabled: true });
      yield* setGroup("lifecycle-group");
      // The group the thread already has is accepted and changes nothing. Its retry replays.
      const sequence = (yield* orchestrator.getShellSnapshot()).snapshotSequence;
      assert.isUndefined((yield* setGroup("lifecycle-same-group", group)).replayed);
      assert.isTrue((yield* setGroup("lifecycle-same-group", group)).replayed);
      assert.equal((yield* orchestrator.getShellSnapshot()).snapshotSequence, sequence);
      const staleEdit = yield* orchestrator
        .dispatch({
          type: "thread.group.set",
          commandId: CommandId.make("lifecycle-stale-group"),
          threadId,
          group: { id: "other", name: "Review" },
          expectedGroup: null,
        })
        .pipe(Effect.flip);
      assert.instanceOf(staleEdit, Orchestrator.OrchestratorDispatchError);
      // A new icon is a change, and a client that predates icons still passes the membership check.
      const iconGroup = {
        ...group,
        icon: { kind: "lucide" as const, name: "rocket", color: "violet" as const },
      };
      yield* orchestrator.dispatch({
        type: "thread.group.set",
        commandId: CommandId.make("lifecycle-group-icon"),
        threadId,
        group: iconGroup,
        expectedGroup: group,
      });
      assert.deepEqual(shellOf(yield* orchestrator.getShellSnapshot()).group, iconGroup);
      const longMonogram = yield* orchestrator
        .dispatch({
          type: "thread.group.set",
          commandId: CommandId.make("lifecycle-group-long-monogram"),
          threadId,
          group: { ...group, icon: { kind: "monogram", text: "ABC", color: "violet" } },
        })
        .pipe(Effect.flip);
      assert.instanceOf(longMonogram, Orchestrator.OrchestratorDispatchError);
      yield* setGroup("lifecycle-group-no-icon", group);
      const groupedShell = shellOf(yield* orchestrator.getShellSnapshot());
      assert.deepEqual(groupedShell.group, group);
      assert.equal(
        DateTime.toEpochMillis(groupedShell.updatedAt),
        DateTime.toEpochMillis(taggedShell.updatedAt),
      );
      // A new thread starts in the group its create names, and ungrouped while the setting is off.
      const createdGroup = (id: string) =>
        orchestrator
          .dispatch({
            ...create,
            commandId: CommandId.make(`${id}-create`),
            threadId: ThreadId.make(id),
            group,
          })
          .pipe(
            Effect.andThen(orchestrator.getThreadProjection(ThreadId.make(id))),
            Effect.map((projection) => projection.thread.group ?? null),
          );
      assert.deepEqual(yield* createdGroup("lifecycle-grouped-create"), group);
      // A thread that joins a group whose threads all sleep sleeps until the latest wake.
      const sleepers = { id: "sleepers", name: "Sleeping" };
      for (const day of ["20", "25", "22"]) {
        const id = ThreadId.make(`lifecycle-sleeper-${day}`);
        yield* orchestrator.dispatch({
          ...create,
          commandId: CommandId.make(`${id}-c`),
          threadId: id,
          group: sleepers,
        });
        yield* orchestrator.dispatch({
          type: "thread.snooze",
          commandId: CommandId.make(`${id}-s`),
          threadId: id,
          snoozedUntil: `2099-07-${day}T09:00:00.000Z`,
          snoozeReason: "test: snooze",
        });
      }
      // So does a worker that a member launches, and its first message does not wake it.
      const launchWorker = (id: string) =>
        orchestrator
          .dispatch({
            ...create,
            createdBy: "agent",
            creationSource: "mcp",
            commandId: CommandId.make(`${id}-c`),
            threadId: ThreadId.make(id),
            launchedFrom: { threadId: ThreadId.make("lifecycle-sleeper-20") },
            initialMessage: {
              messageId: MessageId.make(`${id}-message`),
              text: "Start the work.",
              attachments: [],
              workspaceStrategy: { type: "root" },
            },
          })
          .pipe(Effect.andThen(orchestrator.getThreadProjection(ThreadId.make(id))));
      const worker = yield* launchWorker("lifecycle-sleeper-worker");
      assert.lengthOf(worker.runs, 1);
      assert.deepEqual(worker.thread.group, sleepers);
      assert.equal(DateTime.formatIso(worker.thread.snoozedUntil!), "2099-07-25T09:00:00.000Z");
      // A subagent saved while subagents still inherited their parent's group never wakes it.
      const sleeperParent = (yield* orchestrator.getThreadProjection(
        ThreadId.make("lifecycle-sleeper-20"),
      )).thread;
      const subagentId = ThreadId.make("lifecycle-sleeper-subagent");
      const subagentRunId = RunId.make("lifecycle-sleeper-subagent-run");
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("lifecycle-sleeper-subagent-created"),
            type: "thread.created",
            threadId: subagentId,
            occurredAt: yield* DateTime.now,
            payload: {
              ...sleeperParent,
              id: subagentId,
              snoozedUntil: null,
              snoozedAt: null,
              lineage: {
                parentThreadId: sleeperParent.id,
                rootThreadId: sleeperParent.id,
                relationshipToParent: "subagent",
              },
            },
          },
          {
            id: EventId.make("lifecycle-sleeper-subagent-run"),
            type: "run.created",
            threadId: subagentId,
            runId: subagentRunId,
            occurredAt: yield* DateTime.now,
            payload: {
              id: subagentRunId,
              threadId: subagentId,
              ordinal: 1,
              providerInstanceId: modelSelection.instanceId,
              modelSelection,
              providerThreadId: null,
              userMessageId: MessageId.make("lifecycle-sleeper-subagent-message"),
              rootNodeId: null,
              activeAttemptId: null,
              status: "completed",
              requestedAt: yield* DateTime.now,
              startedAt: yield* DateTime.now,
              completedAt: yield* DateTime.now,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
        ],
      });
      // Nor does a fork of it join that stale group.
      const subagentForkId = ThreadId.make("lifecycle-sleeper-subagent-fork");
      yield* orchestrator.dispatch({
        type: "thread.fork",
        commandId: CommandId.make("lifecycle-sleeper-subagent-fork"),
        sourceThreadId: subagentId,
        targetThreadId: subagentForkId,
        sourcePoint: { type: "run", runId: subagentRunId },
        createdBy: "user",
        creationSource: "web",
      });
      assert.isNull((yield* orchestrator.getThreadProjection(subagentForkId)).thread.group ?? null);
      const joinerId = ThreadId.make("lifecycle-joiner");
      yield* orchestrator.dispatch({
        ...create,
        commandId: CommandId.make("lifecycle-joiner-c"),
        threadId: joinerId,
      });
      yield* orchestrator.dispatch({
        type: "thread.group.set",
        commandId: CommandId.make("lifecycle-joiner-g"),
        threadId: joinerId,
        group: sleepers,
      });
      const joiner = (yield* orchestrator.getThreadProjection(joinerId)).thread;
      assert.equal(DateTime.formatIso(joiner.snoozedUntil!), "2099-07-25T09:00:00.000Z");
      yield* settings.updateSettings({ threadGroupsEnabled: false });
      assert.isNull(yield* createdGroup("lifecycle-ungrouped-create"));
      const workerWhileOff = yield* launchWorker("lifecycle-worker-while-off");
      assert.isNull(workerWhileOff.thread.group ?? null);

      const preAutoProjection = yield* orchestrator.getThreadProjection(threadId);
      const staleAutoSettle = yield* orchestrator.dispatch({
        type: "thread.auto-settle",
        commandId: CommandId.make("runtime-layer-lifecycle-auto-settle-stale"),
        threadId,
        snapshotAt: DateTime.makeUnsafe(
          DateTime.toEpochMillis(preAutoProjection.thread.updatedAt) - 1,
        ),
      });
      assert.deepEqual(staleAutoSettle.storedEvents, []);
      yield* orchestrator.dispatch({
        type: "thread.auto-settle",
        commandId: CommandId.make("runtime-layer-lifecycle-auto-settle"),
        threadId,
        snapshotAt: preAutoProjection.thread.updatedAt,
      });
      const autoSettledProjection = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(autoSettledProjection.thread.settledOverride, "settled");
      assert.isNull(autoSettledProjection.thread.activeOrderKey);
      yield* orchestrator.dispatch({
        type: "thread.unsettle",
        commandId: CommandId.make("runtime-layer-lifecycle-auto-unsettle"),
        threadId,
        reason: "user",
      });
      const postUnsettleProjection = yield* orchestrator.getThreadProjection(threadId);
      const overriddenAutoSettle = yield* orchestrator.dispatch({
        type: "thread.auto-settle",
        commandId: CommandId.make("runtime-layer-lifecycle-auto-settle-overridden"),
        threadId,
        snapshotAt: postUnsettleProjection.thread.updatedAt,
      });
      assert.deepEqual(overriddenAutoSettle.storedEvents, []);

      yield* orchestrator.dispatch({
        type: "thread.snooze",
        commandId: CommandId.make("snooze-reopened-group-member"),
        threadId,
        snoozedUntil: "2099-07-25T09:00:00.000Z",
        snoozeReason: "test: snooze",
      });
      const [thread] = yield* (yield* ProjectionStore.ProjectionStoreV2).getSettlementCandidates(
        threadId,
      );
      assert.isDefined(thread);
      const mergedAt = yield* DateTime.now;
      const settledAt = resolveAutoSettlementAt({
        thread,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(mergedAt) },
        nowMs: DateTime.toEpochMillis(mergedAt),
        autoSettleOnMerge: true,
        autoSettleAfterDays: null,
      });
      assert.isNotNull(settledAt);
      yield* orchestrator.dispatch({
        type: "thread.auto-settle",
        commandId: CommandId.make("runtime-layer-lifecycle-settle"),
        threadId,
        snapshotAt: thread.updatedAt,
        settledAt,
      });
      const settledProjection = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(settledProjection.thread.settledOverride, "settled");
      assert.isNull(settledProjection.thread.snoozedUntil);
      assert.isNotNull(settledProjection.thread.settledAt);

      yield* orchestrator.dispatch({
        type: "thread.unsettle",
        commandId: CommandId.make("runtime-layer-lifecycle-unsettle"),
        threadId,
        reason: "user",
      });
      const activeProjection = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(activeProjection.thread.settledOverride, "active");
      assert.isNull(activeProjection.thread.settledAt);
      assert.isNotNull(activeProjection.thread.unsettledAt);
      const activeShell = (yield* orchestrator.getShellSnapshot()).threads.find(
        (thread) => thread.id === threadId,
      );
      assert.deepEqual(activeShell?.unsettledAt, activeProjection.thread.unsettledAt);

      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("runtime-layer-lifecycle-resettle"),
        threadId,
      });
      yield* orchestrator.dispatch({
        type: "thread.pin",
        commandId: CommandId.make("runtime-layer-lifecycle-pin-settled"),
        threadId,
      });
      const pinnedProjection = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(pinnedProjection.thread.settledOverride, "active");
      assert.isNotNull(pinnedProjection.thread.unsettledAt);

      const archive = yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("runtime-layer-lifecycle-archive"),
        threadId,
      });
      const archivedShell = yield* orchestrator.getShellSnapshot();
      assert.notInclude(
        archivedShell.threads.map((thread) => thread.id),
        threadId,
      );
      assert.include(
        archivedShell.archivedThreads.map((thread) => thread.id),
        threadId,
      );
      const activeOnlyShell = yield* orchestrator.getShellSnapshot({ location: "active" });
      assert.notInclude(
        activeOnlyShell.threads.map((thread) => thread.id),
        threadId,
      );
      assert.lengthOf(activeOnlyShell.archivedThreads, 0);
      const archiveOnlyShell = yield* orchestrator.getShellSnapshot({ location: "archive" });
      assert.lengthOf(archiveOnlyShell.threads, 0);
      assert.include(
        archiveOnlyShell.archivedThreads.map((thread) => thread.id),
        threadId,
      );
      assert.deepEqual(
        shellStreamItemFromThreadShell({
          stored: archive.storedEvents[0]!,
          shell: yield* orchestrator.getThreadShell(threadId),
        }),
        {
          kind: "thread.removed",
          sequence: archive.sequence,
          location: "active",
          threadId,
        },
      );

      const remove = yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("runtime-layer-lifecycle-delete"),
        threadId,
      });
      const deletedShell = yield* orchestrator.getShellSnapshot();
      assert.notInclude(
        deletedShell.threads.map((thread) => thread.id),
        threadId,
      );
      assert.notInclude(
        deletedShell.archivedThreads.map((thread) => thread.id),
        threadId,
      );
      assert.deepEqual(
        shellStreamItemFromThreadShell({
          stored: remove.storedEvents[0]!,
          shell: yield* orchestrator.getThreadShell(threadId),
        }),
        {
          kind: "thread.removed",
          sequence: remove.sequence,
          location: "active",
          threadId,
          deleted: true,
        },
      );

      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(projection.thread.title, "Renamed lifecycle thread");
      assert.equal(projection.thread.branch, "feature/v2");
      assert.equal(projection.thread.worktreePath, "/tmp/t3-v2-worktree");
      assert.equal(projection.thread.runtimeMode, "approval-required");
      assert.equal(projection.thread.interactionMode, "plan");
      assert.equal(projection.thread.modelSelection.model, "gpt-5.5");
      assert.isNotNull(projection.thread.archivedAt);
      assert.isNotNull(projection.thread.deletedAt);
    }),
  );

  // A thread watching a pull request, with a wake queued behind a running turn.
  const queuedWatchWake = (prefix: string) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make(`${prefix}-auto-settle`);
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${prefix}-create`),
        threadId,
        projectId: ProjectId.make(`${prefix}-project`),
        title: "Queued watch wake",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
      });
      const key = { host: "github.com", repository: "pingdotgg/t3code", number: 7 };
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make(`${prefix}-start`),
        threadId,
        ...key,
        watching: true,
        link: { url: "https://github.com/pingdotgg/t3code/pull/7", source: "agent" },
      });
      const started = (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch;
      assert.isDefined(started);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${prefix}-active`),
        threadId,
        messageId: MessageId.make(`${prefix}-active`),
        text: "Merge it",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });
      const wakeMessageId = MessageId.make(prefix);
      yield* orchestrator.dispatch({
        type: "thread.pull-request-watch.sync",
        commandId: CommandId.make(`${prefix}-sync`),
        threadId,
        ...key,
        startedAt: started.startedAt,
        watch: { ...started, headSha: "merged", wakes: 1 },
        wake: {
          messageId: wakeMessageId,
          text: "Update",
          notification: { source: { kind: "monitor" }, outcome: "updated", summary: "#7 merged" },
        },
      });
      const before = yield* orchestrator.getThreadProjection(threadId);
      const activeRun = before.runs.find((run) => run.status === "starting");
      const wakeRun = before.runs.find((run) => run.userMessageId === wakeMessageId);
      assert.isDefined(activeRun);
      assert.isDefined(wakeRun);
      assert.equal(wakeRun.status, "queued");
      assert.notEqual(wakeRun.queueHeld, true);
      return { threadId, activeRun, wakeRun };
    });

  it.effect.each(["recovered", "still failed", "failed again"] as const)(
    "revalidates a queued monitor alert when its subject is %s",
    (scenario) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const key = (part: string) => `monitor-${scenario.replaceAll(" ", "-")}-${part}`;
        const subject = yield* queuedWatchWake(key("subject"));
        const recipient = yield* queuedWatchWake(key("recipient"));
        const failedRun = subject.wakeRun;
        const now = yield* DateTime.now;
        const update = (run: typeof failedRun, status: "completed" | "failed", suffix: string) => ({
          id: EventId.make(key(suffix)),
          type: "run.updated" as const,
          threadId: run.threadId,
          occurredAt: now,
          payload: { ...run, status, queuePosition: null, completedAt: now },
        });
        yield* eventSink.write({
          commandId: CommandId.make(`command:runtime-reconcile:${key("subject-initial")}`),
          events: [
            update(failedRun, "failed", "initial-failure"),
            update(subject.activeRun, "completed", "initial-older-run"),
          ],
        });
        const send = (id: string, runId?: typeof failedRun.id) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(key(id)),
            threadId: recipient.threadId,
            messageId: MessageId.make(key(id)),
            text: id,
            attachments: [],
            createdBy: runId === undefined ? "user" : "agent",
            creationSource: runId === undefined ? "mcp" : "server",
            dispatchMode: { type: "queue_after_active" },
            ...(runId === undefined
              ? {}
              : {
                  explicitQueue: true as const,
                  notification: {
                    source: {
                      kind: "monitor" as const,
                      failedRun: { threadId: subject.threadId, runId },
                    },
                    outcome: "failed" as const,
                    summary: id,
                  },
                }),
          });
        yield* send("monitor-first-alert", failedRun.id);
        if (scenario !== "still failed") {
          const messageId = MessageId.make(key("subject-next"));
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(key("subject-next")),
            threadId: subject.threadId,
            messageId,
            text: "Try the operation again",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
            dispatchMode: { type: "start_immediately" },
          });
          const newerRun = (yield* orchestrator.getThreadProjection(subject.threadId)).runs.find(
            (run) => run.userMessageId === messageId,
          );
          assert.isDefined(newerRun);
          yield* eventSink.write({
            commandId: CommandId.make(`command:runtime-reconcile:${key("subject-newer")}`),
            events: [
              update(newerRun, scenario === "recovered" ? "completed" : "failed", "newer-run"),
            ],
          });
          if (scenario === "failed again") yield* send("monitor-new-alert", newerRun.id);
        }
        yield* send("ordinary-user-message");
        yield* eventSink.write({
          commandId: CommandId.make(`command:runtime-reconcile:${key("recipient-completed")}`),
          events: [
            update(recipient.activeRun, "completed", "recipient-done"),
            update(recipient.wakeRun, "completed", "recipient-fixture-wake-cleared"),
          ],
        });
        yield* orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make(key("start-recipient-queue")),
          threadId: recipient.threadId,
        });
        const after = yield* orchestrator.getThreadProjection(recipient.threadId);
        const runFor = (id: string) => after.runs.find((run) => run.userMessageId === key(id));
        // A direct human message never waits behind queued agent runs, so it starts
        // ahead of the monitor alerts; each alert revalidates when its turn comes.
        assert.equal(runFor("ordinary-user-message")?.status, "starting");
        assert.equal(runFor("monitor-first-alert")?.status, "queued");
        const ordinaryRun = runFor("ordinary-user-message");
        assert.isDefined(ordinaryRun);
        yield* eventSink.write({
          commandId: CommandId.make(`command:runtime-reconcile:${key("ordinary-done")}`),
          events: [update(ordinaryRun, "completed", "ordinary-done")],
        });
        yield* orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make(key("start-recipient-queue-again")),
          threadId: recipient.threadId,
        });
        const final = yield* orchestrator.getThreadProjection(recipient.threadId);
        const finalRunFor = (id: string) => final.runs.find((run) => run.userMessageId === key(id));
        assert.equal(
          finalRunFor("monitor-first-alert")?.status,
          scenario === "still failed" ? "starting" : "cancelled",
        );
        assert.isTrue(final.messages.some((message) => message.id === key("monitor-first-alert")));
        if (scenario === "failed again") {
          assert.equal(finalRunFor("monitor-new-alert")?.status, "starting");
        }
      }),
  );

  // regression: #29898 settle on merge cancelled a watch wake queued behind the finished run
  it.effect("automatic settlement defers a held wake only within the queued-turn grace", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const { threadId, activeRun, wakeRun } = yield* queuedWatchWake("pr-watch-held-wake");
      const now = yield* DateTime.now;
      // Startup recovery's command prefix skips the completion reaction, as after a restart.
      yield* eventSink.write({
        commandId: CommandId.make("command:runtime-reconcile:pr-watch-held-wake"),
        events: [
          {
            id: EventId.make("pr-watch-held-wake-completed"),
            type: "run.updated",
            threadId,
            occurredAt: now,
            payload: { ...activeRun, status: "completed", completedAt: now },
          },
          {
            id: EventId.make("pr-watch-held-wake-hold"),
            type: "run.updated",
            threadId,
            occurredAt: now,
            payload: { ...wakeRun, queueHeld: true },
          },
        ],
      });
      const autoSettle = (commandId: string) =>
        Effect.flatMap(orchestrator.getThreadShell(threadId), (shell) =>
          orchestrator.dispatch({
            type: "thread.auto-settle",
            commandId: CommandId.make(commandId),
            threadId,
            snapshotAt: shell?.updatedAt ?? now,
          }),
        );
      const early = yield* autoSettle("pr-watch-held-wake-early");
      assert.deepEqual(early.storedEvents, []);
      const deferred = yield* orchestrator.getThreadProjection(threadId);
      assert.isNull(deferred.thread.settledAt);
      assert.equal(deferred.runs.find((run) => run.id === wakeRun.id)?.status, "queued");

      // The 15-minute settle grace still holds past the old 2-minute window.
      yield* TestClock.adjust(5 * 60 * 1_000);
      const withinGrace = yield* autoSettle("pr-watch-held-wake-within-grace");
      assert.deepEqual(withinGrace.storedEvents, []);
      assert.isNull((yield* orchestrator.getThreadProjection(threadId)).thread.settledAt);

      yield* TestClock.adjust(Orchestrator.QUEUED_TURN_START_GRACE_MS);
      const replayed = yield* autoSettle("pr-watch-held-wake-early");
      assert.isTrue(replayed.replayed);
      assert.deepEqual(replayed.storedEvents, []);
      yield* autoSettle("pr-watch-held-wake-late");
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.isNotNull(after.thread.settledAt);
      assert.equal(after.runs.find((run) => run.id === wakeRun.id)?.status, "cancelled");
    }),
  );

  it.effect.each(["archive", "delete"] as const)(
    "a message sent to a thread after %s is refused and starts no provider turn",
    (lifecycle) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const threadId = ThreadId.make(`message-after-${lifecycle}`);
        const projectId = ProjectId.make(`message-after-${lifecycle}-project`);
        yield* seedProject({
          projectId,
          title: "Hidden thread",
          workspaceRoot: `/workspace/message-after-${lifecycle}`,
          defaultModelSelection: null,
          createdAt: "2026-10-01T00:00:00.000Z",
        });
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`message-after-${lifecycle}-create`),
          threadId,
          projectId,
          title: "Hidden thread",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        yield* orchestrator.dispatch({
          type: lifecycle === "archive" ? "thread.archive" : "thread.delete",
          commandId: CommandId.make(`message-after-${lifecycle}-lifecycle`),
          threadId,
        });
        const commandId = CommandId.make(`message-after-${lifecycle}-send`);
        const sent = yield* orchestrator
          .dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId,
            threadId,
            messageId: MessageId.make(`message-after-${lifecycle}-send`),
            text: "Work on a hidden thread",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          })
          .pipe(Effect.exit);
        assert.deepEqual(
          (yield* outbox.listByCommandId(commandId)).map((effect) => effect.request.type),
          [],
        );
        assert.isTrue(Exit.isFailure(sent));
      }),
  );

  it.effect.each([
    ["completed", "shell", false],
    ["cancelled", "shell", false],
    ["completed", "watchdog-monitor", false],
    ["failed", "awaited-monitor", false],
    ["completed", "awaited-monitor", true],
  ] as const)(
    "admits a restart continuation of a %s run that lost a %s: %s",
    ([status, kind, admitted]) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make(`runtime-layer-restart-${status}-${kind}-source`);
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`restart-${status}-${kind}-create`),
          threadId,
          projectId: ProjectId.make("restart-project"),
          title: "Restart",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: "/tmp/runtime-layer-restart-failed",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`restart-${status}-${kind}-user-message`),
          threadId,
          messageId: MessageId.make(`restart-${status}-${kind}-user-message`),
          text: "Original work",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "start_immediately" },
        });
        const original = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        const now = yield* DateTime.now;
        yield* eventSink.commitCommand({
          commandId: CommandId.make(`restart-${status}-${kind}-reconcile`),
          threadId,
          commandType: "provider-runtime.reconcile",
          acceptedAt: now,
          events: [
            {
              id: EventId.make(`restart-${status}-${kind}-run`),
              type: "run.updated",
              threadId,
              runId: original.id,
              occurredAt: now,
              payload: { ...original, status, completedAt: now },
            },
            {
              id: EventId.make(`restart-${status}-${kind}-work`),
              type: "run.background-work-cancelled",
              threadId,
              runId: original.id,
              occurredAt: now,
              payload: {
                runId: original.id,
                restartCancelledBackgroundWork: [
                  kind === "shell"
                    ? { kind, label: "sleep 25" }
                    : {
                        kind: "monitor",
                        label: "sleep 25",
                        ...(kind === "awaited-monitor" ? { awaited: true as const } : {}),
                      },
                ],
              },
            },
          ],
          effects: [],
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "server",
          commandId: CommandId.make(`restart-${status}-${kind}-continuation`),
          threadId,
          messageId: MessageId.make(`restart-${status}-${kind}-continuation`),
          text: "Note: the T3 server restarted.",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "start_immediately" },
          restartContinuationOfRunId: original.id,
        });
        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(projection.runs[0]?.status, status);
        assert.deepEqual(
          projection.runs.slice(1).map((run) => run.restartContinuationOfRunId),
          admitted ? [original.id] : [],
        );
      }),
  );

  it.effect.each(["settle", "archive"] as const)(
    "applies an agent's %s of its own thread once the turn completes",
    (action) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const threadManagement = yield* ThreadManagementService.ThreadManagementService;
        const projectId = ProjectId.make(`runtime-layer-${action}-after-run-project`);
        const threadId = ThreadId.make(`runtime-layer-${action}-after-run-thread`);

        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`runtime-layer-${action}-after-run-create`),
          threadId,
          projectId,
          title: "Organize after run",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: "/tmp/runtime-layer-after-run",
        });
        const sideChatId = ThreadId.make(`runtime-layer-${action}-after-run-side-chat`);
        yield* orchestrator.dispatch({
          type: "thread.fork",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`runtime-layer-${action}-after-run-side-chat`),
          sourceThreadId: threadId,
          targetThreadId: sideChatId,
          sourcePoint: { type: "latest_stable" },
          sideChat: true,
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`runtime-layer-${action}-after-run-message`),
          threadId,
          messageId: MessageId.make(`runtime-layer-${action}-after-run-message`),
          text: `Fix it and then ${action} this thread.`,
          attachments: [],
          modelSelection,
          dispatchMode: { type: "start_immediately" },
        });
        const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0];
        if (run === undefined) return yield* Effect.die(new Error("Run missing."));

        const applied = yield* orchestrator
          .streamStoredEventsFrom({
            threadId,
            afterSequence: 0,
            eventType: action === "archive" ? "thread.archived" : "thread.settled",
          })
          .pipe(Stream.runHead, Effect.forkChild);
        const result = yield* threadManagement.closeThread({
          action,
          threadId,
          commandId: CommandId.make(`runtime-layer-${action}-after-run-request`),
          byOwnAgent: true,
          ...(action === "settle" ? { escalationRef: "reviewer receipt 42" } : {}),
        });
        assert.deepEqual(
          result,
          action === "archive" ? { archivesWhenTurnEnds: true } : { settlesWhenTurnEnds: true },
        );
        const during = (yield* orchestrator.getThreadProjection(threadId)).thread;
        assert.isNull(during.settledOverride);
        assert.isNull(during.archivedAt);
        const now = yield* DateTime.now;
        yield* eventSink.write({
          commandId: CommandId.make(`runtime-layer-${action}-after-run-completed`),
          events: [
            {
              id: EventId.make(`runtime-layer-after-run-reply:${run.id}`),
              type: "message.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: {
                id: MessageId.make(`runtime-layer-after-run-reply:${run.id}`),
                threadId,
                runId: run.id,
                nodeId: null,
                role: "assistant",
                text: "Requested scope verified against the live server. An optional server detail remains unverified.",
                attachments: [],
                streaming: false,
                createdBy: "agent",
                creationSource: "provider",
                createdAt: now,
                updatedAt: now,
              },
            },
            {
              id: EventId.make(`runtime-layer-${action}-after-run-completed`),
              type: "run.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "completed", startedAt: now, completedAt: now },
            },
          ],
        });
        yield* Fiber.join(applied);

        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(projection.runs[0]?.status, "completed");
        const sideChat = (yield* orchestrator.getThreadProjection(sideChatId)).thread;
        if (action === "archive") {
          assert.isNotNull(projection.thread.archivedAt);
          assert.isNotNull(sideChat.archivedAt);
        } else {
          assert.equal(projection.thread.settledOverride, "settled");
          assert.isNull(sideChat.archivedAt);
        }
      }),
  );

  it.effect.each(["rejection", "timeout", "interruption"] as const)(
    "archives the isolated settlement control after %s and leaves the human thread open",
    (outcome) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const management = yield* ThreadManagementService.ThreadManagementService;
        const now = yield* DateTime.now;
        const projectId = ProjectId.make("settlement-control-project");
        const controlId = ThreadId.make(`settlement-control-${outcome}`);
        const humanId = ThreadId.make(`unfinished-human-${outcome}`);
        const ready = yield* Deferred.make<void>();

        yield* seedProject({
          projectId,
          title: "Settlement verification",
          workspaceRoot: "/workspace/settlement-verification",
          defaultModelSelection: null,
          createdAt: DateTime.formatIso(now),
        });
        const seedThread = (threadId: ThreadId, createdBy: "agent" | "user") => {
          const userMessageId = MessageId.make(`${threadId}:prompt`);
          const run = makeRun(threadId, RunId.make(`${threadId}:run`), now, { userMessageId });
          const prompt = makeMessage(threadId, userMessageId, now, {
            runId: run.id,
            role: "user",
            createdBy,
            creationSource: createdBy === "agent" ? "mcp" : "web",
            text: createdBy === "agent" ? "Report the remaining work." : "Finish the open work.",
          });
          const reply = makeMessage(threadId, MessageId.make(`${threadId}:reply`), now, {
            runId: run.id,
            text: "Work is not finished: the remaining step is still open and nothing is confirmed done.",
          });
          return eventSink.write({
            events: [
              threadCreatedEvent(
                `${threadId}:created`,
                makeThread(threadId, now, {
                  projectId,
                  createdBy,
                  creationSource: createdBy === "agent" ? "mcp" : "web",
                }),
              ),
              runEvent(`${threadId}:run-created`, "run.created", run),
              ...[prompt, reply].map((message) => ({
                id: EventId.make(`${message.id}:recorded`),
                type: "message.updated" as const,
                threadId,
                runId: run.id,
                occurredAt: now,
                payload: message,
              })),
            ],
          });
        };
        yield* seedThread(humanId, "user");
        const control = Effect.gen(function* () {
          yield* Effect.acquireRelease(seedThread(controlId, "agent"), () =>
            orchestrator
              .dispatch({
                type: "thread.archive",
                commandId: CommandId.make(`${controlId}:archive`),
                threadId: controlId,
              })
              .pipe(Effect.orDie),
          );
          yield* Deferred.succeed(ready, undefined);
          if (outcome !== "rejection") return yield* Effect.never;
          const refused = yield* management
            .closeThread({
              action: "settle",
              commandId: CommandId.make(`${controlId}:settle`),
              threadId: controlId,
              byOwnAgent: true,
            })
            .pipe(Effect.flip);
          assert.equal(refused._tag, "ThreadManagementSettlementRefusedError");
        }).pipe(Effect.scoped);

        if (outcome === "rejection") {
          yield* control;
        } else if (outcome === "timeout") {
          const running = yield* control.pipe(Effect.timeoutOption("1 second"), Effect.forkChild);
          yield* Deferred.await(ready);
          yield* TestClock.adjust(1_000);
          assert.isTrue(Option.isNone(yield* Fiber.join(running)));
        } else {
          const running = yield* control.pipe(Effect.forkChild);
          yield* Deferred.await(ready);
          yield* Fiber.interrupt(running);
        }

        const archived = yield* orchestrator.getThreadProjection(controlId);
        assert.isNotNull(archived.thread.archivedAt);
        assert.isNull(archived.thread.settledAt);
        assert.equal(archived.messages.length, 2);
        const { threads } = yield* orchestrator.getShellSnapshot({
          location: "active",
          unsettledOnly: true,
        });
        assert.isFalse(threads.some((thread) => thread.id === controlId));
        assert.isTrue(threads.some((thread) => thread.id === humanId));
      }),
  );

  it.effect(
    "applies an agent's settle of its own thread after a queued message was cancelled",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadManagement = yield* ThreadManagementService.ThreadManagementService;
        const threadId = ThreadId.make("runtime-layer-settle-after-queue-cancel");
        const thread = yield* queueTestThread(threadId);
        yield* thread.send("finish", "user", true);
        yield* thread.send("dropped", "user", false);
        yield* orchestrator.dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make(`${threadId}:cancel`),
          threadId,
          runId: (yield* thread.runFor("dropped")).id,
        });
        const { projectId } = (yield* orchestrator.getThreadProjection(threadId)).thread;
        // closeThread runs this in the background; joining it here ends the test on a dropped request.
        const close = yield* threadManagement
          .closeAfterRun({
            action: "settle",
            projectId,
            threadId,
            runId: (yield* thread.runFor("finish")).id,
          })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* thread.end("finish", "completed");
        yield* Fiber.join(close);

        const settled = (yield* orchestrator.getThreadProjection(threadId)).thread;
        assert.equal(settled.settledOverride, "settled");
      }),
  );

  it.effect("archives an agent's own thread when Stop ends its last subagent", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("archive-after-stop");
      const run = makeRun(threadId, RunId.make("archive-after-stop"), now, { status: "running" });
      const item = makeTurnItem(threadId, TurnItemId.make("archive-after-stop"), now, {
        type: "subagent",
        runId: run.id,
        status: "running",
        subagentId: NodeId.make("archive-after-stop"),
        origin: "provider_native",
        driver,
        providerInstanceId: run.providerInstanceId,
        childThreadId: null,
        prompt: "Review the change.",
        result: null,
      });
      yield* eventSink.write({
        events: [
          threadCreatedEvent("archive-thread", makeThread(threadId, now)),
          runEvent("archive-run", "run.created", run),
          turnItemUpdatedEvent("archive-subagent", item),
        ],
      });

      const attempted = yield* Deferred.make<void>();
      const close = orchestrator.closeThreadIfUnchanged;
      using _close = vi
        .spyOn(orchestrator, "closeThreadIfUnchanged")
        .mockImplementationOnce((input) =>
          close(input).pipe(Effect.ensuring(Deferred.succeed(attempted, undefined))),
        );
      const result = yield* threadManagement.closeThread({
        action: "archive",
        threadId,
        commandId: CommandId.make("archive-after-stop"),
        byOwnAgent: true,
      });
      assert.deepEqual(result, { archivesWhenTurnEnds: true });
      yield* eventSink.write({
        events: [
          runEvent("archive-completed", "run.updated", {
            ...run,
            status: "completed",
            completedAt: now,
          }),
        ],
      });
      yield* Deferred.await(attempted);
      assert.isNull((yield* orchestrator.getThreadProjection(threadId)).thread.archivedAt);

      yield* eventSink.write({
        events: [
          turnItemUpdatedEvent(
            "archive-stop-request",
            makeTurnItem(threadId, TurnItemId.make("archive-stop-request"), now, {
              type: "run_interrupt_request",
              runId: run.id,
              message: "Stopped by user",
            }),
          ),
          turnItemUpdatedEvent("archive-stop", {
            ...item,
            status: "interrupted",
            completedAt: now,
          }),
        ],
      });
      yield* orchestrator
        .streamStoredEventsFrom({ threadId, afterSequence: 0, eventType: "thread.archived" })
        .pipe(Stream.runHead);
      assert.isNotNull((yield* orchestrator.getThreadProjection(threadId)).thread.archivedAt);
    }),
  );

  it.effect.each([
    "queued follow-up",
    "unread message",
    "undelivered subagent result",
    "background work",
  ] as const)("holds an agent's archive of its own thread for a %s", (work) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const key = `runtime-layer-archive-holds-${work.replaceAll(" ", "-")}`;
      const threadId = ThreadId.make(key);
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${key}-create`),
        threadId,
        projectId: ProjectId.make(`${key}-project`),
        title: "Archive holds",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: "/tmp/runtime-layer-archive-holds",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${key}-message`),
        threadId,
        messageId: MessageId.make(`${key}-message`),
        text: "Archive this thread.",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });
      const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      const requestedAt = yield* DateTime.now;
      const requestedSequence = yield* orchestrator.getThreadEventSequence(threadId);
      const writeState = (step: string, busy: boolean) =>
        eventSink.write({
          events: [
            {
              id: EventId.make(`${key}-item-${step}`),
              type: "turn-item.updated",
              threadId,
              runId: run.id,
              occurredAt: requestedAt,
              payload: {
                ...(work === "unread message"
                  ? {
                      type: "user_message" as const,
                      createdBy: "user" as const,
                      creationSource: "web" as const,
                      messageId: MessageId.make(`${key}-steer`),
                      inputIntent: "steer" as const,
                      text: "One more thing.",
                      attachments: [],
                      status: busy ? ("pending" as const) : ("completed" as const),
                    }
                  : {
                      type: "dynamic_tool" as const,
                      toolName: "Workflow",
                      input: {},
                      status:
                        busy && work === "background work"
                          ? ("running" as const)
                          : ("completed" as const),
                    }),
                id: TurnItemId.make(`${key}-item`),
                threadId,
                runId: run.id,
                nodeId: run.rootNodeId,
                providerThreadId: run.providerThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 2,
                title: null,
                startedAt: requestedAt,
                completedAt: null,
                updatedAt: requestedAt,
              },
            },
            {
              id: EventId.make(`${key}-run-${step}`),
              type: "run.updated",
              threadId,
              runId: run.id,
              occurredAt: requestedAt,
              payload: {
                ...run,
                status: busy && work === "queued follow-up" ? "queued" : "completed",
                ...(work === "undelivered subagent result"
                  ? {
                      delegatedCompletion: {
                        disposition: "open" as const,
                        nextGeneration: 2,
                        delivery: busy
                          ? {
                              generation: 1,
                              messageId: MessageId.make(`${key}-wake`),
                              taskIds: [NodeId.make(`${key}-task`)],
                            }
                          : null,
                      },
                    }
                  : {}),
                completedAt: requestedAt,
              },
            },
          ],
        });
      const archive = (step: string) =>
        orchestrator.closeThreadIfUnchanged({
          action: "archive",
          commandId: CommandId.make(`${key}-archive-${step}`),
          threadId,
          expectedLatestRunId: run.id,
          requestedAt,
          requestedSequence,
        });

      yield* writeState("busy", true);
      assert.instanceOf(
        yield* archive("busy").pipe(Effect.flip),
        Orchestrator.OrchestratorDispatchError,
      );
      yield* writeState("done", false);
      assert.equal(yield* archive("done"), "applied");
    }),
  );

  it.effect.each([
    { name: "blank", text: "blank", settled: false },
    { name: "chip", text: "chip", settled: false },
    { name: "settled", text: "blank", settled: true },
  ] as const)(
    "titles a voice-only thread again once its first turn completes ($name)",
    ({ name, text, settled }) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const effectOutbox = yield* EffectOutbox.EffectOutboxV2;
        const threadId = ThreadId.make(`runtime-layer-voice-title-${name}`);
        const recording = {
          type: "file" as const,
          id: createAttachmentId(threadId)!,
          name: "recording-1734300000000.wav",
          mimeType: "audio/wav",
          sizeBytes: 32_044,
        };
        const chip = {
          kind: "file" as const,
          contextId: ComposerContextId.make(`file_${recording.id}`),
          label: "Voice",
        };

        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`runtime-layer-voice-title-${name}-create`),
          threadId,
          projectId: ProjectId.make(`runtime-layer-voice-title-${name}-project`),
          title: "New thread",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: "/tmp/runtime-layer-voice-title",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`runtime-layer-voice-title-${name}-message`),
          threadId,
          messageId: MessageId.make(`runtime-layer-voice-title-${name}-message`),
          titleSeed: "Voice",
          ...(text === "blank"
            ? { text: "" }
            : {
                text: formatComposerContextReference(chip),
                context: {
                  version: 1,
                  records: [
                    {
                      ...chip,
                      version: 1,
                      attachmentId: recording.id,
                      name: recording.name,
                      mimeType: recording.mimeType,
                      sizeBytes: recording.sizeBytes,
                    },
                  ],
                },
              }),
          attachments: [recording],
          modelSelection,
          dispatchMode: { type: "start_immediately" },
        });
        const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0];
        if (run === undefined) return yield* Effect.die(new Error("Run missing."));
        const requestId = `command:voice-thread-title:${run.id}`;
        if (settled) {
          // The first try failed or kept the placeholder before the reply arrived.
          yield* orchestrator.dispatch({
            type: "thread.title.regeneration.complete",
            commandId: CommandId.make(`runtime-layer-voice-title-${name}-title-complete`),
            threadId,
            requestId: CommandId.make(`runtime-layer-voice-title-${name}-message`),
          });
          const projection = yield* orchestrator.getThreadProjection(threadId);
          assert.isNull(projection.thread.titleRegeneration);
        }

        const retitled = yield* orchestrator
          .streamStoredEventsFrom({
            threadId,
            afterSequence: 0,
            eventType: "thread.metadata-updated",
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "thread.metadata-updated" &&
                stored.event.payload.titleRegeneration?.requestId === requestId,
            ),
            Stream.runHead,
            Effect.forkChild,
          );
        const now = yield* DateTime.now;
        yield* eventSink.write({
          commandId: CommandId.make(`runtime-layer-voice-title-${name}-completed`),
          events: [
            {
              id: EventId.make(`runtime-layer-voice-title-${name}-completed`),
              type: "run.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "completed", startedAt: now, completedAt: now },
            },
          ],
        });
        yield* Fiber.join(retitled);

        const effect = yield* effectOutbox.get(`effect:${requestId}:thread-title.generate`);
        assert.deepEqual(Option.getOrUndefined(effect)?.request, {
          type: "thread-title.generate",
          kind: { type: "regenerate" },
        });
      }),
  );

  it.effect("retitles a thread again once later turns drift from its generated title", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const effectOutbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("runtime-layer-drift-title-thread");
      const completeLatestRun = Effect.gen(function* () {
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const run = projection.runs[projection.runs.length - 1];
        if (run === undefined) return yield* Effect.die(new Error("Run missing."));
        const now = yield* DateTime.now;
        yield* eventSink.write({
          commandId: CommandId.make(`runtime-layer-drift-title-complete:${run.id}`),
          events: [
            {
              id: EventId.make(`runtime-layer-drift-title-reply:${run.id}`),
              type: "message.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: {
                id: MessageId.make(`runtime-layer-drift-title-reply:${run.id}`),
                threadId,
                runId: run.id,
                nodeId: null,
                role: "assistant",
                text: "Done.",
                attachments: [],
                streaming: false,
                createdBy: "agent",
                creationSource: "provider",
                createdAt: now,
                updatedAt: now,
              },
            },
            {
              id: EventId.make(`runtime-layer-drift-title-complete:${run.id}`),
              type: "run.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "completed", startedAt: now, completedAt: now },
            },
          ],
        });
        yield* TestClock.adjust("1 second");
        return run;
      });
      const sendMessage = (key: string, text: string) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`runtime-layer-drift-title-${key}`),
          threadId,
          messageId: MessageId.make(`runtime-layer-drift-title-${key}`),
          text,
          attachments: [],
          modelSelection,
          dispatchMode: { type: "start_immediately" },
        });

      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-drift-title-create"),
        threadId,
        projectId: ProjectId.make("runtime-layer-drift-title-project"),
        title: "Session connectivity test",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: "/tmp/runtime-layer-drift-title",
      });
      yield* sendMessage("first", "ping the session endpoint");
      yield* completeLatestRun;

      // A completed generation settles the title and starts the drift baseline.
      const generationRequestId = CommandId.make("runtime-layer-drift-title-generate");
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: generationRequestId,
        threadId,
        regenerateTitle: true,
      });
      yield* orchestrator.dispatch({
        type: "thread.title.regeneration.complete",
        commandId: CommandId.make("runtime-layer-drift-title-generated"),
        threadId,
        requestId: generationRequestId,
        outcome: { status: "unchanged" },
      });
      yield* TestClock.adjust("1 second");

      const driftEffectFor = (runId: string) =>
        effectOutbox.get(`effect:command:drift-thread-title:${runId}:thread-title.generate`);

      yield* sendMessage("second", "now price a used bike pump");
      const secondRun = yield* completeLatestRun;
      assert.isTrue(Option.isNone(yield* driftEffectFor(secondRun.id)));

      yield* sendMessage("third", "compare two listings with shipping");
      const thirdRun = yield* completeLatestRun;
      assert.isTrue(Option.isNone(yield* driftEffectFor(thirdRun.id)));

      yield* sendMessage("fourth", "draft the seller message");
      const fourthRun = yield* completeLatestRun;

      const effect = yield* driftEffectFor(fourthRun.id);
      assert.deepEqual(Option.getOrUndefined(effect)?.request, {
        type: "thread-title.generate",
        kind: { type: "regenerate" },
      });
      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        projection.thread.titleRegeneration?.requestId,
        `command:drift-thread-title:${fourthRun.id}`,
      );
    }),
  );

  it.effect(
    "retitles an agent-launched thread when an agent-delivered scope change drifts it",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const effectOutbox = yield* EffectOutbox.EffectOutboxV2;
        const threadId = ThreadId.make("runtime-layer-drift-launch-thread");
        const senderThreadId = ThreadId.make("runtime-layer-drift-launch-sender");
        const completeLatestRun = Effect.gen(function* () {
          const projection = yield* orchestrator.getThreadProjection(threadId);
          const run = projection.runs[projection.runs.length - 1];
          if (run === undefined) return yield* Effect.die(new Error("Run missing."));
          const now = yield* DateTime.now;
          yield* eventSink.write({
            commandId: CommandId.make(`runtime-layer-drift-launch-complete:${run.id}`),
            events: [
              {
                id: EventId.make(`runtime-layer-drift-launch-reply:${run.id}`),
                type: "message.updated",
                threadId,
                runId: run.id,
                occurredAt: now,
                payload: {
                  id: MessageId.make(`runtime-layer-drift-launch-reply:${run.id}`),
                  threadId,
                  runId: run.id,
                  nodeId: null,
                  role: "assistant",
                  text: "Done.",
                  attachments: [],
                  streaming: false,
                  createdBy: "agent",
                  creationSource: "provider",
                  createdAt: now,
                  updatedAt: now,
                },
              },
              {
                id: EventId.make(`runtime-layer-drift-launch-complete:${run.id}`),
                type: "run.updated",
                threadId,
                runId: run.id,
                occurredAt: now,
                payload: { ...run, status: "completed", startedAt: now, completedAt: now },
              },
            ],
          });
          yield* TestClock.adjust("1 second");
          return run;
        });
        const sendMessage = (key: string, text: string, fromAgent: boolean) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`runtime-layer-drift-launch-${key}`),
            threadId,
            messageId: MessageId.make(`runtime-layer-drift-launch-${key}`),
            ...(fromAgent ? { senderThreadId } : {}),
            text,
            attachments: [],
            modelSelection,
            dispatchMode: { type: "start_immediately" },
          });

        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: CommandId.make("runtime-layer-drift-launch-create"),
          threadId,
          projectId: ProjectId.make("runtime-layer-drift-launch-project"),
          title: "Ultra-fast Android UI interaction",
          titleRenamed: true,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: "/tmp/runtime-layer-drift-launch",
        });
        yield* TestClock.adjust("1 second");

        yield* sendMessage("first", "Make Android UI interaction ultra fast", true);
        yield* completeLatestRun;

        yield* sendMessage(
          "scope",
          "Scope change: the same speed, all platforms, Android first",
          true,
        );
        const scopeRun = yield* completeLatestRun;
        assert.isTrue(
          Option.isNone(
            yield* effectOutbox.get(
              `effect:command:drift-thread-title:${scopeRun.id}:thread-title.generate`,
            ),
          ),
        );

        yield* sendMessage("third", "Keep going with the daemon protocol", false);
        const thirdRun = yield* completeLatestRun;

        const effect = yield* effectOutbox.get(
          `effect:command:drift-thread-title:${thirdRun.id}:thread-title.generate`,
        );
        assert.deepEqual(Option.getOrUndefined(effect)?.request, {
          type: "thread-title.generate",
          kind: { type: "regenerate" },
        });
      }),
  );

  // An unsettle on an already active thread keeps its unsettledAt, so only its event shows it.
  it.effect("archive keeps preparing and queued runs cancelled through disposal and replay", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const maintenance = yield* ProjectionReplay.ProjectionReplay;
      const threadId = ThreadId.make("runtime-layer-archive-preparing-thread");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("archive-preparing-create"),
        threadId,
        projectId: ProjectId.make("archive-preparing-project"),
        title: "Archive preparing work",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const prepare = {
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("archive-preparing-message"),
        threadId,
        messageId: MessageId.make("archive-preparing-message"),
        text: "Prepare my workspace.",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "defer_start" },
      } as const;
      yield* orchestrator.dispatch(prepare);
      yield* orchestrator.dispatch({
        ...prepare,
        commandId: CommandId.make("archive-queued-message"),
        messageId: MessageId.make("archive-queued-message"),
        dispatchMode: { type: "queue_after_active" },
      });
      const before = yield* orchestrator.getThreadProjection(threadId);
      assert.lengthOf(before.runs, 2);
      assert.isEmpty(before.subagents);
      const run = before.runs[0]!;
      assert.equal(run.status, "preparing");
      assert.equal(before.runs[1]?.status, "queued");
      const preparation = before.turnItems.find((item) => item.type === "command_execution")!;
      assert.equal(preparation.status, "running");
      assert.isEmpty((yield* orchestrator.getThreadShell(threadId))!.pendingBackgroundTasks);

      // Disposing a cohort writes its owner again after archive cancels it.
      const now = yield* DateTime.now;
      yield* (yield* EventSink.EventSinkV2).write({
        events: before.runs.map((owner) => ({
          id: EventId.make(`archive-cohort:${owner.id}`),
          type: "run.updated",
          threadId,
          runId: owner.id,
          occurredAt: now,
          payload: {
            ...owner,
            delegatedCompletion: { disposition: "open", nextGeneration: 1, delivery: null },
          },
        })),
      });
      const archive = {
        type: "thread.archive" as const,
        commandId: CommandId.make("archive-preparing-archive"),
        threadId,
      };
      const archivedResult = yield* orchestrator.dispatch(archive);
      assert.equal((yield* orchestrator.dispatch(archive)).sequence, archivedResult.sequence);

      const assertCancelled = Effect.gen(function* () {
        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(projection.runs, 2);
        for (const cancelled of projection.runs) {
          assert.equal(cancelled.status, "cancelled");
          assert.equal(cancelled.delegatedCompletion?.disposition, "disposed");
          assert.isNull(cancelled.queuePosition);
          assert.isNotNull(cancelled.completedAt);
          const attempt = projection.attempts.find((row) => row.id === cancelled.activeAttemptId);
          assert.equal(attempt?.status, "cancelled");
          assert.isNotNull(attempt?.completedAt);
          const node = projection.nodes.find((row) => row.id === cancelled.rootNodeId);
          assert.equal(node?.status, "cancelled");
          assert.isNotNull(node?.completedAt);
        }
        const item = projection.turnItems.find((candidate) => candidate.id === preparation.id)!;
        assert.equal(item.status, "cancelled");
        assert.equal(item.title, "Workspace preparation cancelled");
        assert.deepEqual(item.completedAt, projection.runs[0]!.completedAt);
        assert.deepEqual(item.updatedAt, projection.runs[0]!.completedAt);
        assert.isEmpty((yield* orchestrator.getThreadShell(threadId))!.pendingBackgroundTasks);
        assert.equal(yield* orchestrator.resumeQueuedRuns, 0);
      });
      assert.isNotNull((yield* orchestrator.getThreadProjection(threadId)).thread.archivedAt);
      yield* assertCancelled;
      assert.isTrue((yield* maintenance.rebuild).valid);
      yield* assertCancelled;

      // Late preparation callbacks must not revive archived runs, even after reopen.
      yield* orchestrator.dispatch({
        type: "thread.unarchive",
        commandId: CommandId.make("archive-preparing-unarchive"),
        threadId,
      });
      for (const callback of [
        { type: "prepared-run.progress", phase: "setup" },
        { type: "prepared-run.release" },
        {
          type: "prepared-run.fail",
          failure: {
            class: "validation_error",
            message: "Late preparation failure",
            code: null,
            retryable: false,
          },
        },
      ] as const) {
        const error = yield* orchestrator
          .dispatch({
            ...callback,
            commandId: CommandId.make(`archive-preparing-late:${callback.type}`),
            threadId,
            runId: run.id,
          })
          .pipe(Effect.flip);
        assert.equal(error._tag, "OrchestratorDispatchError");
      }
      yield* assertCancelled;
      assert.isTrue((yield* maintenance.rebuild).valid);
      yield* assertCancelled;
    }),
  );

  it.effect.each([false, true])(
    "promotes only one queued run after each terminal run (notification: %s)",
    (automatic) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make(`runtime-layer-serialized-queue-thread-${automatic}`);

        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`runtime-layer-serialized-queue-create-${automatic}`),
          threadId,
          projectId: ProjectId.make(`runtime-layer-serialized-queue-project-${automatic}`),
          title: "Serialized queue",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`runtime-layer-serialized-queue-active-${automatic}`),
          threadId,
          messageId: MessageId.make(`runtime-layer-serialized-queue-active-${automatic}`),
          text: "Active",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "start_immediately" },
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: automatic ? "agent" : "user",
          creationSource: automatic ? "provider" : "web",
          ...(automatic
            ? {
                notification: {
                  source: { kind: "monitor" as const },
                  outcome: "updated" as const,
                  summary: "Monitor updated",
                  detail: "Build is green",
                },
              }
            : {}),
          commandId: CommandId.make(`runtime-layer-serialized-queue-first-${automatic}`),
          threadId,
          messageId: MessageId.make(`runtime-layer-serialized-queue-first-${automatic}`),
          text: "First queued",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "queue_after_active" },
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`runtime-layer-serialized-queue-second-${automatic}`),
          threadId,
          messageId: MessageId.make(`runtime-layer-serialized-queue-second-${automatic}`),
          text: "Second queued",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "queue_after_active" },
        });

        const before = yield* orchestrator.getThreadProjection(threadId);
        const activeRun = before.runs.find((run) => run.status === "starting");
        const queuedRuns = before.runs
          .filter((run) => run.status === "queued")
          .toSorted((left, right) => left.ordinal - right.ordinal);
        const firstQueuedRun = queuedRuns[0];
        const secondQueuedRun = queuedRuns[1];
        assert.isDefined(activeRun);
        assert.isDefined(firstQueuedRun);
        assert.isDefined(secondQueuedRun);
        assert.isFalse(
          before.turnItems.some(
            (item) =>
              item.type === "user_message" &&
              (item.messageId === firstQueuedRun.userMessageId ||
                item.messageId === secondQueuedRun.userMessageId),
          ),
          "queued messages must not exist as turn items before dispatch",
        );

        const promotedRunIds = yield* Queue.unbounded<RunId>();
        const afterSequence = yield* orchestrator.getThreadEventSequence(threadId);
        yield* eventSink.stream({ threadId, afterSequence }).pipe(
          Stream.runForEach((stored) =>
            stored.event.type === "run.updated" && stored.event.payload.status === "starting"
              ? Queue.offer(promotedRunIds, stored.event.payload.id)
              : Effect.void,
          ),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;

        const activeCompletedAt = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`runtime-layer-serialized-queue-active-completed-${automatic}`),
              type: "run.updated",
              threadId,
              runId: activeRun.id,
              ...(activeRun.rootNodeId === null ? {} : { nodeId: activeRun.rootNodeId }),
              providerInstanceId: activeRun.providerInstanceId,
              occurredAt: activeCompletedAt,
              payload: {
                ...activeRun,
                status: "completed",
                completedAt: activeCompletedAt,
              },
            },
          ],
        });

        assert.equal(yield* Queue.take(promotedRunIds), firstQueuedRun.id);
        const afterFirstPromotion = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(
          afterFirstPromotion.runs.find((run) => run.id === firstQueuedRun.id)?.status,
          "starting",
        );
        assert.equal(
          afterFirstPromotion.runs.find((run) => run.id === secondQueuedRun.id)?.status,
          "queued",
        );
        const promotedMessageItem = afterFirstPromotion.turnItems.find(
          (item) =>
            item.runId === firstQueuedRun.id &&
            (item.type === "user_message" || item.type === "notification"),
        );
        assert.isDefined(promotedMessageItem);
        if (automatic) {
          assert.equal(promotedMessageItem.type, "notification");
          assert.equal(
            afterFirstPromotion.messages.find(
              (message) => message.id === firstQueuedRun.userMessageId,
            )?.text,
            "First queued",
          );
          assert.equal(
            afterFirstPromotion.messages.find(
              (message) => message.id === firstQueuedRun.userMessageId,
            )?.notification?.summary,
            "Monitor updated",
          );
          assert.isFalse(
            afterFirstPromotion.turnItems.some(
              (item) =>
                item.type === "user_message" && item.messageId === firstQueuedRun.userMessageId,
            ),
          );
        } else {
          assert.equal(promotedMessageItem.type, "user_message");
        }
        assert.isTrue(
          promotedMessageItem.startedAt !== null &&
            DateTime.toEpochMillis(promotedMessageItem.startedAt) >=
              DateTime.toEpochMillis(activeCompletedAt),
        );

        const promotedFirst = afterFirstPromotion.runs.find((run) => run.id === firstQueuedRun.id);
        assert.isDefined(promotedFirst);
        const firstCompletedAt = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`runtime-layer-serialized-queue-first-completed-${automatic}`),
              type: "run.updated",
              threadId,
              runId: promotedFirst.id,
              ...(promotedFirst.rootNodeId === null ? {} : { nodeId: promotedFirst.rootNodeId }),
              providerInstanceId: promotedFirst.providerInstanceId,
              occurredAt: firstCompletedAt,
              payload: {
                ...promotedFirst,
                status: "completed",
                completedAt: firstCompletedAt,
              },
            },
          ],
        });

        assert.equal(yield* Queue.take(promotedRunIds), secondQueuedRun.id);
        const afterSecondPromotion = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(
          afterSecondPromotion.runs.find((run) => run.id === firstQueuedRun.id)?.status,
          "completed",
        );
        assert.equal(
          afterSecondPromotion.runs.find((run) => run.id === secondQueuedRun.id)?.status,
          "starting",
        );
      }),
  );

  it.effect.each(["usage_limit", "provider_error"] as const)(
    "handles a queued message after a %s failure",
    (failureClass) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make(`runtime-layer-failed-queue-${failureClass}`);

        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${threadId}:create`),
          threadId,
          projectId: ProjectId.make(`${threadId}:project`),
          title: "Failed queue",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
        });
        for (const index of [0, 1]) {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`${threadId}:message:${index}`),
            threadId,
            messageId: MessageId.make(`${threadId}:message:${index}`),
            text: index === 0 ? "Active" : "Queued",
            attachments: [],
            modelSelection,
            dispatchMode: { type: index === 0 ? "start_immediately" : "queue_after_active" },
          });
        }

        const before = yield* orchestrator.getThreadProjection(threadId);
        const activeRun = before.runs.find((run) => run.status === "starting");
        const queuedRun = before.runs.find((run) => run.status === "queued");
        assert.isDefined(activeRun);
        assert.isDefined(queuedRun);
        assert.isNotNull(activeRun.rootNodeId);

        const promotedRunIds = yield* Queue.unbounded<RunId>();
        const heldRunIds = yield* Queue.unbounded<RunId>();
        const afterSequence = yield* orchestrator.getThreadEventSequence(threadId);
        yield* eventSink.stream({ threadId, afterSequence }).pipe(
          Stream.runForEach((stored) =>
            stored.event.type !== "run.updated"
              ? Effect.void
              : stored.event.payload.status === "starting"
                ? Queue.offer(promotedRunIds, stored.event.payload.id)
                : stored.event.payload.queueHeld === true
                  ? Queue.offer(heldRunIds, stored.event.payload.id)
                  : Effect.void,
          ),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;

        const now = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`${threadId}:error`),
              type: "turn-item.updated",
              threadId,
              runId: activeRun.id,
              nodeId: activeRun.rootNodeId,
              providerInstanceId: activeRun.providerInstanceId,
              occurredAt: now,
              payload: {
                id: TurnItemId.make(`${threadId}:error`),
                type: "error",
                threadId,
                runId: activeRun.id,
                nodeId: activeRun.rootNodeId,
                providerThreadId: activeRun.providerThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 2,
                status: "failed",
                title: "Provider failure",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                failure: {
                  class: failureClass,
                  message: "Provider failed.",
                  code: "provider_failed",
                  retryable: null,
                  ...(failureClass === "usage_limit"
                    ? { resetAt: DateTime.formatIso(DateTime.add(now, { hours: 1 })) }
                    : {}),
                },
              },
            },
            {
              id: EventId.make(`${threadId}:failed`),
              type: "run.updated",
              threadId,
              runId: activeRun.id,
              nodeId: activeRun.rootNodeId,
              providerInstanceId: activeRun.providerInstanceId,
              occurredAt: now,
              payload: { ...activeRun, status: "failed", completedAt: now },
            },
          ],
        });

        if (failureClass === "provider_error") {
          assert.equal(yield* Queue.take(heldRunIds), queuedRun.id);
          const held = yield* orchestrator.getThreadProjection(threadId);
          const heldRun = held.runs.find((run) => run.id === queuedRun.id);
          assert.equal(heldRun?.status, "queued");
          assert.equal(heldRun?.queueHoldReason, "failure");
          assert.isDefined(heldRun?.queueHeldAt);
          yield* orchestrator.dispatch({
            type: "queue.resume",
            commandId: CommandId.make(`${threadId}:resume`),
            threadId,
          });
          assert.equal(yield* Queue.take(promotedRunIds), queuedRun.id);
          const resumed = yield* orchestrator.getThreadProjection(threadId);
          const resumedRun = resumed.runs.find((run) => run.id === queuedRun.id);
          assert.isUndefined(resumedRun?.queueHoldReason);
          assert.isUndefined(resumedRun?.queueHeldAt);
          return;
        }
        yield* orchestrator.resumeQueuedRuns;
        const after = yield* orchestrator.getThreadProjection(threadId);
        const limitedHeldRun = after.runs.find((run) => run.id === queuedRun.id);
        assert.equal(limitedHeldRun?.status, "queued");
        assert.equal(limitedHeldRun?.queueHoldReason, "usageLimit");
        assert.isDefined(limitedHeldRun?.queueHeldAt);
        assert.isFalse(after.turnItems.some((item) => item.runId === queuedRun.id));
        const shell = (yield* orchestrator.getShellSnapshot()).threads.find(
          (thread) => thread.id === threadId,
        );
        assert.equal(shell?.latestRunId, activeRun.id);
        assert.equal(shell?.status, "failed");
        assert.equal(shell?.lastErrorClass, "usage_limit");
      }),
  );

  // state:agent.session=running,queued
  it.effect.each([
    "no",
    "Stop",
    "Stop retrying",
    "restart continuation",
    "oversized queued",
    "oversized later",
    "safety refusal",
  ] as const)(
    "retries a queue a provider failure held after 1, 5 and 15 minutes (ended by: %s)",
    (endedBy) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        // What the worker runs for the scheduled effect once it is due.
        const runRetry = (effect: Option.Option<EffectOutbox.OrchestrationEffectV2>) => {
          const request = Option.getOrThrow(effect).request;
          assert.equal(request.type, "queue.failure-retry");
          return request.type === "queue.failure-retry"
            ? orchestrator.retryFailureHold(threadId, request.failedRunId)
            : Effect.void;
        };
        const threadId = ThreadId.make(`runtime-layer-failure-retry-${endedBy.replace(" ", "-")}`);
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${threadId}:create`),
          threadId,
          projectId: ProjectId.make(`${threadId}:project`),
          title: "Failure retry",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
        });
        const oversized = endedBy === "oversized queued" || endedBy === "oversized later";
        const safety = endedBy === "safety refusal";
        const initialMessages = endedBy === "oversized later" ? [0] : [0, 1, 2, 3, 4];
        for (const index of initialMessages) {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`${threadId}:message:${index}`),
            threadId,
            messageId: MessageId.make(`${threadId}:message:${index}`),
            text: `Message ${index}`,
            attachments: [],
            modelSelection,
            dispatchMode: { type: index === 0 ? "start_immediately" : "queue_after_active" },
          });
        }
        const noticedRunIds = yield* Queue.unbounded<RunId | null>();
        const startedRunIds = yield* Queue.unbounded<RunId>();
        const heldRuns = yield* Queue.unbounded<RunId>();
        const afterSequence = yield* orchestrator.getThreadEventSequence(threadId);
        yield* eventSink.stream({ threadId, afterSequence }).pipe(
          Stream.runForEach((stored) =>
            stored.event.type === "run.updated" && stored.event.payload.status === "starting"
              ? Queue.offer(startedRunIds, stored.event.payload.id)
              : stored.event.type === "turn-item.updated" &&
                  stored.event.payload.type === "system_notice"
                ? Queue.offer(noticedRunIds, stored.event.runId ?? null)
                : oversized &&
                    stored.event.type === "run.updated" &&
                    stored.event.payload.status === "queued" &&
                    stored.event.payload.queueHeld === true
                  ? Queue.offer(heldRuns, stored.event.payload.id)
                  : Effect.void,
          ),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;
        // The provider fails the turn; every waiting message is held behind it.
        const failAtProvider = Effect.fn("failAtProvider")(function* (
          runId: RunId,
          oversizedFailure = oversized,
          safetyFailure = safety,
        ) {
          const run = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
            (candidate) => candidate.id === runId,
          )!;
          const now = yield* DateTime.now;
          yield* eventSink.write({
            events: [
              {
                id: EventId.make(`${runId}:error`),
                type: "turn-item.updated",
                threadId,
                runId,
                nodeId: run.rootNodeId!,
                providerInstanceId: run.providerInstanceId,
                occurredAt: now,
                payload: {
                  id: TurnItemId.make(`${runId}:error`),
                  type: "error",
                  threadId,
                  runId,
                  nodeId: run.rootNodeId,
                  providerThreadId: run.providerThreadId,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: run.ordinal * 100 + 50,
                  status: "failed",
                  title: "Provider failure",
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                  failure: {
                    class: "provider_error",
                    message: safetyFailure
                      ? "This request was blocked by our safety systems. Reason: Potentially unintended activity."
                      : oversizedFailure
                        ? "Claude stopped: an image in the conversation could not be processed."
                        : "Provider failed.",
                    code: safetyFailure
                      ? "misalignmentPolicyViolation"
                      : oversizedFailure
                        ? "api_error_413"
                        : "provider_failed",
                    retryable: null,
                  },
                },
              },
              {
                id: EventId.make(`${runId}:failed`),
                type: "run.updated",
                threadId,
                runId,
                nodeId: run.rootNodeId!,
                providerInstanceId: run.providerInstanceId,
                occurredAt: now,
                payload: { ...run, status: "failed", completedAt: now },
              },
            ],
          });
          // The hold and its retry notice land in one write.
          if (endedBy === "oversized queued") {
            yield* Queue.take(heldRuns);
          } else if (!oversizedFailure && !safetyFailure) {
            while ((yield* Queue.take(noticedRunIds)) !== runId) {}
          }
          return { now, projection: yield* orchestrator.getThreadProjection(threadId) };
        });
        const noticeTitles = (
          projection: OrchestrationV2ThreadProjection,
          runId: RunId,
        ): ReadonlyArray<string | null> =>
          projection.turnItems.flatMap((item) =>
            item.type === "system_notice" && item.runId === runId ? [item.title] : [],
          );

        let failedRunId = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.status === "starting",
        )!.id;
        if (endedBy === "restart continuation") {
          // A restart held the queue behind the turn it continues; that turn now fails.
          const { runs } = yield* orchestrator.getThreadProjection(threadId);
          const now = yield* DateTime.now;
          yield* eventSink.write({
            events: runs
              .filter((run) => run.status === "queued")
              .map((run) => ({
                id: EventId.make(`${run.id}:restart-hold`),
                type: "run.updated" as const,
                threadId,
                runId: run.id,
                providerInstanceId: run.providerInstanceId,
                occurredAt: now,
                payload: {
                  ...run,
                  queueHeld: true,
                  queueHoldReason: "restart" as const,
                  queueHeldAt: now,
                },
              })),
          });
        }
        if (oversized || safety) {
          yield* failAtProvider(failedRunId);
          if (safety) {
            // The refusal stands as the failed run's one answer.
            const afterSafety = yield* orchestrator.getThreadProjection(threadId);
            const refusals = afterSafety.turnItems.filter(
              (item) =>
                item.type === "error" &&
                item.runId === failedRunId &&
                item.failure.code === "misalignmentPolicyViolation",
            );
            assert.lengthOf(refusals, 1);
          }
          assert.isTrue(
            Option.isNone(yield* outbox.get(`effect:queue.failure-retry:${failedRunId}`)),
          );
          for (const source of ["server", "mcp"] as const) {
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`${threadId}:incoming:${source}`),
              threadId,
              messageId: MessageId.make(`${threadId}:incoming:${source}`),
              text: "Automatic follow-up",
              attachments: [],
              createdBy: "agent",
              creationSource: source,
              dispatchMode: { type: "start_immediately" },
            });
          }
          const beforeRetry = yield* orchestrator.getThreadProjection(threadId);
          assert.lengthOf(beforeRetry.runs, initialMessages.length + 2);
          const now = yield* DateTime.now;
          yield* eventSink.write({
            events: beforeRetry.runs.slice(1).map((run) => ({
              id: EventId.make(`${run.id}:old-failure-retry`),
              type: "run.updated" as const,
              threadId,
              runId: run.id,
              providerInstanceId: run.providerInstanceId,
              occurredAt: now,
              payload: { ...run, queueRetryAt: now },
            })),
          });
          yield* orchestrator.retryFailureHold(threadId, failedRunId);
          const projection = yield* orchestrator.getThreadProjection(threadId);
          assert.lengthOf(projection.runs, initialMessages.length + 2);
          for (const run of projection.runs.slice(1)) {
            assert.include(run, { status: "queued", queueHeld: true, queueHoldReason: "failure" });
            assert.isUndefined(run.queueRetryAt);
          }
          if (endedBy === "oversized later") {
            const freshMessageId = MessageId.make(`${threadId}:fresh`);
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`${threadId}:fresh`),
              threadId,
              messageId: freshMessageId,
              text: "Start a fresh session",
              attachments: [],
              createdBy: "agent",
              creationSource: "mcp",
              dispatchMode: { type: "start_immediately" },
              freshContext: true,
            });
            const fresh = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
              (run) => run.userMessageId === freshMessageId,
            )!;
            assert.include(fresh, { status: "starting", freshContext: true });
            yield* orchestrator.dispatch({
              type: "queue.resume",
              commandId: CommandId.make(`${threadId}:resume-fresh-queue`),
              threadId,
            });
            const { now } = yield* failAtProvider(fresh.id, false);
            const retry = Option.getOrThrow(
              yield* outbox.get(`effect:queue.failure-retry:${fresh.id}`),
            );
            assert.equal(
              DateTime.toEpochMillis(DateTime.makeUnsafe(retry.availableAt)) -
                DateTime.toEpochMillis(now),
              60_000,
            );
          }
          return;
        }
        for (const [index, minutes] of [1, 5, 15].entries()) {
          const { now, projection } = yield* failAtProvider(failedRunId);
          const retry = yield* outbox.get(`effect:queue.failure-retry:${failedRunId}`);
          assert.isTrue(Option.isSome(retry), `retry ${index + 1} is scheduled`);
          assert.equal(
            DateTime.toEpochMillis(DateTime.makeUnsafe(Option.getOrThrow(retry).availableAt)) -
              DateTime.toEpochMillis(now),
            minutes * 60_000,
          );
          assert.deepEqual(noticeTitles(projection, failedRunId), ["Retrying automatically"]);
          assert.isTrue(
            projection.runs.every(
              (run) =>
                run.status !== "queued" ||
                (run.queueHoldReason === "failure" &&
                  run.queueRetryAt !== undefined &&
                  DateTime.toEpochMillis(run.queueRetryAt) ===
                    DateTime.toEpochMillis(now) + minutes * 60_000),
            ),
          );
          if (endedBy === "Stop" || endedBy === "Stop retrying") {
            // Either way out keeps the queue held for the user; the scheduled retry sends nothing.
            yield* orchestrator.dispatch(
              endedBy === "Stop"
                ? { type: "thread.stop", commandId: CommandId.make(`${threadId}:stop`), threadId }
                : {
                    type: "queue.retry.cancel",
                    commandId: CommandId.make(`${threadId}:stop-retrying`),
                    threadId,
                  },
            );
            yield* runRetry(retry);
            const after = yield* orchestrator.getThreadProjection(threadId);
            assert.isTrue(
              after.runs.every(
                (run) =>
                  run.status !== "queued" ||
                  (run.queueHeld === true &&
                    run.queueRetryAt === undefined &&
                    run.queueHoldReason === (endedBy === "Stop" ? "stop" : "failure")),
              ),
            );
            assert.lengthOf(
              after.runs.filter((run) => run.status === "starting"),
              0,
            );
            return;
          }
          yield* runRetry(retry);
          failedRunId = yield* Queue.take(startedRunIds);
        }
        // The third retry failed too: no more retries, and the queue waits for the user.
        const { projection } = yield* failAtProvider(failedRunId);
        assert.isTrue(
          Option.isNone(yield* outbox.get(`effect:queue.failure-retry:${failedRunId}`)),
        );
        assert.deepEqual(noticeTitles(projection, failedRunId), ["Automatic retries stopped"]);
        assert.deepEqual(
          projection.runs
            .filter((run) => run.status === "queued")
            .map((run) => [run.queueHeld, run.queueHoldReason]),
          [[true, "failure"]],
        );
      }),
  );

  it.effect("continues a failed run on its own when nothing is queued behind it", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("runtime-layer-failure-continue");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${threadId}:create`),
        threadId,
        projectId: ProjectId.make(`${threadId}:project`),
        title: "Failure continue",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${threadId}:message:0`),
        threadId,
        messageId: MessageId.make(`${threadId}:message:0`),
        text: "Do the work",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });
      const noticedRunIds = yield* Queue.unbounded<RunId | null>();
      const startedRunIds = yield* Queue.unbounded<RunId>();
      const afterSequence = yield* orchestrator.getThreadEventSequence(threadId);
      yield* eventSink.stream({ threadId, afterSequence }).pipe(
        Stream.runForEach((stored) =>
          (stored.event.type === "run.updated" || stored.event.type === "run.created") &&
          stored.event.payload.status === "starting"
            ? Queue.offer(startedRunIds, stored.event.payload.id)
            : stored.event.type === "turn-item.updated" &&
                stored.event.payload.type === "system_notice"
              ? Queue.offer(noticedRunIds, stored.event.runId ?? null)
              : Effect.void,
        ),
        Effect.forkScoped,
      );
      yield* Effect.yieldNow;
      const failAtProvider = Effect.fn("failAtProvider")(function* (runId: RunId) {
        const run = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (candidate) => candidate.id === runId,
        )!;
        const now = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`${runId}:error`),
              type: "turn-item.updated",
              threadId,
              runId,
              nodeId: run.rootNodeId!,
              providerInstanceId: run.providerInstanceId,
              occurredAt: now,
              payload: {
                id: TurnItemId.make(`${runId}:error`),
                type: "error",
                threadId,
                runId,
                nodeId: run.rootNodeId,
                providerThreadId: run.providerThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: run.ordinal * 100 + 50,
                status: "failed",
                title: "Provider failure",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                failure: {
                  class: "provider_error",
                  message: "Provider failed.",
                  code: "provider_failed",
                  retryable: null,
                },
              },
            },
            {
              id: EventId.make(`${runId}:failed`),
              type: "run.updated",
              threadId,
              runId,
              nodeId: run.rootNodeId!,
              providerInstanceId: run.providerInstanceId,
              occurredAt: now,
              payload: { ...run, status: "failed", completedAt: now },
            },
          ],
        });
        // The continuation notice lands in one write.
        while ((yield* Queue.take(noticedRunIds)) !== runId) {}
        return { now, projection: yield* orchestrator.getThreadProjection(threadId) };
      });
      const noticeTitles = (
        projection: OrchestrationV2ThreadProjection,
        runId: RunId,
      ): ReadonlyArray<string | null> =>
        projection.turnItems.flatMap((item) =>
          item.type === "system_notice" && item.runId === runId ? [item.title] : [],
        );

      let failedRunId = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.status === "starting",
      )!.id;
      for (const [index, minutes] of [1, 5, 15].entries()) {
        const sourceRunId = failedRunId;
        const { now, projection } = yield* failAtProvider(failedRunId);
        const effect = yield* outbox.get(`effect:queue.failure-continue:${failedRunId}`);
        assert.isTrue(Option.isSome(effect), `retry ${index + 1} is scheduled`);
        assert.equal(
          DateTime.toEpochMillis(DateTime.makeUnsafe(Option.getOrThrow(effect).availableAt)) -
            DateTime.toEpochMillis(now),
          minutes * 60_000,
        );
        assert.deepEqual(noticeTitles(projection, failedRunId), ["Retrying automatically"]);
        // What the worker runs for the scheduled effect once it is due.
        yield* orchestrator.retryFailureContinue(threadId, failedRunId);
        failedRunId = yield* Queue.take(startedRunIds);
        const continued = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.id === failedRunId,
        )!;
        assert.equal(continued.manualContinuationOfRunId, sourceRunId);
      }
      // The third retry failed too: no more continuations, and the thread waits for the user.
      const { projection } = yield* failAtProvider(failedRunId);
      assert.isTrue(
        Option.isNone(yield* outbox.get(`effect:queue.failure-continue:${failedRunId}`)),
      );
      assert.deepEqual(noticeTitles(projection, failedRunId), ["Automatic retries stopped"]);
    }),
  );

  // A thread fed by agent messages, with helpers to end its runs as a provider would.
  const queueTestThread = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${threadId}:create`),
        threadId,
        projectId: ProjectId.make(`${threadId}:project`),
        title: "Dispatcher",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
      });
      const send = (
        key: string,
        createdBy: "user" | "agent",
        start: boolean,
        bufferedWake = false,
      ) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          createdBy,
          creationSource: bufferedWake ? "provider" : createdBy === "user" ? "web" : "server",
          commandId: CommandId.make(`${threadId}:message:${key}`),
          threadId,
          messageId: MessageId.make(`${threadId}:message:${key}`),
          text: key,
          attachments: [],
          modelSelection,
          ...(bufferedWake
            ? {
                notification: {
                  source: { kind: "background_task" },
                  outcome: "updated",
                  summary: "Background activity updated",
                } as const,
              }
            : {}),
          dispatchMode: { type: start ? "start_immediately" : "queue_after_active" },
        });
      const runFor = (key: string) =>
        Effect.map(orchestrator.getThreadProjection(threadId), ({ runs }) => {
          const run = runs.find(
            (candidate) => candidate.userMessageId === MessageId.make(`${threadId}:message:${key}`),
          );
          assert.isDefined(run);
          return run;
        });
      const startedRunIds = yield* Queue.unbounded<RunId>();
      // Run updates in commit order; the run-update listener handles them in this order too.
      const runUpdates: Array<OrchestrationV2Run> = [];
      yield* eventSink
        .stream({ threadId, afterSequence: yield* orchestrator.getThreadEventSequence(threadId) })
        .pipe(
          Stream.runForEach((stored) => {
            if (stored.event.type !== "run.updated") return Effect.void;
            runUpdates.push(stored.event.payload);
            return stored.event.payload.status === "starting"
              ? Queue.offer(startedRunIds, stored.event.payload.id)
              : Effect.void;
          }),
          Effect.forkScoped,
        );
      yield* Effect.yieldNow;
      const releasedAfter = (key: string, completedKey: string) =>
        Effect.gen(function* () {
          const [run, completed] = [yield* runFor(key), yield* runFor(completedKey)];
          const released = runUpdates.findIndex(
            (update) => update.id === run.id && update.queueHeld === false,
          );
          const completion = runUpdates.findIndex(
            (update) => update.id === completed.id && update.status === "completed",
          );
          assert.isAbove(released, completion, `${key} was released before ${completedKey} ended`);
        });
      const end = (
        key: string,
        status: "completed" | "failed",
        revision = "",
        patch: Partial<OrchestrationV2Run> = {},
        failureCode = "provider_failed",
      ) =>
        Effect.gen(function* () {
          const run = yield* runFor(key);
          assert.isNotNull(run.rootNodeId);
          const now = yield* DateTime.now;
          yield* eventSink.write({
            events: [
              ...(status === "failed"
                ? [
                    {
                      id: EventId.make(`${threadId}:${key}:error`),
                      type: "turn-item.updated" as const,
                      threadId,
                      runId: run.id,
                      nodeId: run.rootNodeId,
                      providerInstanceId: run.providerInstanceId,
                      occurredAt: now,
                      payload: {
                        id: TurnItemId.make(`${threadId}:${key}:error`),
                        type: "error" as const,
                        threadId,
                        runId: run.id,
                        nodeId: run.rootNodeId,
                        providerThreadId: run.providerThreadId,
                        providerTurnId: null,
                        nativeItemRef: null,
                        parentItemId: null,
                        ordinal: 2,
                        status: "failed" as const,
                        title: "Provider failure",
                        startedAt: now,
                        completedAt: now,
                        updatedAt: now,
                        failure: {
                          class: "provider_error" as const,
                          message: "Provider failed.",
                          code: failureCode,
                          retryable: null,
                        },
                      },
                    },
                  ]
                : []),
              {
                id: EventId.make(`${threadId}:${key}:${status}${revision}`),
                type: "run.updated",
                threadId,
                runId: run.id,
                nodeId: run.rootNodeId,
                providerInstanceId: run.providerInstanceId,
                occurredAt: now,
                payload: { ...run, status, startedAt: now, completedAt: now, ...patch },
              },
            ],
          });
        });

      // The run-update listener places failure holds after the terminal event commits.
      const awaitHeld = (key: string) =>
        Effect.gen(function* () {
          const run = yield* runFor(key);
          yield* eventSink.stream({ threadId, afterSequence: 0, eventType: "run.updated" }).pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "run.updated" &&
                stored.event.payload.id === run.id &&
                stored.event.payload.queueHeld === true,
            ),
            Stream.runHead,
          );
        });
      return { send, runFor, end, startedRunIds, releasedAfter, awaitHeld };
    });

  it.effect.each(["before", "during"] as const)(
    "keeps oversized requests queued %s a buffered provider wake held after it completes",
    (queuedWhen) =>
      Effect.gen(function* () {
        const dispatcher = yield* queueTestThread(
          ThreadId.make(`runtime-layer-oversized-wake-${queuedWhen}`),
        );
        const witness = yield* queueTestThread(
          ThreadId.make(`runtime-layer-oversized-wake-witness-${queuedWhen}`),
        );
        yield* dispatcher.send("active", "agent", true);
        if (queuedWhen === "before") yield* dispatcher.send("queued", "agent", false);
        yield* dispatcher.end("active", "failed", "", {}, "api_error_413");
        if (queuedWhen === "before") yield* dispatcher.awaitHeld("queued");
        yield* dispatcher.send("wake", "agent", false, true);
        assert.equal((yield* dispatcher.runFor("wake")).status, "starting");
        if (queuedWhen === "during") yield* dispatcher.send("queued", "agent", false);
        yield* witness.send("active", "agent", true);
        yield* witness.send("queued", "agent", false);
        yield* dispatcher.end("wake", "completed");
        yield* witness.end("active", "completed");
        assert.equal(
          yield* Queue.take(witness.startedRunIds),
          (yield* witness.runFor("queued")).id,
        );
        assert.include(yield* dispatcher.runFor("queued"), { status: "queued", queueHeld: true });
        yield* dispatcher.send("later", "agent", true);
        assert.include(yield* dispatcher.runFor("later"), { status: "queued", queueHeld: true });
      }),
  );

  it.effect.each(["unresolved", "completion", "resume"] as const)(
    "keeps a worktree queue hold only while setup is unresolved: %s",
    (release) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make(`runtime-layer-held-queue-worktree-${release}`);
        yield* seedProject({
          projectId: ProjectId.make(`${threadId}:project`),
          title: "Queue recovery",
          workspaceRoot: process.cwd(),
          defaultModelSelection: modelSelection,
          createdAt: DateTime.formatIso(yield* DateTime.now),
        });
        const dispatcher = yield* queueTestThread(threadId);
        yield* dispatcher.send("setup", "agent", true);
        yield* dispatcher.send("held", release === "completion" ? "agent" : "user", false);
        yield* dispatcher.end("setup", "failed", "", {
          workspacePreparation: { type: "worktree", baseRef: "main" },
          startedAt: null,
        });
        yield* dispatcher.awaitHeld("held");
        if (release !== "unresolved") yield* dispatcher.send("later", "agent", true);
        // The failed setup never produced the thread's worktree.
        const { thread } = yield* orchestrator.getThreadProjection(threadId);
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`${threadId}:worktree-missing`),
              type: "thread.metadata-updated",
              threadId,
              occurredAt: yield* DateTime.now,
              payload: { ...thread, worktreePath: null },
            },
          ],
        });
        const held = yield* dispatcher.runFor("held");
        const resume = orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make(`${threadId}:resume`),
          threadId,
        });
        if (release === "unresolved") {
          const sendNow = orchestrator.dispatch({
            type: "queued-message.promote-to-steer",
            commandId: CommandId.make(`${threadId}:send-now`),
            threadId,
            queuedRunId: held.id,
            targetRunId: (yield* dispatcher.runFor("setup")).id,
          });
          assert.include(String((yield* Effect.flip(resume)).cause), "Retry worktree setup");
          assert.include(String((yield* Effect.flip(sendNow)).cause), "Retry worktree setup");
          assert.isTrue((yield* dispatcher.runFor("held")).queueHeld);
          return;
        }
        yield* dispatcher.end("later", "completed");
        if (release === "resume") yield* resume;
        assert.equal(yield* Queue.take(dispatcher.startedRunIds), held.id);
        assert.isFalse((yield* dispatcher.runFor("held")).queueHeld);
      }),
  );

  it.effect("a restart during worktree setup holds the next scheduled message until Retry", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const threadId = ThreadId.make("restart-worktree");
      const scheduledTaskId = ScheduledTaskId.make("recurring");
      const projectId = ProjectId.make("restart-worktree-project");
      yield* seedProject({
        projectId,
        title: "Task project",
        workspaceRoot: process.cwd(),
        defaultModelSelection: modelSelection,
        createdAt: DateTime.formatIso(yield* DateTime.now),
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("first-slot"),
        threadId,
        projectId,
        title: "Scheduled work",
        createdBy: "user",
        creationSource: "web",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        initialMessage: {
          messageId: MessageId.make("first-slot"),
          scheduledTaskId,
          text: "Run the checks",
          attachments: [],
          workspaceStrategy: { type: "worktree", baseRef: "main" },
        },
      });
      yield* recovery.recover;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("next-slot"),
        threadId,
        messageId: MessageId.make("next-slot"),
        scheduledTaskId,
        text: "Run the checks",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        dispatchMode: { type: "start_immediately" },
        deliveryIntent: "auto",
      });
      const { thread, runs, visibleTurnItems } = yield* orchestrator.getThreadProjection(threadId);
      assert.isNull(thread.worktreePath);
      assert.isTrue(
        visibleTurnItems.some(
          ({ item }) => item.type === "run_interrupt_result" && item.runId === runs[0]?.id,
        ),
        "clients show Retry on this row",
      );
      assert.equal(runs[1]?.status, "queued");
      assert.isTrue(runs[1]?.queueHeld);
      yield* orchestrator.dispatch({
        type: "prepared-run.retry",
        commandId: CommandId.make("retry-setup"),
        threadId,
        runId: runs[0]!.id,
      });
      const retried = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(retried.runs[0]?.status, "preparing");
      assert.include(retried.runs[1], { status: "queued", queueHeld: false });
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect.each([
    { workspace: "root", trigger: "startup", createdBy: "user" },
    { workspace: "root", trigger: "shutdown", createdBy: "user" },
    { workspace: "existing_worktree", trigger: "startup", createdBy: "user" },
    { workspace: "existing_worktree", trigger: "shutdown", createdBy: "user" },
    { workspace: "unbound_worktree", trigger: "startup", createdBy: "user" },
    { workspace: "root", trigger: "startup", createdBy: "agent" },
  ] as const)(
    "[#65347] a $trigger during $workspace preparation keeps the first $createdBy message sendable",
    ({ workspace, trigger, createdBy }) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        const threadId = ThreadId.make(`restart-preparing-${workspace}-${trigger}`);
        const projectId = ProjectId.make(`${threadId}:project`);
        yield* seedProject({
          projectId,
          title: "Project",
          workspaceRoot: process.cwd(),
          defaultModelSelection: modelSelection,
          createdAt: DateTime.formatIso(yield* DateTime.now),
        });
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`${threadId}:create`),
          threadId,
          projectId,
          title: "First message",
          createdBy,
          creationSource: createdBy === "agent" ? "mcp" : "web",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: workspace === "existing_worktree" ? process.cwd() : null,
          initialMessage: {
            messageId: MessageId.make(`${threadId}:first`),
            text: "Reply with ONE",
            attachments: [],
            workspaceStrategy:
              workspace === "root"
                ? { type: "root" }
                : { type: "existing_worktree", worktreePath: process.cwd() },
          },
        });
        const before = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(before.runs[0]?.status, "preparing");
        yield* recovery.reconcile(trigger);
        const after = yield* orchestrator.getThreadProjection(threadId);
        const run = after.runs[0]!;
        assert.include(run, { status: "queued", queueHeld: true });
        assert.equal(after.thread.worktreePath, workspace === "root" ? null : process.cwd());
        assert.equal(after.nodes.find((node) => node.id === run.rootNodeId)?.status, "pending");
        assert.isFalse(
          after.turnItems.some(
            (item) => item.type === "command_execution" && item.status === "running",
          ),
        );
        yield* orchestrator.dispatch({
          type: "queued-run.start",
          commandId: CommandId.make(`${threadId}:send-now`),
          threadId,
          runId: run.id,
        });
        const sent = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(sent.runs.length, 1);
        assert.include(sent.runs[0], { id: run.id, status: "starting" });
        assert.equal(sent.checkpointScopes[0]?.cwd, process.cwd());
      }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect.each(["workflow", "delegated", "scheduled"] as const)(
    "a restart during preparation still ends the first message of a %s thread",
    (kind) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        const threadId = ThreadId.make(`restart-preparing-${kind}`);
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`${threadId}:create`),
          threadId,
          projectId: ProjectId.make(`${threadId}:project`),
          title: "First message",
          createdBy: "agent",
          creationSource: "mcp",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          ...(kind === "workflow"
            ? {
                workflowRun: {
                  environmentId: EnvironmentId.make("env"),
                  runId: "run",
                  workflow: "review",
                  step: "triage",
                },
              }
            : {}),
          ...(kind === "delegated"
            ? {
                linkOrigin: { sessionId: "link", label: "Laptop" },
                delegatedFrom: {
                  environmentId: EnvironmentId.make("env"),
                  threadId: ThreadId.make("parent"),
                  title: "Parent",
                },
              }
            : {}),
          initialMessage: {
            messageId: MessageId.make(`${threadId}:first`),
            ...(kind === "scheduled" ? { scheduledTaskId: ScheduledTaskId.make("nightly") } : {}),
            text: "Reply with ONE",
            attachments: [],
            workspaceStrategy: { type: "root" },
          },
        });
        yield* recovery.recover;
        const { runs } = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(runs[0]?.status, "cancelled");
      }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect.each(["completed", "failed"] as const)(
    "keeps one unstarted %s job notification through shutdown and startup",
    (outcome) =>
      Effect.gen(function* () {
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const threadId = ThreadId.make(`restart-job-${outcome}`);
        yield* queueTestThread(threadId);
        const messageId = MessageId.make("message:t3-job:t3job-123456abcdef");
        const text = `T3 job build ${outcome}`;
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:t3-job:t3job-123456abcdef"),
          threadId,
          messageId,
          text,
          attachments: [],
          notification: { source: { kind: "command" }, outcome, summary: text, detail: text },
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });
        const [run] = (yield* orchestrator.getThreadProjection(threadId)).runs;
        assert.isDefined(run);
        assert.include(run, { status: "starting", startedAt: null, userMessageId: messageId });
        yield* recovery.prepareForShutdown;
        yield* recovery.reconcile("shutdown");
        yield* recovery.recover;
        const restored = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(restored.runs, [run]);
        const claim = outbox.claimNext({ workerId: "job-worker", lane: "turns" });
        assert.deepEqual(Option.getOrThrow(yield* claim).request, {
          type: "provider-turn.start",
          runId: run.id,
        });
        assert.isTrue(Option.isNone(yield* claim));
      }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  // state:agent.session=running,queued
  it.effect(
    "recovers a stranded transient provider failure once and leaves backlog threads alone",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const failAtProvider = Effect.fn(function* (threadId: ThreadId, runId: RunId) {
          const run = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
            (candidate) => candidate.id === runId,
          )!;
          const now = yield* DateTime.now;
          yield* eventSink.write({
            events: [
              {
                id: EventId.make(`${runId}:stranded-error`),
                type: "turn-item.updated",
                threadId,
                runId,
                nodeId: run.rootNodeId!,
                providerInstanceId: run.providerInstanceId,
                occurredAt: now,
                payload: {
                  id: TurnItemId.make(`${runId}:stranded-error`),
                  type: "error",
                  threadId,
                  runId,
                  nodeId: run.rootNodeId,
                  providerThreadId: run.providerThreadId,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: run.ordinal * 100 + 50,
                  status: "failed",
                  title: "Provider failure",
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                  failure: {
                    class: "provider_error",
                    message: "The provider stream ended without a terminal event.",
                    code: "responseStreamDisconnected",
                    retryable: null,
                  },
                },
              },
              {
                id: EventId.make(`${runId}:stranded-failed`),
                type: "run.updated",
                threadId,
                runId,
                occurredAt: now,
                payload: { ...run, status: "failed", startedAt: now, completedAt: now },
              },
            ],
          });
        });
        const createThread = (name: string) =>
          orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`stranded-forward-${name}:create`),
            threadId: ThreadId.make(`stranded-forward-${name}`),
            projectId: ProjectId.make(`stranded-forward-${name}:project`),
            title: "Stranded forward",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: process.cwd(),
          });
        const send = (threadId: ThreadId, key: string, queued: boolean) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`${threadId}:message:${key}`),
            threadId,
            messageId: MessageId.make(`${threadId}:message:${key}`),
            text: `Message ${key}`,
            attachments: [],
            modelSelection,
            dispatchMode: { type: queued ? "queue_after_active" : "start_immediately" },
          });

        // Stranded: one turn, nothing queued behind it. It gets exactly one recovery run.
        const strandedId = ThreadId.make("stranded-forward-stranded");
        yield* createThread("stranded");
        yield* send(strandedId, "only", false);
        const stranded = yield* orchestrator.getThreadProjection(strandedId);
        const strandedRun = stranded.runs.find((run) => run.status === "starting")!;
        const recoveryIds = yield* Queue.unbounded<RunId>();
        const afterSequence = yield* orchestrator.getThreadEventSequence(strandedId);
        yield* eventSink.stream({ threadId: strandedId, afterSequence }).pipe(
          Stream.runForEach((stored) =>
            stored.event.type === "run.created" &&
            stored.event.payload.manualContinuationOfRunId !== undefined
              ? Queue.offer(recoveryIds, stored.event.payload.id)
              : Effect.void,
          ),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;
        yield* failAtProvider(strandedId, strandedRun.id);
        const recoveryRunId = yield* Queue.take(recoveryIds);
        const afterRecovery = yield* orchestrator.getThreadProjection(strandedId);
        assert.equal(
          afterRecovery.runs.find((run) => run.id === recoveryRunId)?.manualContinuationOfRunId,
          strandedRun.id,
        );
        // The recovery run failing the same way spends the one automatic recovery. A
        // follow-up dispatch on the same thread serializes behind the settle reaction, so
        // the projection afterwards proves no second recovery was dispatched.
        yield* failAtProvider(strandedId, recoveryRunId);
        yield* send(strandedId, "after", false);
        const afterSecondFailure = yield* orchestrator.getThreadProjection(strandedId);
        assert.isFalse(
          afterSecondFailure.runs.some((run) => run.manualContinuationOfRunId === recoveryRunId),
        );

        // Backlog: a queued run behind the failure already has its failure-retry waker.
        const backlogId = ThreadId.make("stranded-forward-backlog");
        yield* createThread("backlog");
        yield* send(backlogId, "first", false);
        yield* send(backlogId, "second", true);
        const backlog = yield* orchestrator.getThreadProjection(backlogId);
        const backlogFirst = backlog.runs.find(
          (run) => run.userMessageId === MessageId.make(`${backlogId}:message:first`),
        )!;
        yield* failAtProvider(backlogId, backlogFirst.id);
        yield* send(backlogId, "third", true);
        const afterBacklog = yield* orchestrator.getThreadProjection(backlogId);
        assert.equal(afterBacklog.runs.length, 3);
        assert.isTrue(
          afterBacklog.runs.some((run) => run.id === backlogFirst.id && run.status === "failed"),
        );
        assert.isFalse(
          afterBacklog.runs.some((run) => run.manualContinuationOfRunId === backlogFirst.id),
        );
      }),
  );

  it.effect("a breaker-held human follow-up keeps one job receipt across restart", () =>
    Effect.gen(function* () {
      // state:agent.session=queued,resumed
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("restart-breaker-receipt");
      const thread = yield* queueTestThread(threadId);
      yield* thread.send("answered", "user", true);
      const receipt = MessageId.make("message:t3-job:t3job-abcdef012345");
      const text = "T3 job isolated check completed";
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:t3-job:t3job-abcdef012345"),
        threadId,
        messageId: receipt,
        text,
        attachments: [],
        notification: {
          source: { kind: "command" },
          outcome: "completed",
          summary: text,
          detail: text,
        },
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
      yield* thread.send("pending", "user", false);
      yield* thread.end("answered", "completed");
      yield* Queue.take(thread.startedRunIds);
      const run = yield* thread.runFor("pending");
      assert.deepEqual(run.carriedNotificationMessageIds, [receipt]);
      const now = yield* DateTime.now;
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("event:breaker-hold"),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: {
              ...run,
              startDeferral: {
                reason: "pressure_hold",
                retryAt: DateTime.add(now, { minutes: 1 }),
              },
            },
          },
        ],
      });
      yield* recovery.prepareForShutdown;
      yield* recovery.reconcile("shutdown");
      yield* recovery.recover;
      const restored = yield* thread.runFor("pending");
      assert.equal(restored.status, "starting");
      assert.notEqual(restored.queueHeld, true);
      assert.equal(restored.startDeferral?.reason, "pressure_hold");
      assert.deepEqual(restored.carriedNotificationMessageIds, [receipt]);
      const claim = outbox.claimNext({ workerId: "receipt-worker", lane: "turns" });
      assert.include(Option.getOrThrow(yield* claim).request, {
        type: "provider-turn.start",
        runId: run.id,
      });
      assert.isTrue(Option.isNone(yield* claim));
      assert.equal((yield* thread.runFor("answered")).status, "completed");
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect("[#60350] a planned restart sends the first message once, up to three attempts", () =>
    Effect.gen(function* () {
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("restart-first-send");
      const thread = yield* queueTestThread(threadId);
      yield* thread.send("first", "user", true);
      const first = yield* thread.runFor("first");
      const restart = Effect.gen(function* () {
        yield* recovery.prepareForShutdown;
        yield* recovery.reconcile("shutdown");
        yield* TestClock.adjust("1 second");
        yield* recovery.recover;
      });
      const claim = outbox.claimNext({ workerId: "restart-worker", lane: "turns" });
      for (let attempt = 0; attempt < 3; attempt++) {
        yield* restart;
        assert.deepEqual(yield* thread.runFor("first"), first);
        const start = Option.getOrThrow(yield* claim);
        assert.deepEqual(start.request, { type: "provider-turn.start", runId: first.id });
        // Another shutdown cuts the worker before it reaches the provider.
      }
      yield* restart;
      assert.include(yield* thread.runFor("first"), { status: "queued", queueHeld: true });
      assert.isTrue(Option.isNone(yield* claim));
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect.each([
    "crash",
    "crash-after-restart",
    "stale-quit",
    "disabled",
    "stop",
    "started",
    "follow-up",
  ] as const)("keeps an unsent user message held on restart after %s", (scenario) =>
    Effect.gen(function* () {
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make(`restart-hold-${scenario}`);
      const thread = yield* queueTestThread(threadId);
      if (scenario === "follow-up") {
        yield* thread.send("earlier", "user", true);
        yield* thread.end("earlier", "completed");
      }
      yield* thread.send("prompt", "user", true);
      const run = yield* thread.runFor("prompt");
      const now = yield* DateTime.now;
      if (scenario === "started" || scenario === "stop") {
        const event = {
          id: EventId.make(`${threadId}:cut`),
          threadId,
          runId: run.id,
          occurredAt: now,
        };
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            scenario === "started"
              ? {
                  ...event,
                  type: "run.updated",
                  payload: { ...run, status: "running", startedAt: now },
                }
              : {
                  ...event,
                  type: "turn-item.updated",
                  payload: {
                    id: TurnItemId.make(`${threadId}:stop`),
                    type: "run_interrupt_request",
                    threadId,
                    runId: run.id,
                    nodeId: run.rootNodeId,
                    providerThreadId: run.providerThreadId,
                    providerTurnId: null,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: 2,
                    status: "completed",
                    title: "Interrupt requested",
                    message: "Stop",
                    startedAt: now,
                    completedAt: now,
                    updatedAt: now,
                  },
                },
          ],
        });
      }
      if (scenario === "crash-after-restart") {
        yield* recovery.prepareForShutdown;
        yield* recovery.reconcile("shutdown");
        yield* TestClock.adjust("1 second");
        yield* recovery.recover;
        const claimed = Option.getOrThrow(
          yield* outbox.claimNext({ workerId: "worker", lane: "turns" }),
        );
        assert.equal(claimed.threadId, threadId);
        yield* TestClock.adjust("1 second");
      } else if (scenario !== "crash") {
        yield* recovery.prepareForShutdown;
        yield* recovery.reconcile("shutdown");
        if (scenario === "stale-quit") yield* TestClock.adjust("6 minutes");
      }
      if (scenario === "disabled") {
        yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
          projectSettingsOverrides: {
            [`${threadId}:project`]: { continueThreadsAfterServerUpdate: false },
          },
        });
      }
      yield* recovery.recover;
      assert.include(yield* thread.runFor("prompt"), { status: "queued", queueHeld: true });
      const resends = yield* outbox.listByCommandId(
        CommandId.make(`command:restart-resend:${run.id}`),
      );
      assert.deepEqual(
        resends.filter((effect) => effect.status === "pending"),
        [],
      );
    }),
  );

  it.effect("[#69369] stops resuming a limited thread whose resume keeps crashing the server", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("crashing-resume");
      const thread = yield* queueTestThread(threadId);
      yield* thread.send("prompt", "user", true);
      const run = yield* thread.runFor("prompt");
      const claim = outbox.claimNext({ workerId: "worker", lane: "turns" });
      const first = Option.getOrThrow(yield* claim);
      yield* outbox.succeed({ effectId: first.id, workerId: "worker" });
      const now = yield* DateTime.now;
      const resetAt = DateTime.formatIso(DateTime.add(now, { minutes: 1 }));
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("crashing-resume:run"),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "failed", startedAt: now, completedAt: now },
          },
          {
            id: EventId.make("crashing-resume:error"),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make("crashing-resume:error"),
              type: "error",
              threadId,
              runId: run.id,
              nodeId: run.rootNodeId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 2,
              status: "failed",
              title: "Usage limit reached",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              failure: {
                class: "usage_limit",
                message: "Plan limit reached.",
                code: "usageLimitExceeded",
                retryable: null,
                resetAt,
              },
            },
          },
        ],
      });
      const nextCommand = Effect.gen(function* () {
        const at = yield* DateTime.now;
        const candidates = yield* projections.getLimitRecoveryCandidates({
          now: at,
          autoResume: true,
          snooze: false,
        });
        const candidate = candidates.find((row) => row.id === threadId);
        return candidate === undefined
          ? null
          : limitRecoveryCommand(candidate, true, DateTime.toEpochMillis(at));
      });
      const arm = yield* nextCommand;
      assert(arm?.type === "thread.metadata.update" && arm.limitRecovery != null);
      yield* orchestrator.autoArmLimitRecovery({
        commandId: arm.commandId,
        threadId,
        limitRecovery: arm.limitRecovery,
      });
      yield* TestClock.adjust("1 minute");
      const sendResume = Effect.gen(function* () {
        const resume = yield* nextCommand;
        if (resume === null) return false;
        assert.equal(resume.type, "message.dispatch");
        yield* orchestrator.dispatch(resume);
        const start = Option.getOrThrow(yield* claim);
        assert.equal(start.request.type, "provider-turn.start");
        return true;
      });
      for (let restarts = 0; restarts < 4; restarts++) {
        assert.isTrue(yield* sendResume, "planned restarts used up the crash limit");
        yield* recovery.reconcile("shutdown");
        yield* TestClock.adjust("8 seconds");
        yield* recovery.recover;
      }
      let crashes = 0;
      for (; crashes < 10; crashes++) {
        if (!(yield* sendResume)) break;
        // The process dies here: no shutdown pass runs before the next startup.
        yield* TestClock.adjust("8 seconds");
        yield* recovery.recover;
      }
      assert.isBelow(crashes, 10, "every restart sent the crashing resume again");
      const { visibleTurnItems } = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        visibleTurnItems.flatMap(({ item }) => (item.type === "system_notice" ? [item.title] : [])),
        ["Auto-resume stopped"],
      );
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect.each(["startup"] as const)(
    "sends a delegated task's prompt again after a %s cut it before the provider accepted it",
    (trigger) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const parentThreadId = ThreadId.make(`delegate-resend-${trigger}`);
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${parentThreadId}:create`),
          threadId: parentThreadId,
          projectId: ProjectId.make(`${parentThreadId}:project`),
          title: "Delegating parent",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${parentThreadId}:message`),
          threadId: parentThreadId,
          messageId: MessageId.make(`${parentThreadId}:message`),
          text: "Delegate a review",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "start_immediately" },
        });
        const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make(`${parentThreadId}:delegate`),
          parentThreadId,
          parentRunId: parentRun.id,
          parentNodeId: parentRun.rootNodeId!,
          task: "Review the diff",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          completionWake: "always",
          createdBy: "agent",
          creationSource: "mcp",
        });
        const threadId = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!
          .childThreadId!;
        const before = yield* orchestrator.getThreadProjection(threadId);
        const run = before.runs[0]!;
        const attempt = before.attempts.find((row) => row.id === run.activeAttemptId)!;
        const rootNode = before.nodes.find((row) => row.id === run.rootNodeId)!;
        // What a provider turn start commits before the provider accepts the prompt.
        const startedAt = yield* DateTime.now;
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            {
              id: EventId.make(`${threadId}:running:run`),
              type: "run.updated",
              threadId,
              runId: run.id,
              occurredAt: startedAt,
              payload: { ...run, status: "running", startedAt },
            },
            {
              id: EventId.make(`${threadId}:running:attempt`),
              type: "run-attempt.updated",
              threadId,
              runId: run.id,
              nodeId: rootNode.id,
              occurredAt: startedAt,
              payload: { ...attempt, status: "running", startedAt },
            },
            {
              id: EventId.make(`${threadId}:running:node`),
              type: "node.updated",
              threadId,
              runId: run.id,
              nodeId: rootNode.id,
              occurredAt: startedAt,
              payload: { ...rootNode, status: "running", startedAt },
            },
          ],
        });
        const expectResent = Effect.gen(function* () {
          const child = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(
            child.runs.map((row) => [row.id, row.status, row.startedAt]),
            [[run.id, "starting", null]],
          );
          assert.deepEqual(child.messages, before.messages);
          const starts = yield* outbox.listByCommandId(
            CommandId.make(`command:restart-resend:${run.id}`),
          );
          assert.deepEqual(
            starts.filter((effect) => effect.status === "pending").map((effect) => effect.request),
            [{ type: "provider-turn.start", runId: run.id }],
          );
        });
        yield* recovery.reconcile(trigger);
        yield* expectResent;
        // The server stops again before the worker sent the prompt.
        yield* TestClock.adjust("1 second");
        yield* recovery.reconcile("startup");
        yield* orchestrator.recoverDelegatedTasks;
        yield* expectResent;
        assert.deepInclude((yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0], {
          status: "running",
          result: null,
        });
      }),
  );
});

const layerWorkflowAgentThreadsDependencies = Layer.mergeAll(
  layerThreadLaunchBase,
  ThreadIssueService.layer,
  PeerMcpClient.layer.pipe(Layer.provideMerge(PeerLinks.layer)),
).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      ProviderRegistry.layerEmpty,
      layerTerminalManagerTest,
      TextGeneration.layer.pipe(Layer.provide(ProviderInstallationGate.layer)),
      ServerSecretStore.layer,
      layerServerEnvironmentTest,
      layerCheckpointStoreTest,
      layerGitWorkflowTest,
    ),
  ),
  Layer.provideMerge(
    Layer.mergeAll(
      ServerSettings.layerTest(),
      layerTestProviderInstanceRegistry,
      layerPlatformTest,
    ),
  ),
  Layer.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer, layerServerConfig)),
);

const layerWorkflowAgentThreads = WorkflowAgentThreads.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerWorkflowAgentThreadsDependencies,
      Layer.succeed(WorkflowForge, unavailableForge),
    ),
  ),
);

it.layer(layerSharedApplicationDataPlaneTest)("workflow agent steps", (it) => {
  it.effect.each([
    { name: "new", outcome: "starting", cancelled: false, recorded: true },
    { name: "continued", outcome: "starting", cancelled: false, recorded: true },
    { name: "unrecorded", outcome: "starting", cancelled: false, recorded: false },
    { name: "cancelled", outcome: "cancelled", cancelled: true, recorded: true },
    { name: "cancelled-unrecorded", outcome: "cancelled", cancelled: true, recorded: false },
  ] as const)(
    "leaves a workflow step's unstarted prompt $outcome after a restart: $name",
    ({ name: kind, outcome, cancelled, recorded }) =>
      Effect.gen(function* () {
        const projects = yield* ProjectService.ProjectService;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const agents = yield* WorkflowAgents;
        const store = yield* WorkflowStore.WorkflowStore;
        const runId = `workflow-resend-${kind}`;
        const projectId = ProjectId.make(`workflow-resend-${kind}`);
        const continuedThreadId = ThreadId.make(`workflow-resend-${kind}`);
        yield* projects.create({
          commandId: CommandId.make(`${projectId}:project`),
          projectId,
          title: "Workflow resend",
          workspaceRoot: `/tmp/${projectId}`,
        });
        if (kind !== "new") {
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`${continuedThreadId}:thread`),
            threadId: continuedThreadId,
            projectId,
            title: "Workflow resend",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
        }
        const step = {
          key: `${runId}/step/0`,
          origin: { runId, workflow: "resend", step: "step" },
          title: "Step",
          prompt: "Do the step.",
          outputSchema: undefined,
          model: modelSelection,
          project: kind === "new" ? projectId : undefined,
          environment: undefined,
          thread: kind !== "new" ? continuedThreadId : undefined,
        };
        yield* store.runStarted({
          runId,
          workflow: "resend",
          version: 1,
          engineTag: "resend@1",
          idempotencyKey: kind,
          input: {},
        });
        yield* store.stepStarted(runId, "step", "agent", agentMessageId(step.key));
        const turn = yield* agents.start(step);
        if (recorded) yield* store.stepThread(runId, "step", turn.threadId, null, turn.turnId);
        if (cancelled) yield* store.runEnded(runId, "cancelled", null, null);
        const threadId = ThreadId.make(turn.threadId);
        yield* eventSink.stream({ threadId, afterSequence: 0 }).pipe(
          Stream.filter(
            ({ event }) =>
              (event.type === "run.created" || event.type === "run.updated") &&
              event.payload.id === turn.turnId &&
              event.payload.status === "starting",
          ),
          Stream.runHead,
        );

        yield* recovery.recover;

        assert.deepEqual(
          (yield* orchestrator.getThreadProjection(threadId)).runs.map((run) => [
            run.id,
            run.status,
          ]),
          [[turn.turnId, outcome]],
        );
        const resends = yield* outbox.listByCommandId(
          CommandId.make(`command:restart-resend:${turn.turnId}`),
        );
        assert.deepEqual(
          resends.map((effect) => [effect.status, effect.request]),
          cancelled
            ? []
            : [["pending", { type: "provider-turn.start", runId: RunId.make(turn.turnId) }]],
        );
        // A cancel after the restart can only stop the turn its step knows.
        if (!cancelled) {
          assert.deepEqual(yield* store.runningThreads(runId), [
            { name: "step", turn: { threadId, turnId: turn.turnId } },
          ]);
        }
        assert.deepEqual(yield* agents.start(step), turn);
      }).pipe(
        Effect.provide(
          Layer.merge(
            layerWorkflowAgentThreads,
            WorkflowStore.layer.pipe(Layer.provide(MilestoneHub.layer)),
          ),
        ),
      ),
  );

  it.effect("starts a step without a model on a visible one when the default is hidden", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projectId = ProjectId.make("workflow-hidden-default");
      yield* projects.create({
        commandId: CommandId.make(`${projectId}:project`),
        projectId,
        title: "Workflow hidden default",
        workspaceRoot: `/tmp/${projectId}`,
      });
      const { instanceId } = modelSelection;
      const provider: ServerProvider = {
        instanceId,
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        installed: true,
        status: "ready",
        version: null,
        auth: { status: "authenticated" },
        checkedAt: "2026-01-01T00:00:00Z",
        models: ["hidden", "shown"].map((slug) => ({
          slug,
          name: slug,
          isCustom: false,
          capabilities: null,
        })),
        slashCommands: [],
        skills: [],
      };
      const turn = yield* Effect.gen(function* () {
        const agents = yield* WorkflowAgents;
        return yield* agents.start({
          key: "workflow-hidden-default/step/0",
          origin: { runId: "workflow-hidden-default", workflow: "hidden", step: "step" },
          title: "Step",
          prompt: "Do the step.",
          outputSchema: undefined,
          model: undefined,
          project: projectId,
          environment: undefined,
          thread: undefined,
        });
      }).pipe(
        Effect.provide(
          WorkflowAgentThreads.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                layerWorkflowAgentThreadsDependencies,
                Layer.succeed(WorkflowForge, unavailableForge),
                Layer.effect(
                  ProviderRegistry.ProviderRegistry,
                  Effect.map(ProviderRegistry.ProviderRegistry, (registry) => ({
                    ...registry,
                    getProviders: Effect.succeed([provider]),
                  })),
                ).pipe(Layer.provide(ProviderRegistry.layerEmpty)),
                ServerSettings.layerTest({
                  defaultModelSelection: { instanceId, model: "hidden" },
                  providerModelPreferences: {
                    [instanceId]: { hiddenModels: ["hidden"], modelOrder: [] },
                  },
                }),
              ),
            ),
          ),
        ),
      );
      const { thread } = yield* orchestrator.getThreadProjection(ThreadId.make(turn.threadId));
      assert.deepEqual(thread.modelSelection, { instanceId, model: "shown" });
    }),
  );

  it.effect("starts a step that names the default model with the options saved for it", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projectId = ProjectId.make("workflow-named-default");
      yield* projects.create({
        commandId: CommandId.make(`${projectId}:project`),
        projectId,
        title: "Workflow named default",
        workspaceRoot: `/tmp/${projectId}`,
      });
      const { instanceId } = modelSelection;
      const high = [{ id: "reasoningEffort", value: "high" }];
      const low = [{ id: "reasoningEffort", value: "low" }];
      const provider: ServerProvider = {
        instanceId,
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        installed: true,
        status: "ready",
        version: null,
        auth: { status: "authenticated" },
        checkedAt: "2026-01-01T00:00:00Z",
        models: [
          {
            slug: "default",
            name: "default",
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: "reasoningEffort",
                  label: "Reasoning",
                  type: "select",
                  options: [
                    { id: "low", label: "Low" },
                    { id: "medium", label: "Medium", isDefault: true },
                    { id: "high", label: "High" },
                  ],
                },
              ],
            },
          },
        ],
        slashCommands: [],
        skills: [],
      };
      const turns = yield* Effect.gen(function* () {
        const agents = yield* WorkflowAgents;
        return yield* Effect.forEach([undefined, low, []], (options, index) =>
          agents.start({
            key: `workflow-named-default/step/${index}`,
            origin: { runId: "workflow-named-default", workflow: "named", step: `step-${index}` },
            title: "Step",
            prompt: "Do the step.",
            outputSchema: undefined,
            model: { instanceId, model: "default", ...(options === undefined ? {} : { options }) },
            project: projectId,
            environment: undefined,
            thread: undefined,
          }),
        );
      }).pipe(
        Effect.provide(
          WorkflowAgentThreads.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                layerWorkflowAgentThreadsDependencies,
                Layer.succeed(WorkflowForge, unavailableForge),
                Layer.effect(
                  ProviderRegistry.ProviderRegistry,
                  Effect.map(ProviderRegistry.ProviderRegistry, (registry) => ({
                    ...registry,
                    getProviders: Effect.succeed([provider]),
                  })),
                ).pipe(Layer.provide(ProviderRegistry.layerEmpty)),
                ServerSettings.layerTest({
                  defaultModelSelection: { instanceId, model: "default", options: high },
                }),
              ),
            ),
          ),
        ),
      );
      const options = yield* Effect.forEach(turns, (turn) =>
        orchestrator
          .getThreadProjection(ThreadId.make(turn.threadId))
          .pipe(Effect.map(({ thread }) => thread.modelSelection.options ?? [])),
      );
      assert.deepEqual(options, [high, low, []]);
    }),
  );

  it.effect("collects a step's reply without reading the rest of its thread", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("workflow-reply");
      const threadId = ThreadId.make("workflow-reply");
      yield* projects.create({
        commandId: CommandId.make(`${threadId}:project`),
        projectId,
        title: "Workflow reply",
        workspaceRoot: "/tmp/workflow-reply",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${threadId}:thread`),
        threadId,
        projectId,
        title: "Workflow reply",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const now = yield* DateTime.now;
      const providerThreadId = ProviderThreadId.make(`${threadId}:provider-thread`);
      const earlier = RunId.make(`${threadId}:run:1`);
      const step = RunId.make(`${threadId}:run:2`);
      const attemptId = RunAttemptId.make(`${step}:attempt`);
      const nodeId = NodeId.make(`${step}:node`);
      const messageId = MessageId.make(`${step}:reply`);
      const run: OrchestrationV2Run = {
        id: step,
        threadId,
        ordinal: 2,
        providerInstanceId: modelSelection.instanceId,
        modelSelection,
        providerThreadId,
        userMessageId: MessageId.make(`${step}:prompt`),
        rootNodeId: nodeId,
        activeAttemptId: attemptId,
        status: "completed",
        requestedAt: now,
        startedAt: now,
        completedAt: now,
        checkpointId: null,
        contextHandoffId: null,
      };
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(`${step}:run`),
            type: "run.updated",
            threadId,
            runId: step,
            occurredAt: now,
            payload: run,
          },
          {
            id: EventId.make(`${step}:message`),
            type: "message.updated",
            threadId,
            runId: step,
            occurredAt: now,
            payload: {
              id: messageId,
              threadId,
              runId: step,
              nodeId,
              role: "assistant",
              text: "This step's reply.",
              attachments: [],
              streaming: false,
              createdBy: "agent",
              creationSource: "provider",
              createdAt: now,
              updatedAt: now,
            },
          },
          {
            id: EventId.make(`${step}:item`),
            type: "turn-item.updated",
            threadId,
            runId: step,
            occurredAt: now,
            payload: {
              id: TurnItemId.make(`${step}:item`),
              threadId,
              runId: step,
              nodeId,
              providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 200,
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "assistant_message",
              messageId,
              text: "This step's reply.",
              streaming: false,
            },
          },
          {
            id: EventId.make(`${step}:provider-turn`),
            type: "provider-turn.updated",
            threadId,
            runId: step,
            occurredAt: now,
            payload: {
              id: ProviderTurnId.make(`${step}:provider-turn`),
              providerThreadId,
              nodeId,
              runAttemptId: attemptId,
              nativeTurnRef: null,
              ordinal: 2,
              status: "completed",
              startedAt: now,
              completedAt: now,
              model: "gpt-5.4-mini",
            },
          },
        ],
      });
      // Earlier history the reply never needs, unreadable so that reading it fails the step.
      const at = DateTime.formatIso(now);
      yield* sql`INSERT INTO orchestration_v2_projection_messages
        (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
        VALUES ('obsolete-reply', ${threadId}, ${earlier}, NULL, 'assistant', 0, ${at}, ${at}, '{"obsolete":true}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
          type, status, ordinal, updated_at, payload_json)
        VALUES ('obsolete-item', ${threadId}, ${earlier}, NULL, NULL, NULL,
          'assistant_message', 'completed', 101, ${at}, '{"obsolete":true}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_provider_turns
        (provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status, payload_json)
        VALUES ('obsolete-turn', ${threadId}, ${providerThreadId}, 'obsolete-node', ${`${earlier}:attempt`}, 3,
          'completed', '{"obsolete":true}')`;

      const result = yield* Effect.gen(function* () {
        const agents = yield* WorkflowAgents;
        return yield* agents.result({ threadId, turnId: step });
      }).pipe(Effect.provide(layerWorkflowAgentThreads));
      assert.deepEqual(result, {
        ending: "completed",
        detail: "",
        reply:
          "Requested model gpt-5.4; the provider reported running gpt-5.4-mini.\n\nThis step's reply.",
      });
    }),
  );

  it.effect("starts a step's turn without waiting on its issue tracker, and gives up on it", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projectId = ProjectId.make("workflow-issue");
      const threadId = ThreadId.make("workflow-issue");
      yield* projects.create({
        commandId: CommandId.make(`${threadId}:project`),
        projectId,
        title: "Workflow issue",
        workspaceRoot: "/tmp/workflow-issue",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${threadId}:thread`),
        threadId,
        projectId,
        title: "Workflow issue",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const reading = yield* Deferred.make<void>();
      const gaveUp = yield* Deferred.make<void>();
      const hungTracker = Layer.succeed(WorkflowForge, {
        ...unavailableForge,
        issues: {
          ...unavailableForge.issues,
          read: () =>
            Deferred.succeed(reading, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Deferred.succeed(gaveUp, undefined)),
            ),
        },
      });
      yield* Effect.gen(function* () {
        const agents = yield* WorkflowAgents;
        const turn = yield* agents.start({
          key: "run/fix/0",
          origin: { runId: "run", workflow: "triage", step: "fix" },
          title: "triage: fix",
          prompt: "Fix it.",
          outputSchema: undefined,
          model: undefined,
          project: undefined,
          environment: undefined,
          thread: threadId,
          issue: { project: projectId, url: "https://github.com/acme/app/issues/7" },
        });
        assert.equal(turn.threadId, threadId);
        yield* Deferred.await(reading);
        yield* TestClock.adjust("30 seconds");
        yield* Deferred.await(gaveUp);
      }).pipe(
        Effect.provide(
          WorkflowAgentThreads.layer.pipe(
            Layer.provide(Layer.mergeAll(layerWorkflowAgentThreadsDependencies, hungTracker)),
          ),
        ),
      );
    }),
  );
});

it.layer(layerSharedApplicationDataPlaneTest)("pending provider interruption", (it) => {
  it.effect("a first prompt stopped before provider start keeps a thread-start checkpoint", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const effectWorker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const projectId = ProjectId.make("runtime-layer-unsent-edit-project");
      const threadId = ThreadId.make("runtime-layer-unsent-edit-thread");

      yield* projects.create({
        commandId: CommandId.make("runtime-layer-unsent-edit-project-create"),
        projectId,
        title: "Unsent edit project",
        workspaceRoot: "/tmp/runtime-layer-unsent-edit-project",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-unsent-edit-create"),
        threadId,
        projectId,
        title: "Unsent edit",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-unsent-edit-message"),
        threadId,
        messageId: MessageId.make("runtime-layer-unsent-edit-message"),
        text: "Stopped while the provider was starting.",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });
      const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      assert.equal(run.status, "starting");

      yield* threadManagement.interruptThread({
        projectId,
        commandId: CommandId.make("runtime-layer-unsent-edit-interrupt"),
        threadId,
        runId: run.id,
      });
      yield* effectWorker.drain();

      // The web offers "Edit from here" on the first prompt only when this baseline exists.
      const { checkpoints } = yield* orchestrator.getThreadProjection(threadId);
      const baseline = checkpoints.find(
        (checkpoint) => checkpoint.ordinalWithinScope === 0 && checkpoint.appRunOrdinal === null,
      );
      assert.isDefined(baseline);

      // The provider never started, so it has no conversation to rewind.
      const rollbackThread = vi.fn(() => Effect.die("no provider conversation to roll back"));
      const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const sessionSpy = vi.spyOn(sessions, "open").mockReturnValue(
        Effect.succeed({
          rollbackThread,
        } as unknown as ProviderAdapter.ProviderAdapterSessionRuntime),
      );
      yield* Effect.addFinalizer(() => Effect.sync(() => sessionSpy.mockRestore()));
      const rewindCommandId = CommandId.make("runtime-layer-unsent-edit-rewind");
      yield* orchestrator.dispatch({
        type: "checkpoint.rollback",
        commandId: rewindCommandId,
        threadId,
        checkpointId: baseline.id,
        scopeId: baseline.scopeId,
        restoreFiles: false,
      });
      yield* effectWorker.drain();
      const rewound = yield* orchestrator.getThreadProjection(threadId);
      assert.isNull(rewound.thread.rollbackFailure);
      assert.equal(rewound.runs[0]?.status, "rolled_back");
      assert.equal(rollbackThread.mock.calls.length, 0);
    }),
  );
});

it.layer(Layer.fresh(layerSharedApplicationDataPlaneTest))(
  "failed turn-end checkpoint capture",
  (it) => {
    it.effect.each(["waiting", "interrupted", "running"] as const)(
      "releases the ended run and preserves Stop from %s",
      (status) =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const projects = yield* ProjectService.ProjectService;
          const events = yield* EventSink.EventSinkV2;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const threadId = ThreadId.make(`failed-checkpoint:${status}`);
          const projectId = ProjectId.make(threadId);
          yield* projects.create({
            commandId: CommandId.make(`${threadId}:project`),
            projectId,
            title: "Checkpoint replay",
            workspaceRoot: `/tmp/failed-checkpoint-${status}`,
          });
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`${threadId}:create`),
            threadId,
            projectId,
            title: "Checkpoint replay",
            modelSelection,
            createdBy: "user",
            creationSource: "web",
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          for (const [label, mode] of [
            ["first", "start_immediately"],
            ["next", "queue_after_active"],
          ] as const) {
            if (label === "next" && status === "interrupted") continue;
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`${threadId}:${label}`),
              threadId,
              messageId: MessageId.make(`${threadId}:${label}`),
              text: label,
              attachments: [],
              dispatchMode: { type: mode },
              createdBy: "user",
              creationSource: "web",
            });
          }
          const { runs, nodes, checkpointScopes } =
            yield* orchestrator.getThreadProjection(threadId);
          const run = runs[0]!;
          const { providerThreadId, rootNodeId } = run;
          if (providerThreadId === null || rootNodeId === null) {
            throw new Error("Expected a provider thread and root node for the checkpoint replay");
          }
          const queued = runs[1];
          if (status === "waiting") assert.equal(queued?.status, "queued");
          const activeAttemptId = RunAttemptId.make(`${run.id}:attempt`);
          const finishedAt = yield* DateTime.now;
          const effectId = `effect:checkpoint.capture:${run.id}`;
          yield* outbox.cancelUnsettled({
            threadId,
            effectTypes: ["provider-turn.start"],
            reason: "Provider completion supplied by replay",
          });
          yield* events.writeWithEffects({
            commandId: CommandId.make(`${threadId}:provider-ended`),
            events: [
              {
                id: EventId.make(`${threadId}:turn`),
                type: "provider-turn.updated",
                threadId,
                runId: run.id,
                occurredAt: finishedAt,
                payload: {
                  id: ProviderTurnId.make(`${threadId}:turn`),
                  providerThreadId,
                  nodeId: rootNodeId,
                  runAttemptId: activeAttemptId,
                  nativeTurnRef: null,
                  ordinal: 1,
                  status: "completed",
                  startedAt: finishedAt,
                  completedAt: finishedAt,
                },
              },
              ...(status === "running"
                ? [
                    {
                      id: EventId.make(`${threadId}:root-completed`),
                      type: "node.updated" as const,
                      threadId,
                      runId: run.id,
                      occurredAt: finishedAt,
                      payload: {
                        ...nodes.find(({ id }) => id === rootNodeId)!,
                        status: "completed" as const,
                        completedAt: finishedAt,
                      },
                    },
                  ]
                : []),
              {
                id: EventId.make(`${threadId}:run`),
                type: "run.updated",
                threadId,
                runId: run.id,
                occurredAt: finishedAt,
                payload: {
                  ...run,
                  activeAttemptId,
                  status,
                  startedAt: finishedAt,
                  completedAt: status === "interrupted" ? finishedAt : null,
                },
              },
            ],
            effects: [
              {
                id: effectId,
                commandId: CommandId.make(`${threadId}:capture`),
                threadId,
                request: {
                  type: "checkpoint.capture",
                  runId: run.id,
                  scopeId: CheckpointScopeId.make(`${checkpointScopes[0]!.id}:discarded`),
                },
              },
            ],
          });

          for (let attempt = 0; attempt < 5; attempt++) {
            assert.isTrue(yield* worker.runOnce({ lane: "housekeeping" }));
            yield* TestClock.adjust("1 second");
          }
          const failure = Option.getOrThrow(yield* outbox.get(effectId));
          assert.equal(failure.status, "failed");
          assert.match(
            failure.lastError ?? "",
            /persisted checkpoint capture target is incomplete/,
          );
          if (status === "running") {
            const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
            yield* recovery.recover;
          }
          const after = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(
            after.runs.find(({ id }) => id === run.id)?.status,
            status === "interrupted" ? "interrupted" : "completed",
          );
          if (status === "running") {
            assert.oneOf(after.runs.find(({ id }) => id === queued!.id)?.status, [
              "queued",
              "starting",
            ]);
          }
          if (status === "waiting") {
            yield* events.stream({ threadId }).pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" &&
                  event.payload.id === queued!.id &&
                  event.payload.status === "starting",
              ),
              Stream.runHead,
            );
          }
        }),
    );
  },
);

it.layer(layerSharedApplicationDataPlaneTest)("run output after a stop", (it) => {
  it.effect("takes a result a completed turn still owes from the turn after it", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const projectId = ProjectId.make("runtime-layer-owed-output-project");
      const threadId = ThreadId.make("runtime-layer-owed-output-thread");
      yield* projects.create({
        commandId: CommandId.make("runtime-layer-owed-output-project-create"),
        projectId,
        title: "Owed output project",
        workspaceRoot: "/tmp/runtime-layer-owed-output-project",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-owed-output-create"),
        threadId,
        projectId,
        title: "Owed output",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const send = (
        key: string,
        outputSchema?: { readonly type: "object" },
        freshContext?: boolean,
      ) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`runtime-layer-owed-output-${key}`),
          threadId,
          messageId: MessageId.make(`runtime-layer-owed-output-${key}`),
          text: key,
          attachments: [],
          modelSelection,
          ...(outputSchema === undefined ? {} : { outputSchema }),
          ...(freshContext === undefined ? {} : { freshContext }),
          dispatchMode: { type: "start_immediately" },
        });
      const runOf = Effect.fn(function* (key: string) {
        const runs = (yield* orchestrator.getThreadProjection(threadId)).runs;
        return runs.find(
          (run) => run.userMessageId === MessageId.make(`runtime-layer-owed-output-${key}`),
        )!;
      });
      // The agent ends its turn, to wait for something or because it is done.
      const complete = Effect.fn(function* (key: string) {
        const run = yield* runOf(key);
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`${threadId}-${key}-completed`),
              type: "run.updated",
              threadId,
              runId: run.id,
              occurredAt: run.requestedAt,
              payload: { ...run, status: "completed", completedAt: run.requestedAt },
            },
          ],
        });
      });
      const submit = (key: string, json = '{"head":"abc"}') =>
        threadManagement.submitRunOutput({
          threadId,
          commandId: CommandId.make(`runtime-layer-owed-output-submit-${key}`),
          json,
        });
      const refused = Effect.fn(function* (key: string) {
        const rejected = yield* submit(key).pipe(Effect.flip);
        assert.include(rejected.message, "not asked for a result");
      });
      yield* send("asked", { type: "object" });
      const asked = yield* runOf("asked");
      yield* complete("asked");
      yield* send("woken");

      const accepted = yield* submit("asked");
      assert.equal(accepted.runId, asked.id);
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(after.runs.find((run) => run.id === asked.id)?.output?.value, {
        head: "abc",
      });

      // Its reply was lost, and the retry comes once the next step's turn asked for a result.
      yield* complete("woken");
      yield* send("next", { type: "object" });
      assert.equal((yield* submit("asked")).runId, asked.id);
      assert.isUndefined((yield* runOf("next")).output);

      // A correction gave the result `next` owed, so a later plain turn owes nothing.
      yield* complete("next");
      yield* send("correction", { type: "object" });
      yield* submit("correction");
      yield* complete("correction");
      yield* send("plain");
      yield* refused("plain");

      // A turn in a fresh conversation cannot answer for one the agent no longer sees.
      yield* complete("plain");
      yield* send("before-fresh", { type: "object" });
      yield* complete("before-fresh");
      yield* send("fresh", undefined, true);
      yield* refused("fresh");
    }),
  );
});

it.layer(layerTest)("snooze queued runs", (it) => {
  it.effect("starting a queued run clears the thread snooze", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make("snooze-queued:run-start-clears");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`create:${threadId}`),
        threadId,
        projectId: ProjectId.make("snooze-queued-project"),
        title: "Snooze cleared when a queued run starts",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: "/tmp/snooze-queued",
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`active:${threadId}`),
        threadId,
        messageId: MessageId.make(`active:${threadId}`),
        text: "Active run",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`queued:${threadId}`),
        threadId,
        messageId: MessageId.make(`queued:${threadId}`),
        text: "Queued work",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
      const now = yield* DateTime.now;
      const before = yield* orchestrator.getThreadProjection(threadId);
      const queuedRun = before.runs.find((run) => run.startedAt === null)!;
      const snoozedThread = {
        ...before.thread,
        snoozedUntil: DateTime.makeUnsafe("2099-07-25T09:00:00.000Z"),
        snoozedAt: now,
        snoozeReason: "test: snooze",
      };
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(`snoozed:${threadId}`),
            type: "thread.snoozed",
            threadId,
            occurredAt: now,
            payload: snoozedThread,
          },
        ],
      });
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(`run-started:${threadId}`),
            type: "run.updated",
            threadId,
            runId: queuedRun.id,
            occurredAt: now,
            payload: { ...queuedRun, status: "running" as const, startedAt: now },
          },
        ],
      });
      const started = yield* orchestrator.getThreadProjection(threadId);
      assert.isNull(started.thread.snoozedUntil);
      assert.isNull(started.thread.snoozedAt);
      assert.isNull(started.thread.snoozeReason);
      // Inv-1 & Inv-2: a running thread cannot be snoozed, and a progress update clears stale snooze.
      const resnoozeExit = yield* Effect.exit(
        orchestrator.dispatch({
          type: "thread.snooze",
          commandId: CommandId.make(`resnooze-cmd:${threadId}`),
          threadId,
          snoozedUntil: "2099-07-25T09:00:00.000Z",
          snoozeReason: "test: snooze",
        }),
      );
      assert.isTrue(Exit.isFailure(resnoozeExit));
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(`resnoozed:${threadId}`),
            type: "thread.snoozed",
            threadId,
            occurredAt: now,
            payload: snoozedThread,
          },
          {
            id: EventId.make(`run-progress:${threadId}`),
            type: "run.updated",
            threadId,
            runId: queuedRun.id,
            occurredAt: now,
            payload: { ...queuedRun, status: "running" as const, startedAt: now },
          },
        ],
      });
      const progressed = yield* orchestrator.getThreadProjection(threadId);
      assert.isNull(progressed.thread.snoozedUntil);
    }),
  );
  it.effect.each([
    "notification",
    "delegated-completion",
    "scheduled-task",
    "user",
    "limited-user",
  ] as const)("any queued %s run blocks snooze (Inv-2)", (kind) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make(`snooze-queued:${kind}`);
      const snoozedUntil = "2099-07-25T09:00:00.000Z";
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`create:${threadId}`),
        threadId,
        projectId: ProjectId.make("snooze-queued-project"),
        title: "Snooze with held queued work",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: "/tmp/snooze-queued",
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`active:${threadId}`),
        threadId,
        messageId: MessageId.make(`active:${threadId}`),
        text: "Active run",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const activeRun = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      const now = yield* DateTime.now;
      if (kind === "delegated-completion") {
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`completion:${threadId}`),
              type: "run.updated",
              threadId,
              runId: activeRun.id,
              occurredAt: now,
              payload: {
                ...activeRun,
                delegatedCompletion: {
                  disposition: "open",
                  nextGeneration: 2,
                  delivery: {
                    messageId: MessageId.make(`queued:${threadId}`),
                    generation: 1,
                    taskIds: [NodeId.make("snooze-queued-task")],
                  },
                },
              },
            },
          ],
        });
      }
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`queued:${threadId}`),
        threadId,
        messageId: MessageId.make(`queued:${threadId}`),
        text: "Queued work",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "queue_after_active" },
        createdBy:
          kind === "user" || kind === "limited-user" || kind === "scheduled-task"
            ? "user"
            : "agent",
        creationSource:
          kind === "user" || kind === "limited-user" || kind === "scheduled-task"
            ? "web"
            : "server",
        ...(kind === "notification"
          ? {
              notification: {
                source: { kind: "background_task" as const },
                outcome: "updated" as const,
                summary: "Background activity updated",
              },
            }
          : kind === "delegated-completion"
            ? {
                delegatedCompletion: {
                  parentRunId: activeRun.id,
                  generation: 1,
                  taskIds: [NodeId.make("snooze-queued-task")],
                },
              }
            : kind === "scheduled-task"
              ? { scheduledTaskId: ScheduledTaskId.make(`scheduled-task:${threadId}`) }
              : {}),
      });
      if (kind === "limited-user") {
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`limited:${threadId}`),
              type: "turn-item.updated",
              threadId,
              occurredAt: now,
              payload: {
                id: TurnItemId.make(`limited:${threadId}`),
                type: "error",
                threadId,
                runId: activeRun.id,
                nodeId: activeRun.rootNodeId,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 2,
                status: "failed",
                title: "Usage limit reached",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                // A proxied provider can report no reset time.
                failure: {
                  class: "usage_limit",
                  message: "Claude API rate limit reached. Try again later.",
                  code: "api_error_429",
                  retryable: true,
                  resetAt: null,
                },
              },
            },
          ],
        });
      }
      const beforeRecovery = yield* orchestrator.getThreadProjection(threadId);
      yield* eventSink.commitCommand({
        commandId: CommandId.make(`recovery:${threadId}`),
        threadId,
        commandType: "provider-runtime.reconcile",
        acceptedAt: now,
        events: beforeRecovery.runs.map((run) => ({
          id: EventId.make(`recovery:${run.id}`),
          type: "run.updated" as const,
          threadId,
          runId: run.id,
          occurredAt: now,
          payload:
            run.status === "queued"
              ? // A usage limit stops the queue from starting without marking it held.
                kind === "limited-user"
                ? run
                : { ...run, queueHeld: true }
              : {
                  ...run,
                  status: kind === "limited-user" ? ("failed" as const) : ("cancelled" as const),
                  completedAt: now,
                },
        })),
        effects: [],
      });
      const beforeSnooze = yield* orchestrator.getThreadProjection(threadId);
      assert.isTrue(
        beforeSnooze.runs.some(
          (run) => run.status === "queued" && (kind === "limited-user" || run.queueHeld),
        ),
      );
      const snooze = orchestrator.dispatch({
        type: "thread.snooze",
        commandId: CommandId.make(`snooze:${threadId}`),
        threadId,
        snoozedUntil,
        snoozeReason: "test: snooze",
      });
      const error = yield* snooze.pipe(Effect.flip);
      assert.equal(error._tag, "OrchestratorDispatchError");
      assert.equal(error.cause, `Thread ${threadId} has a queued run and cannot be snoozed.`);
      assert.isNull((yield* orchestrator.getThreadProjection(threadId)).thread.snoozedUntil);
    }),
  );

  it.effect.each([
    "notification",
    "scheduled-task",
    "other-session",
    "user",
    "restart-continuation",
    "held-backup",
  ] as const)("applies the snooze rule when dispatching %s (Inv-1)", (kind) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make(`snooze-wake:${kind}`);
      const now = yield* DateTime.now;
      const restart = kind === "restart-continuation";
      const held = kind === "held-backup";
      const snoozedUntil = DateTime.formatIso(
        DateTime.add(now, restart ? { seconds: 1 } : { hours: 1 }),
      );
      const sourceRunId = RunId.make(`source:${threadId}`);
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`create:${threadId}`),
        threadId,
        projectId: ProjectId.make("snooze-wake-project"),
        title: "Snoozed long-running thread",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: "/tmp/snooze-wake",
        createdBy: "user",
        creationSource: "web",
      });
      if (restart) {
        const source = makeRun(threadId, sourceRunId, now, {
          status: "cancelled",
          completedAt: now,
        });
        yield* (yield* EventSink.EventSinkV2).write({
          events: [runEvent("restart-continuation-source", "run.created", source)],
        });
      }
      yield* orchestrator.dispatch({
        type: "thread.snooze",
        commandId: CommandId.make(`snooze:${threadId}`),
        threadId,
        snoozedUntil,
        snoozeReason: "test: snooze",
      });
      if (restart) {
        // A live snooze blocks restart eligibility. An elapsed snooze can still be stored.
        yield* TestClock.adjust("2 seconds");
      }
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`wake:${threadId}`),
        threadId,
        messageId: MessageId.make(`wake:${threadId}`),
        text: "Continue",
        attachments: [],
        modelSelection,
        dispatchMode: held
          ? { type: "hold_in_queue", reason: "backup" }
          : { type: "queue_after_active" },
        ...(restart ? { restartContinuationOfRunId: sourceRunId } : {}),
        createdBy:
          kind === "notification" || kind === "other-session" || restart || held ? "agent" : "user",
        creationSource:
          kind === "notification"
            ? "provider"
            : kind === "other-session"
              ? "mcp"
              : restart || held
                ? "server"
                : "web",
        ...(kind === "notification"
          ? {
              notification: {
                source: { kind: "background_task" as const },
                outcome: "updated" as const,
                summary: "Background activity updated",
              },
            }
          : {}),
        ...(kind === "scheduled-task"
          ? { scheduledTaskId: ScheduledTaskId.make(`scheduled-task:${threadId}`) }
          : {}),
      });
      const { thread, runs } = yield* orchestrator.getThreadProjection(threadId);
      if (held) {
        assert.equal(DateTime.formatIso(thread.snoozedUntil!), snoozedUntil);
        assert.isTrue(runs.some((run) => run.queueHeld && run.queueHoldReason === "backup"));
        return;
      }
      if (restart) {
        assert.isTrue(runs.some((run) => run.restartContinuationOfRunId === sourceRunId));
      }
      assert.isNull(thread.snoozedUntil);
      assert.isNull(thread.snoozedAt);
      assert.isUndefined(thread.snoozeWakesOnRequest);
    }),
  );
});

const SCRATCH_ROOT = "/tmp/runtime-layer-promotion-scratch";
const SCRATCH_PROJECT_ID = ProjectId.make("runtime-layer-promotion-scratch");
const layerScratchPromotionTest = ThreadWorkspaceService.layer.pipe(
  Layer.provide(
    Layer.succeed(ManagedProjectFolders.ManagedProjectFolders, {
      scratchRoot: Effect.succeedSome(SCRATCH_ROOT),
      settledScratchRoot: Effect.succeedSome(SCRATCH_ROOT),
      relocateScratchProject: Effect.void,
      ensureScratchProject: Effect.succeed({ projectId: SCRATCH_PROJECT_ID }),
      isScratchProject: (projectId) => Effect.succeed(projectId === SCRATCH_PROJECT_ID),
      folderForThread: () => Effect.succeedNone,
      namedProjectsRoot: "/projects",
      createNamedProject: () => Effect.die("unused createNamedProject"),
    }),
  ),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provideMerge(layerProjectDeletionTest),
);

it.layer(layerScratchPromotionTest)("turning a No project thread into a project", (it) => {
  const setup = Effect.fn(function* (name: string) {
    const projects = yield* ProjectService.ProjectService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const folder = `${SCRATCH_ROOT}/2026-01-01-${name}`;
    if (Option.isNone(yield* projects.getById(SCRATCH_PROJECT_ID))) {
      yield* projects.create({
        commandId: CommandId.make("promotion-scratch-create"),
        projectId: SCRATCH_PROJECT_ID,
        title: "No project",
        workspaceRoot: SCRATCH_ROOT,
      });
    }
    const createThread = (suffix: string, worktreePath: string) =>
      orchestrator
        .dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`promotion-${name}-${suffix}-create`),
          threadId: ThreadId.make(`promotion-${name}-${suffix}`),
          projectId: SCRATCH_PROJECT_ID,
          title: `${name} ${suffix}`,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath,
        })
        .pipe(Effect.as(ThreadId.make(`promotion-${name}-${suffix}`)));
    return { folder, createThread };
  });
  const shellOf = (threadId: ThreadId) =>
    Orchestrator.OrchestratorV2.pipe(
      Effect.flatMap((orchestrator) => orchestrator.getThreadShell(threadId)),
    );

  it.effect("moves every thread in the folder and its bound tasks into one project", () =>
    Effect.gen(function* () {
      const promotion = yield* ThreadWorkspaceService.ThreadWorkspaceService;
      const projects = yield* ProjectService.ProjectService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const tasks = yield* ScheduledTaskService.ScheduledTaskService;
      const { folder, createThread } = yield* setup("moves");
      const threadId = yield* createThread("main", folder);
      const siblingId = yield* createThread("sibling", folder);
      const otherId = yield* createThread("other", `${SCRATCH_ROOT}/2026-01-01-elsewhere`);
      const { task } = yield* tasks.upsert({
        id: ScheduledTaskId.make("promotion-moves-bound"),
        title: "Bound",
        prompt: "Check in",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: SCRATCH_PROJECT_ID,
        threadId: siblingId,
        workspaceStrategy: { type: "root" },
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("promotion-moves-sibling-archive"),
        threadId: siblingId,
      });

      const { projectId } = yield* promotion.promote({ threadId });

      const project = yield* projects.getById(projectId);
      assert.equal(Option.getOrUndefined(project)?.workspaceRoot, folder);
      assert.equal(Option.getOrUndefined(project)?.title, "moves main");
      for (const id of [threadId, siblingId]) {
        const shell = yield* shellOf(id);
        assert.equal(shell?.projectId, projectId);
        assert.isNull(shell?.worktreePath);
      }
      assert.equal((yield* shellOf(otherId))?.projectId, SCRATCH_PROJECT_ID);
      const saved = (yield* tasks.list()).tasks.find((candidate) => candidate.id === task.id);
      assert.equal(saved?.projectId, projectId);
      assert.deepEqual(yield* promotion.promote({ threadId }), { projectId });
    }),
  );

  it.effect("moves a thread and its schedule and starts the next run in the destination", () =>
    Effect.gen(function* () {
      const workspace = yield* ThreadWorkspaceService.ThreadWorkspaceService;
      const projects = yield* ProjectService.ProjectService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const tasks = yield* ScheduledTaskService.ScheduledTaskService;
      const fileSystem = yield* FileSystem.FileSystem;
      const destination = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-thread-move-" });
      const newProjectId = ProjectId.make("move-thread-destination");
      yield* projects.create({
        commandId: CommandId.make("move-thread-project"),
        projectId: newProjectId,
        title: "Destination",
        workspaceRoot: destination,
      });
      const { folder, createThread } = yield* setup("workspace-move");
      const threadId = yield* createThread("main", folder);
      const { task } = yield* tasks.upsert({
        id: ScheduledTaskId.make("move-thread-bound"),
        title: "Bound",
        prompt: "Check in",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: SCRATCH_PROJECT_ID,
        threadId,
        workspaceStrategy: { type: "root" },
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "user",
        creationSource: "web",
      });
      const target = { type: "project", projectId: newProjectId } as const;
      const sideId = ThreadId.make("workspace-move-side");
      yield* orchestrator.dispatch({
        type: "thread.fork",
        commandId: CommandId.make("workspace-move-side"),
        sourceThreadId: threadId,
        targetThreadId: sideId,
        sourcePoint: { type: "latest_stable" },
        sideChat: true,
        createdBy: "user",
        creationSource: "web",
      });
      const refused = yield* workspace
        .moveWorkspace({ threadId: sideId, target })
        .pipe(Effect.flip);
      assert.match(refused.message, /Side chats cannot change projects/);
      const direct = yield* orchestrator
        .dispatch({
          type: "thread.workspace.move",
          commandId: CommandId.make("workspace-move-side-direct"),
          threadId: sideId,
          projectId: newProjectId,
          worktreePath: null,
          expectedProjectId: SCRATCH_PROJECT_ID,
          expectedWorktreePath: folder,
        })
        .pipe(Effect.flip);
      assert.instanceOf(direct, Orchestrator.OrchestratorDispatchError);
      assert.equal(direct.cause, refused.message);
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const release = yield* tracker.holdWorkspace(threadId);
      const blocked = yield* workspace.moveWorkspace({ threadId, target }).pipe(Effect.flip);
      assert.match(blocked.message, /Finish or stop/);
      assert.equal((yield* shellOf(threadId))?.projectId, SCRATCH_PROJECT_ID);
      yield* tracker.failWorkspace(threadId, "Worktree creation failed.");
      yield* release;
      const moved = yield* workspace.moveWorkspace({ threadId, target });
      assert.equal((yield* shellOf(sideId))?.projectId, SCRATCH_PROJECT_ID);
      assert.deepEqual(moved, { projectId: newProjectId, cwd: destination });
      const shell = yield* shellOf(threadId);
      assert.equal(shell?.id, threadId);
      assert.equal(shell?.projectId, newProjectId);
      assert.isNull(shell?.worktreePath);
      const saved = (yield* tasks.list()).tasks.find((candidate) => candidate.id === task.id);
      assert.equal(saved?.threadId, threadId);
      assert.equal(saved?.projectId, newProjectId);

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("move-thread-send"),
        threadId,
        messageId: MessageId.make("move-thread-send"),
        text: "Continue in the destination.",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(projection.checkpointScopes.at(-1)?.cwd, destination);

      const error = yield* workspace.moveWorkspace({ threadId, target }).pipe(Effect.flip);
      assert.match(error.message, /Finish or stop/);
    }).pipe(Effect.scoped),
  );

  it.effect.each(["completed", "interrupted"] as const)("repairs after %s capture", (status) =>
    Effect.gen(function* () {
      const workspace = yield* ThreadWorkspaceService.ThreadWorkspaceService;
      const projects = yield* ProjectService.ProjectService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const fileSystem = yield* FileSystem.FileSystem;
      const missing = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-repair-missing-" });
      const replacement = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-repair-replacement-",
      });
      const prefix = `repair-${status}`;
      const projectId = ProjectId.make(`${prefix}-project`);
      yield* projects.create({
        commandId: CommandId.make(`${prefix}-project-create`),
        projectId,
        title: "Repair",
        workspaceRoot: missing,
      });
      const createThread = (suffix: string) =>
        orchestrator
          .dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`${prefix}-${suffix}-create`),
            threadId: ThreadId.make(`${prefix}-${suffix}`),
            projectId,
            title: suffix,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          })
          .pipe(Effect.as(ThreadId.make(`${prefix}-${suffix}`)));
      const failed = yield* createThread("failed");
      const idle = yield* createThread("idle");
      const providerSessionId = ProviderSessionId.make(`${prefix}-session`);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`${prefix}-send`),
        threadId: idle,
        messageId: MessageId.make(`${prefix}-send`),
        text: "Finish this turn.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      if (status === "completed") {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`${prefix}-queue`),
          threadId: idle,
          messageId: MessageId.make(`${prefix}-queue`),
          text: "Cancel this follow-up before it starts.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
      }
      const { runs, checkpointScopes } = yield* orchestrator.getThreadProjection(idle);
      const run = runs[0]!;
      const scopeId = checkpointScopes[0]!.id;
      const captureEffectId = `effect:checkpoint.capture:${run.id}`;
      const now = yield* DateTime.now;
      yield* outbox.cancelUnsettled({
        threadId: idle,
        effectTypes: ["provider-turn.start"],
        reason: "provider completion supplied by fixture",
      });
      yield* eventSink.writeWithEffects({
        commandId: CommandId.make(`${prefix}-session-seed`),
        events: [
          {
            id: EventId.make(`${prefix}-run-ended`),
            type: "run.updated",
            threadId: idle,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status, startedAt: now, completedAt: now },
          },
          {
            id: EventId.make(`${prefix}-session-attached`),
            type: "provider-session.attached",
            threadId: idle,
            driver,
            occurredAt: now,
            payload: {
              id: providerSessionId,
              driver,
              providerInstanceId: modelSelection.instanceId,
              status: "ready",
              cwd: missing,
              model: modelSelection.model,
              capabilities: CodexProviderCapabilities,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
          },
        ],
        effects: [
          {
            id: captureEffectId,
            commandId: CommandId.make(`${prefix}-capture`),
            threadId: idle,
            request: { type: "checkpoint.capture", runId: run.id, scopeId },
          },
        ],
      });
      if (status === "completed") {
        const queued = runs.find((candidate) => candidate.status === "queued")!;
        assert.isAbove(queued.ordinal, run.ordinal);
        assert.isNull(queued.startedAt);
        yield* orchestrator.dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make(`${prefix}-cancel`),
          threadId: idle,
          runId: queued.id,
        });
      }
      yield* fileSystem.remove(missing, { recursive: true });

      const target = { type: "project-directory", path: replacement } as const;
      const root = projects.getById(projectId).pipe(Effect.map(Option.getOrThrow));
      const session = orchestrator
        .getThreadProjection(idle)
        .pipe(
          Effect.map(({ providerSessions }) =>
            providerSessions.find(({ id }) => id === providerSessionId),
          ),
        );
      const assertBlocked = Effect.fn(function* (threadId: ThreadId) {
        const result = yield* workspace.moveWorkspace({ threadId, target }).pipe(Effect.result);
        assert.equal((yield* root).workspaceRoot, missing);
        const error = Option.getOrThrow(Result.getFailure(result));
        assert.match(error.message, /saving a checkpoint/);
      });
      yield* assertBlocked(failed);
      yield* assertBlocked(idle);
      assert.equal((yield* session)?.status, "ready");

      if (status === "interrupted") {
        yield* orchestrator.dispatch({
          type: "thread.archive",
          commandId: CommandId.make(`${prefix}-archive`),
          threadId: idle,
        });
        yield* assertBlocked(failed);
      }
      assert.deepEqual(
        yield* outbox.cancelUnsettled({
          threadId: idle,
          effectTypes: ["checkpoint.capture"],
          reason: "checkpoint capture settled by fixture",
        }),
        [captureEffectId],
      );

      assert.deepEqual(yield* workspace.moveWorkspace({ threadId: failed, target }), {
        projectId,
        cwd: replacement,
      });
      assert.equal((yield* root).workspaceRoot, replacement);
      assert.isUndefined(yield* session);
    }).pipe(Effect.scoped),
  );
});

it.layer(Layer.fresh(layerSharedApplicationDataPlaneTest))("PR link events", (it) => {
  it.effect("persists only the changed PR link and replays it without losing other links", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const maintenance = yield* ProjectionReplay.ProjectionReplay;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("compact-pr-sync");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("compact-pr-create"),
        threadId,
        projectId: ProjectId.make("compact-pr-project"),
        title: "PR sync",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const key = { host: "github.com", repository: "pingdotgg/t3code" };
      const repositoryWebUrl = "https://github.com/pingdotgg/t3code/pull/2";
      for (const number of [1, 2]) {
        yield* orchestrator.dispatch({
          type: "thread.pull-request.link",
          commandId: CommandId.make(`compact-pr-link-${number}`),
          threadId,
          ...key,
          number,
          url: `https://github.com/pingdotgg/t3code/pull/${number}`,
          source: "manual",
          ...(number === 2 ? { repositoryWebUrl } : {}),
        });
      }
      const watchedLink = {
        url: "https://github.com/pingdotgg/t3code/pull/3",
        repositoryWebUrl: "https://github.com/pingdotgg/t3code/pull/3",
        source: "manual" as const,
      };
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("compact-pr-watch-new"),
        threadId,
        ...key,
        number: 3,
        watching: true,
        link: watchedLink,
      });
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("compact-pr-watch-existing"),
        threadId,
        ...key,
        number: 2,
        watching: true,
      });
      const before = yield* orchestrator.getThreadShell(threadId);
      yield* orchestrator.dispatch({
        type: "thread.pull-request-link.sync",
        commandId: CommandId.make("compact-pr-sync"),
        threadId,
        ...key,
        number: 2,
        snapshot: {
          state: "open",
          title: "Updated PR",
          headBranch: "feature/pr",
          baseBranch: "main",
          isDraft: false,
          updatedAt: null,
          syncedAt: "2026-10-13T12:00:00.000Z",
        },
        stack: {
          kind: "native",
          id: "updated",
          number: 2,
          url: "https://github.com/pingdotgg/t3code/pull/2",
          base: "main",
          layers: [],
        },
      });
      const rows = yield* sql<{ event_type: string; payload_json: string }>`
        SELECT event_type, payload_json FROM orchestration_events
        WHERE command_id = ${"compact-pr-sync"}
      `;
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.event_type, "thread.pull-request-link-updated");
      const payload = JSON.parse(rows[0]!.payload_json);
      assert.equal(payload.number, 2);
      assert.isUndefined(payload.pullRequests);
      const after = yield* orchestrator.getThreadShell(threadId);
      assert.equal(after?.pullRequests?.length, 3);
      assert.deepEqual(after?.pullRequests?.[0], before?.pullRequests?.[0]);
      assert.deepEqual(after?.pullRequests?.[2], before?.pullRequests?.[2]);
      assert.equal(after?.pullRequests?.[1]?.stack?.id, "updated");
      assert.propertyVal(after?.pullRequests?.[1], "repositoryWebUrl", repositoryWebUrl);
      assert.deepInclude(after?.pullRequests?.[2], watchedLink);
      assert.isTrue((yield* maintenance.rebuild).valid);
      assert.deepEqual(
        (yield* orchestrator.getThreadShell(threadId))?.pullRequests,
        after?.pullRequests,
      );

      // Unlinking any PR leaves a lean tombstone (no snapshot or stack) so discovery does not
      // bring it back.
      yield* orchestrator.dispatch({
        type: "thread.pull-request.unlink",
        commandId: CommandId.make("compact-pr-unlink-1"),
        threadId,
        ...key,
        number: 1,
      });
      yield* orchestrator.dispatch({
        type: "thread.pull-request.unlink",
        commandId: CommandId.make("compact-pr-unlink-2"),
        threadId,
        ...key,
        number: 2,
      });
      const afterUnlink = yield* orchestrator.getThreadShell(threadId);
      const unlinked1 = afterUnlink?.pullRequests?.find((link) => link.number === 1);
      const unlinked2 = afterUnlink?.pullRequests?.find((link) => link.number === 2);
      assert.equal(unlinked1?.source, "stack-dismissed");
      assert.equal(unlinked1?.snapshot, null);
      assert.equal(unlinked1?.stack, null);
      assert.equal(unlinked2?.source, "stack-dismissed");
      assert.equal(unlinked2?.snapshot, null);
      assert.equal(unlinked2?.stack, null);
      assert.isUndefined(unlinked2?.watch);
      assert.isDefined(unlinked2?.endedWatch);
      assert.isTrue((yield* maintenance.rebuild).valid);
    }),
  );

  it.effect("links a dismissed stack layer anew when the user restores it", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("restore-pr-link");
      const key = { host: "github.com", repository: "pingdotgg/t3code", number: 7 };
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("restore-pr-create"),
        threadId,
        projectId: ProjectId.make("restore-pr-project"),
        title: "Restore PR link",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const link = (commandId: string, source: "stack" | "manual") =>
        orchestrator.dispatch({
          type: "thread.pull-request.link",
          commandId: CommandId.make(commandId),
          threadId,
          ...key,
          url: "https://github.com/pingdotgg/t3code/pull/7",
          source,
        });
      const linkOf = Effect.map(orchestrator.getThreadShell(threadId), (shell) =>
        shell?.pullRequests?.find((entry) => entry.number === key.number),
      );
      yield* link("restore-pr-stack", "stack");
      const stacked = yield* linkOf;
      yield* TestClock.adjust("1 hour");
      yield* orchestrator.dispatch({
        type: "thread.pull-request.unlink",
        commandId: CommandId.make("restore-pr-unlink"),
        threadId,
        ...key,
      });
      assert.equal((yield* linkOf)?.source, "stack-dismissed");
      yield* link("restore-pr-manual", "manual");
      const restored = yield* linkOf;
      assert.equal(restored?.source, "manual");
      assert.isAbove(Date.parse(restored!.linkedAt), Date.parse(stacked!.linkedAt));
    }),
  );

  it.effect("records stoppedAt only on PR watches active when thread.stop runs", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("stop-pr-watch");
      const key = { host: "github.com", repository: "pingdotgg/t3code" };
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("stop-pr-create"),
        threadId,
        projectId: ProjectId.make("stop-pr-project"),
        title: "Stop PR watch",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      for (const number of [1, 2]) {
        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make(`stop-pr-watch-${number}`),
          threadId,
          ...key,
          number,
          watching: true,
          link: { url: `https://github.com/pingdotgg/t3code/pull/${number}`, source: "agent" },
        });
      }
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("stop-pr-unwatch-1"),
        threadId,
        ...key,
        number: 1,
        watching: false,
      });
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("stop-pr-stop"),
        threadId,
      });
      const stopped = yield* orchestrator.getThreadShell(threadId);
      const pr1 = stopped?.pullRequests?.find((link) => link.number === 1);
      const pr2 = stopped?.pullRequests?.find((link) => link.number === 2);
      assert.isUndefined(pr1?.watch);
      assert.isUndefined(pr1?.endedWatch?.stoppedAt);
      assert.isUndefined(pr2?.watch);
      assert.isDefined(pr2?.endedWatch?.stoppedAt);

      // Re-watching and explicitly unwatching clears the Stop stamp.
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("stop-pr-rewatch-2"),
        threadId,
        ...key,
        number: 2,
        watching: true,
      });
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("stop-pr-unwatch-2"),
        threadId,
        ...key,
        number: 2,
        watching: false,
      });
      const unwatched = yield* orchestrator.getThreadShell(threadId);
      assert.isUndefined(
        unwatched?.pullRequests?.find((link) => link.number === 2)?.endedWatch?.stoppedAt,
      );
    }),
  );
});

it.layer(layerSharedApplicationDataPlaneTest)("shared application data plane", (it) => {
  it.effect("orders retained project transactions and V2 thread transactions in one source", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const applicationEvents = yield* OrchestrationEventStore.OrchestrationEventStore;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("runtime-layer-shared-project");
      const threadId = ThreadId.make("runtime-layer-shared-thread");
      const projectInput = {
        commandId: CommandId.make("runtime-layer-shared-project-create"),
        projectId,
        title: "Shared application source",
        workspaceRoot: "/tmp/runtime-layer-shared-project",
      };

      const created = yield* projects.create(projectInput);
      const retried = yield* projects.create(projectInput);
      assert.deepEqual(retried, created);

      const delivered = yield* Queue.unbounded<ApplicationStoredEvent>();
      yield* applicationEvents.streamApplicationEvents().pipe(
        Stream.take(2),
        Stream.runForEach((event) => Queue.offer(delivered, event)),
        Effect.forkScoped,
      );

      const projectEvent = yield* Queue.take(delivered);
      assert.isTrue("aggregateKind" in projectEvent && projectEvent.aggregateId === projectId);

      const threadResult = yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-shared-thread-create"),
        threadId,
        projectId,
        title: "Shared thread",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const threadEvent = yield* Queue.take(delivered);

      assert.equal(threadEvent.sequence, threadResult.sequence);
      assert.isAbove(threadEvent.sequence, projectEvent.sequence);
      assert.isTrue("aggregateKind" in projectEvent);
      assert.isTrue("event" in threadEvent);
      assert.equal((yield* projects.getById(projectId))._tag, "Some");

      const retainedReceipts = yield* sql<{
        readonly aggregate_kind: string;
        readonly aggregate_id: string;
      }>`
        SELECT aggregate_kind, aggregate_id
        FROM orchestration_command_receipts
        ORDER BY result_sequence ASC
      `;
      assert.deepEqual(retainedReceipts, [
        { aggregate_kind: "project", aggregate_id: projectId },
        { aggregate_kind: "thread", aggregate_id: threadId },
      ]);

      const retiredWrites = yield* sql<{ readonly count: number }>`
        SELECT
          (SELECT COUNT(*) FROM orchestration_v2_events) +
          (SELECT COUNT(*) FROM orchestration_v2_command_receipts) AS count
      `;
      assert.equal(retiredWrites[0]?.count, 0);
    }),
  );
});

it.layer(layerTest)("usage-limit recovery", (it) => {
  it.effect("tells a seat move the server made from one the user picked", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("moved-by-server");
      const projectId = ProjectId.make("moved-by-server:project");
      const now = yield* DateTime.now;
      yield* seedProject({
        projectId,
        title: "Moved project",
        workspaceRoot: process.cwd(),
        defaultModelSelection: modelSelection,
        createdAt: DateTime.formatIso(now),
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("moved-by-server:create"),
        threadId,
        projectId,
        title: "Moved thread",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("moved-by-server:start"),
        threadId,
        messageId: MessageId.make("moved-by-server:start"),
        text: "Start work.",
        attachments: [],
        dispatchMode: { type: "defer_start" },
        createdBy: "user",
        creationSource: "web",
      });
      const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      const runId = run.id;
      // The run failed on its seat, so the thread may move.
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("moved-by-server:failed"),
            type: "run.updated",
            threadId,
            occurredAt: now,
            payload: { ...run, status: "failed", completedAt: now },
          },
        ],
      });
      const movedByServer = Effect.map(
        projections.getSeatMoveContext({ threadId, runId, now }),
        (context) => context?.movedByServer,
      );
      const alternate = { ...modelSelection, instanceId: alternateInstanceId };
      for (const prefix of [
        ProjectionStore.SEAT_MOVE_COMMAND_PREFIX,
        ProjectionStore.LIMIT_CHAIN_COMMAND_PREFIX,
        ProjectionStore.SEAT_FAILURE_COMMAND_PREFIX,
      ]) {
        const [from, to] =
          (yield* orchestrator.getThreadProjection(threadId)).thread.providerInstanceId ===
          modelSelection.instanceId
            ? [modelSelection, alternate]
            : [alternate, modelSelection];
        yield* orchestrator.dispatch({
          type: "provider.switch",
          commandId: CommandId.make(`${prefix}moved-by-server:${to.instanceId}`),
          threadId,
          modelSelection: to,
          expectedModelSelection: from,
        });
        assert.isTrue(yield* movedByServer, prefix);
      }
      // Three switches leave the thread on the alternate seat.
      yield* orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make("moved-by-server:user-pick"),
        threadId,
        modelSelection,
      });
      assert.isFalse(yield* movedByServer);
    }),
  );

  // account_verification: a stored permission failure carrying the seat's verification code.
  it.effect.each([
    "interrupted",
    "usage_limit",
    "seat_unavailable",
    "account_verification",
  ] as const)("manually resumes an %s run ahead of its queued message only once", (reason) =>
    Effect.gen(function* () {
      const seatFailure = reason === "seat_unavailable" || reason === "account_verification";
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const events = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make(`manual-resume:${reason}`);
      const projectId = ProjectId.make(`manual-resume:project:${reason}`);
      const now = yield* DateTime.now;
      const createdAt = DateTime.formatIso(now);
      yield* seedProject({
        projectId,
        title: "Resume project",
        workspaceRoot: process.cwd(),
        defaultModelSelection: modelSelection,
        createdAt,
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`manual-resume:create:${reason}`),
        threadId,
        projectId,
        title: "Interrupted thread",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`manual-resume:start:${reason}`),
        threadId,
        messageId: MessageId.make(`manual-resume:start:${reason}`),
        text: "Start work.",
        attachments: [],
        dispatchMode: { type: "defer_start" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`manual-resume:queue:${reason}`),
        threadId,
        messageId: MessageId.make(`manual-resume:queue:${reason}`),
        text: "Follow up.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const [source, queued] = (yield* orchestrator.getThreadProjection(threadId)).runs as [
        OrchestrationV2Run,
        OrchestrationV2Run,
      ];
      // Hold the queue like user Stop so the terminal worker cannot start it before explicit resume.
      yield* events.write({
        events: [
          {
            id: EventId.make(`manual-resume:hold:${reason}`),
            type: "run.updated",
            threadId,
            occurredAt: now,
            payload: { ...queued, queueHeld: true },
          },
          {
            id: EventId.make(`manual-resume:stop:${reason}`),
            type: "run.updated",
            threadId,
            occurredAt: now,
            payload: {
              ...source,
              status: reason === "interrupted" ? "interrupted" : "failed",
              completedAt: now,
            },
          },
        ],
      });
      let scheduledResume: ReturnType<typeof limitRecoveryCommand> = null;
      if (reason !== "interrupted") {
        const resetAt = DateTime.formatIso(DateTime.add(now, { minutes: 1 }));
        yield* events.write({
          events: [
            {
              id: EventId.make(`manual-resume:error:${reason}`),
              type: "turn-item.updated",
              threadId,
              occurredAt: now,
              payload: {
                id: TurnItemId.make(`manual-resume:error:${reason}`),
                type: "error",
                threadId,
                runId: source.id,
                nodeId: source.rootNodeId,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 2,
                status: "failed",
                title: "Usage limit reached",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                failure: {
                  class: reason === "account_verification" ? "permission_error" : reason,
                  message: "Plan limit reached.",
                  code:
                    reason === "account_verification"
                      ? "VALIDATION_REQUIRED"
                      : "usageLimitExceeded",
                  retryable: null,
                  resetAt: reason === "usage_limit" ? resetAt : null,
                },
              },
            },
          ],
        });
        if (reason === "usage_limit") {
          const shell = (yield* orchestrator.getShellSnapshot()).threads.find(
            (thread) => thread.id === threadId,
          )!;
          yield* orchestrator.dispatch(
            limitRecoveryCommand(shell, true, DateTime.toEpochMillis(now))!,
          );
          const armed = (yield* orchestrator.getShellSnapshot()).threads.find(
            (thread) => thread.id === threadId,
          )!;
          scheduledResume = limitRecoveryCommand(armed, true, Date.parse(resetAt));
          assert.isNotNull(scheduledResume);
        }
      }
      const resume = (suffix: string) => ({
        type: "message.dispatch" as const,
        commandId: CommandId.make(`manual-resume:${suffix}:${reason}`),
        threadId,
        messageId: MessageId.make(`manual-resume:${suffix}:${reason}`),
        manualContinuationOfRunId: source.id,
        text: "Continue where you left off.",
        attachments: [],
        dispatchMode: { type: "start_immediately" as const },
        ...(seatFailure
          ? { createdBy: "agent" as const, creationSource: "server" as const }
          : { createdBy: "user" as const, creationSource: "web" as const }),
      });
      if (seatFailure) {
        assert.equal(
          (yield* orchestrator.dispatch(resume("unchanged")).pipe(Effect.exit))._tag,
          "Failure",
        );
        yield* orchestrator.dispatch({
          type: "provider.switch",
          threadId,
          commandId: CommandId.make(`manual-resume:replace-seat:${reason}`),
          modelSelection: { ...modelSelection, instanceId: alternateInstanceId },
          expectedModelSelection: modelSelection,
        });
      }
      yield* orchestrator.dispatch(resume("first"));
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.lengthOf(after.runs, 3);
      assert.equal(after.runs[1]?.status, "queued");
      assert.equal(after.runs[2]?.status, "starting");
      assert.equal(after.runs[2]?.manualContinuationOfRunId, source.id);
      const resumeMessage = after.messages.find(
        (message) => message.id === resume("first").messageId,
      );
      assert.equal(resumeMessage?.text, "");
      assert.equal(resumeMessage?.notification?.summary, "Resumed thread");
      assert.isFalse(
        after.turnItems.some(
          (item) => item.runId === after.runs[2]?.id && item.type === "user_message",
        ),
      );
      assert.equal(
        (yield* orchestrator.dispatch(resume("second")).pipe(Effect.exit))._tag,
        "Failure",
      );
      if (scheduledResume !== null) {
        yield* TestClock.adjust("1 minute");
        yield* orchestrator.dispatch(scheduledResume);
      }
      assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 3);
    }),
  );

  it.effect.each([
    "resume",
    "failed-read",
    "archive",
    "stop",
    "manual-snooze",
    "auto-settle",
    "auto-settle-disabled",
    "work-started-before-arm",
    "deleted-before-arm",
  ] as const)("guards a scheduled usage-limit continuation against %s", (scenario) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const events = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make(`recovery:${scenario}`);
      const projectId = ProjectId.make(`recovery:project:${scenario}`);
      const delegated = scenario === "auto-settle" || scenario === "auto-settle-disabled";
      yield* seedProject({
        projectId,
        title: "Recovery project",
        workspaceRoot: process.cwd(),
        defaultModelSelection: modelSelection,
        createdAt: DateTime.formatIso(yield* DateTime.now),
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`recovery:create:${scenario}`),
        threadId,
        projectId,
        title: "Limited thread",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`recovery:message:${scenario}`),
        threadId,
        messageId: MessageId.make(`recovery:message:${scenario}`),
        text: "Work on this.",
        attachments: [],
        dispatchMode: { type: "defer_start" },
        createdBy: delegated ? "agent" : "user",
        creationSource: "web",
      });
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const run = projection.runs[0]!;
      const now = yield* DateTime.now;
      const resetAt = DateTime.formatIso(DateTime.add(now, { minutes: 1 }));
      yield* events.write({
        commandId: CommandId.make(`recovery:failure:${scenario}`),
        events: [
          {
            id: EventId.make(`recovery:run:${scenario}`),
            type: "run.updated",
            threadId,
            occurredAt: now,
            payload: { ...run, status: "failed", completedAt: now },
          },
          {
            id: EventId.make(`recovery:error:${scenario}`),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make(`recovery:error:${scenario}`),
              type: "error",
              threadId,
              runId: run.id,
              nodeId: run.rootNodeId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 2,
              status: "failed",
              title: "Usage limit reached",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              failure: {
                class: "usage_limit",
                message: "Plan limit reached.",
                code: "usageLimitExceeded",
                retryable: null,
                resetAt,
              },
            },
          },
        ],
      });
      if (delegated) {
        const settings = yield* ServerSettings.ServerSettingsService;
        yield* settings.updateSettings({ autoResumeLimitedThreads: scenario === "auto-settle" });
        yield* Effect.addFinalizer(() =>
          settings.updateSettings({ autoResumeLimitedThreads: false }).pipe(Effect.ignore),
        );
        const parentThreadId = ThreadId.make(`recovery:parent:${scenario}`);
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`recovery:create-parent:${scenario}`),
          threadId: parentThreadId,
          projectId,
          title: "Delegating parent",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        yield* events.write({
          events: [
            {
              id: EventId.make(`recovery:lineage:${scenario}`),
              type: "thread.metadata-updated",
              threadId,
              occurredAt: now,
              payload: {
                ...projection.thread,
                lineage: {
                  parentThreadId,
                  rootThreadId: parentThreadId,
                  relationshipToParent: "subagent",
                },
              },
            },
          ],
        });
        const result = yield* orchestrator
          .dispatch({
            type: "thread.auto-settle",
            commandId: CommandId.make(`recovery:settle-before-arm:${scenario}`),
            threadId,
            snapshotAt: now,
          })
          .pipe(Effect.exit);
        assert.equal(result._tag, scenario === "auto-settle" ? "Failure" : "Success");
        const current = (yield* orchestrator.getThreadProjection(threadId)).thread;
        assert.equal(current.settledOverride, scenario === "auto-settle" ? null : "settled");
        if (scenario === "auto-settle-disabled") return;
      }
      const shell = (yield* orchestrator.getShellSnapshot()).threads.find(
        (thread) => thread.id === threadId,
      )!;
      const arm = limitRecoveryCommand(shell, true, DateTime.toEpochMillis(now), false);
      assert(arm?.type === "thread.metadata.update" && arm.limitRecovery != null);
      const automaticArm = {
        commandId: arm.commandId,
        threadId,
        limitRecovery: arm.limitRecovery,
      };
      if (scenario === "deleted-before-arm") {
        // state:svc.concurrency=alone,out-of-order
        // Deleting a thread can commit after the sweep read it as a candidate.
        const before = (yield* orchestrator.getThreadProjection(threadId)).thread.limitRecovery;
        yield* orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make(`recovery:delete-before-arm:${scenario}`),
          threadId,
        });
        yield* orchestrator.autoArmLimitRecovery(automaticArm);
        const after = (yield* orchestrator.getThreadProjection(threadId)).thread;
        assert.isNotNull(after.deletedAt);
        assert.deepEqual(after.limitRecovery, before);
        return;
      }
      if (scenario === "work-started-before-arm") {
        // A seat move starts the next run after the sweep read the limited one.
        const before = (yield* orchestrator.getThreadProjection(threadId)).thread.limitRecovery;
        yield* events.write({
          events: [
            {
              id: EventId.make(`recovery:next-run:${scenario}`),
              type: "run.updated",
              threadId,
              runId: RunId.make(`${run.id}:next`),
              occurredAt: now,
              payload: {
                ...run,
                id: RunId.make(`${run.id}:next`),
                ordinal: run.ordinal + 1,
                status: "running",
                startedAt: now,
                completedAt: null,
              },
            },
          ],
        });
        yield* orchestrator.autoArmLimitRecovery(automaticArm);
        assert.deepEqual(
          (yield* orchestrator.getThreadProjection(threadId)).thread.limitRecovery,
          before,
        );
        return;
      }
      yield* orchestrator.autoArmLimitRecovery(automaticArm);
      let armedShell = (yield* orchestrator.getShellSnapshot()).threads.find(
        (thread) => thread.id === threadId,
      )!;
      if (delegated) {
        assert.equal(DateTime.toEpochMillis(armedShell.updatedAt), DateTime.toEpochMillis(now));
        const error = yield* orchestrator
          .dispatch({
            type: "thread.auto-settle",
            commandId: CommandId.make(`recovery:settle-after-arm:${scenario}`),
            threadId,
            snapshotAt: now,
          })
          .pipe(Effect.flip);
        assert(error._tag === "OrchestratorDispatchError");
        assert.equal(error.cause, "The delegated thread is waiting for usage-limit recovery.");
        assert.isTrue(
          (yield* orchestrator.getThreadProjection(threadId)).thread.limitRecovery?.autoResume,
        );
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`recovery:clear:${scenario}`),
          threadId,
          limitRecovery: null,
        });
        yield* orchestrator.autoArmLimitRecovery(automaticArm);
        const restored = (yield* orchestrator.getThreadProjection(threadId)).thread.limitRecovery;
        assert.deepInclude(restored, { runId: run.id, autoResume: true });
        assert.notEqual(restored?.requestId, arm.commandId);
        yield* orchestrator.autoArmLimitRecovery(automaticArm);
        assert.equal(
          (yield* orchestrator.getThreadProjection(threadId)).thread.limitRecovery?.requestId,
          restored?.requestId,
        );
        armedShell = (yield* orchestrator.getShellSnapshot()).threads.find(
          (thread) => thread.id === threadId,
        )!;
      }
      if (scenario === "manual-snooze") {
        yield* orchestrator.dispatch({
          type: "thread.snooze",
          commandId: CommandId.make(`recovery:manual-snooze:${scenario}`),
          threadId,
          snoozedUntil: resetAt,
          snoozeReason: "test: snooze",
        });
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`recovery:manual-cancel:${scenario}`),
          threadId,
          limitRecovery: { runId: run.id, resetAt, autoResume: false, snooze: false },
        });
        assert.equal(
          DateTime.toEpochMillis(
            (yield* orchestrator.getThreadProjection(threadId)).thread.snoozedUntil!,
          ),
          Date.parse(resetAt),
        );
      }
      yield* TestClock.adjust("1 minute");
      const resume = limitRecoveryCommand(
        armedShell,
        true,
        DateTime.toEpochMillis(yield* DateTime.now),
      );
      assert.isNotNull(resume);
      if (scenario === "archive") {
        yield* orchestrator.dispatch({
          type: "thread.archive",
          commandId: CommandId.make(`recovery:archive:${scenario}`),
          threadId,
        });
      }
      if (scenario === "stop") {
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make(`recovery:stop:${scenario}`),
          threadId,
        });
      }
      if (scenario === "failed-read") {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE projection_projects SET scripts_json = '{}' WHERE project_id = ${projectId}`;
        yield* orchestrator.dispatch(resume!).pipe(Effect.flip);
        yield* sql`UPDATE projection_projects SET scripts_json = '[]' WHERE project_id = ${projectId}`;
      }
      const before = yield* orchestrator.getThreadProjection(threadId);
      yield* orchestrator.dispatch(resume!);
      yield* orchestrator.dispatch(resume!);
      const after = yield* orchestrator.getThreadProjection(threadId);
      const resumes =
        scenario === "resume" || scenario === "failed-read" || scenario === "auto-settle";
      assert.lengthOf(after.runs, before.runs.length + (resumes ? 1 : 0));
      if (resumes) {
        assert.equal(after.runs.at(-1)?.status, "starting");
      }
    }),
  );

  it.effect.each([
    { name: "no-reset", key: "none", reset: "none", autoResume: true, manualSnooze: false },
    {
      name: "expired-reset",
      key: "expired",
      reset: "expired",
      autoResume: true,
      manualSnooze: false,
    },
    // Global auto-resume off: the per-thread resume of the first limit carries over.
    {
      name: "no-reset under a per-thread resume",
      key: "thread",
      reset: "none",
      autoResume: false,
      manualSnooze: false,
    },
    // Snooze-on-limit on, and the user snoozes longer after the sweep picked the thread.
    {
      name: "expired-reset past a later manual snooze",
      key: "snoozed",
      reset: "expired",
      autoResume: true,
      manualSnooze: true,
    },
  ] as const)("retries a usage-limit continuation the provider refuses with $name", (row) =>
    Effect.gen(function* () {
      const scenario = row.key;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const events = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make(`refused-resume:${scenario}`);
      const projectId = ProjectId.make(`refused-resume:project:${scenario}`);
      yield* seedProject({
        projectId,
        title: "Refused resume project",
        workspaceRoot: process.cwd(),
        defaultModelSelection: modelSelection,
        createdAt: DateTime.formatIso(yield* DateTime.now),
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`refused-resume:create:${scenario}`),
        threadId,
        projectId,
        title: "Limited thread",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`refused-resume:message:${scenario}`),
        threadId,
        messageId: MessageId.make(`refused-resume:message:${scenario}`),
        text: "Work on this.",
        attachments: [],
        dispatchMode: { type: "defer_start" },
        createdBy: "user",
        creationSource: "web",
      });
      const failRun = (run: OrchestrationV2Run, resetAt: string | null) =>
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          yield* events.write({
            events: [
              {
                id: EventId.make(`refused-resume:run:${run.id}`),
                type: "run.updated",
                threadId,
                runId: run.id,
                occurredAt: now,
                payload: { ...run, status: "failed", startedAt: now, completedAt: now },
              },
              {
                id: EventId.make(`refused-resume:error:${run.id}`),
                type: "turn-item.updated",
                threadId,
                occurredAt: now,
                payload: {
                  id: TurnItemId.make(`refused-resume:error:${run.id}`),
                  type: "error",
                  threadId,
                  runId: run.id,
                  nodeId: run.rootNodeId,
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 2,
                  status: "failed",
                  title: "Usage limit reached",
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                  failure: {
                    class: "usage_limit",
                    message: "Plan limit reached.",
                    code: "usageLimitExceeded",
                    retryable: null,
                    resetAt,
                  },
                },
              },
            ],
          });
        });
      const candidate = (autoResume: boolean) =>
        Effect.gen(function* () {
          return (yield* projections.getLimitRecoveryCandidates({
            now: yield* DateTime.now,
            autoResume,
            snooze: row.manualSnooze,
          })).find((thread) => thread.id === threadId);
        });
      // One recovery worker sweep at the current test time; `beforeAct` commits after selection.
      const sweep = (
        beforeAct: Effect.Effect<void, Orchestrator.OrchestratorV2Error> = Effect.void,
      ) =>
        Effect.gen(function* () {
          const now = DateTime.toEpochMillis(yield* DateTime.now);
          const thread = yield* candidate(row.autoResume);
          const command =
            thread === undefined
              ? null
              : limitRecoveryCommand(thread, row.autoResume, now, row.manualSnooze);
          yield* beforeAct;
          if (command?.type === "thread.metadata.update" && command.limitRecovery != null) {
            yield* orchestrator.autoArmLimitRecovery({
              commandId: command.commandId,
              threadId,
              limitRecovery: command.limitRecovery,
            });
          } else if (command !== null) {
            yield* orchestrator.dispatch(command);
          }
        });
      const continuationOf = (runId: RunId) =>
        orchestrator
          .getThreadProjection(threadId)
          .pipe(
            Effect.map((projection) =>
              projection.runs.find((run) => run.usageLimitContinuationOfRunId === runId),
            ),
          );
      const advanceTo = (atMs: number) =>
        Effect.gen(function* () {
          yield* TestClock.adjust(`${atMs - DateTime.toEpochMillis(yield* DateTime.now)} millis`);
        });
      // Nothing continues `runId` one tick before `atMs`; a sweep at `atMs` does.
      const continuesAt = (runId: RunId, atMs: number) =>
        Effect.gen(function* () {
          yield* advanceTo(atMs - 1);
          yield* sweep();
          assert.isUndefined(yield* continuationOf(runId), "retried before its deadline");
          yield* advanceTo(atMs);
          yield* sweep();
          const continuation = yield* continuationOf(runId);
          assert.isDefined(continuation, "not retried at its deadline");
          return continuation!;
        });

      const source = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      const resetAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 1 }));
      yield* failRun(source, resetAt);
      if (!row.autoResume) {
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`refused-resume:resume-at-reset:${scenario}`),
          threadId,
          limitRecovery: { runId: source.id, resetAt, autoResume: true },
        });
      }
      yield* sweep();
      let refused = yield* continuesAt(source.id, Date.parse(resetAt));

      // Three refusals in a row retry after 2, 5 and 15 minutes; the fourth gives up.
      for (const minutes of [2, 5, 15, null]) {
        yield* TestClock.adjust("6 seconds");
        // Codex reports no reset; a probe can report the window that just expired.
        yield* failRun(refused, row.reset === "none" ? null : resetAt);
        let retryAt = DateTime.toEpochMillis(yield* DateTime.now) + (minutes ?? 0) * 60_000;
        if (row.manualSnooze && minutes === 2) {
          const snoozedUntil = retryAt + 60 * 60_000;
          yield* sweep(
            orchestrator
              .dispatch({
                type: "thread.snooze",
                commandId: CommandId.make(`refused-resume:manual-snooze:${scenario}`),
                threadId,
                snoozedUntil: DateTime.formatIso(DateTime.makeUnsafe(snoozedUntil)),
                snoozeReason: "test: snooze",
              })
              .pipe(Effect.asVoid),
          );
          const { thread } = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(thread.limitRecovery?.runId, refused.id);
          assert.equal(DateTime.toEpochMillis(thread.snoozedUntil!), snoozedUntil);
          yield* advanceTo(retryAt);
          yield* sweep();
          assert.isUndefined(yield* continuationOf(refused.id), "retried during a manual snooze");
          retryAt = snoozedUntil;
        } else {
          yield* sweep();
        }
        if (minutes === null) {
          assert.notStrictEqual(
            (yield* orchestrator.getThreadProjection(threadId)).thread.limitRecovery?.runId,
            refused.id,
          );
          yield* TestClock.adjust("20 minutes");
          assert.isUndefined(yield* candidate(true), "a gave-up thread stays a candidate");
          assert.isUndefined(yield* candidate(false), "a gave-up thread stays a candidate");
          yield* sweep();
          assert.isUndefined(yield* continuationOf(refused.id));
        } else {
          refused = yield* continuesAt(refused.id, retryAt);
        }
      }
    }),
  );
});

const queueResumeDisabledInstanceProjectId = ProjectId.make(
  "project:queue-resume-disabled-instance",
);

const layerQueueResumeDisabledInstanceTest = Layer.mergeAll(
  RuntimeLayer.layer,
  RuntimeLayer.layerEventSink,
  ProjectStore.layer,
  ProjectionStore.layer,
  EffectOutbox.layer,
  ThreadCommandExecutor.layer,
).pipe(
  Layer.provide(layerGitWorkflowTest),
  Layer.provide(layerProjectServiceTest),
  Layer.provide(McpSessionRegistryTestkit.layer),
  Layer.provide(McpProviderSessions.layer),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(layerCheckpointStoreTest),
  Layer.provide(layerServerConfig),
  Layer.provide(
    ServerSettings.layerTest({
      providerInstances: {
        [alternateInstanceId]: { driver: "codex", enabled: true },
      },
      projectSettingsOverrides: {
        [queueResumeDisabledInstanceProjectId]: {
          providerInstances: { [alternateInstanceId]: { enabled: false } },
        },
      },
    }),
  ),
  Layer.provide(layerTestProviderInstanceRegistry),
  Layer.provide(layerPlatformTest),
);

it.layer(layerQueueResumeDisabledInstanceTest)(
  "queue.resume on a project-disabled instance",
  (it) => {
    it.effect(
      "holds a queued run instead of starting it on an instance the project turned off",
      () =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const events = yield* EventSink.EventSinkV2;
          const threadId = ThreadId.make("queue-resume-disabled-instance-thread");
          const queuedModelSelection = {
            instanceId: alternateInstanceId,
            model: "gpt-5.5",
          } satisfies ModelSelection;

          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`${threadId}:create`),
            threadId,
            projectId: queueResumeDisabledInstanceProjectId,
            title: "Queue resume disabled instance",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`${threadId}:message:active`),
            threadId,
            messageId: MessageId.make(`${threadId}:message:active`),
            text: "Active",
            attachments: [],
            dispatchMode: { type: "defer_start" },
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`${threadId}:message:queued`),
            threadId,
            messageId: MessageId.make(`${threadId}:message:queued`),
            text: "Queued",
            attachments: [],
            modelSelection: queuedModelSelection,
            dispatchMode: { type: "queue_after_active" },
          });

          const before = yield* orchestrator.getThreadProjection(threadId);
          const activeRun = before.runs.find((run) => run.status !== "queued")!;
          const queuedRun = before.runs.find((run) => run.status === "queued")!;
          const now = yield* DateTime.now;
          yield* events.write({
            events: [
              {
                id: EventId.make(`${threadId}:active-completed`),
                type: "run.updated",
                threadId,
                runId: activeRun.id,
                occurredAt: now,
                payload: { ...activeRun, status: "completed", completedAt: now },
              },
            ],
          });

          yield* orchestrator.dispatch({
            type: "queue.resume",
            commandId: CommandId.make(`${threadId}:resume`),
            threadId,
          });

          const resumed = yield* orchestrator.getThreadProjection(threadId);
          const resumedQueuedRun = resumed.runs.find((run) => run.id === queuedRun.id);
          assert.equal(
            resumedQueuedRun?.status,
            "queued",
            "a disabled instance must not start the queued run",
          );
          assert.isTrue(
            resumedQueuedRun?.queueHeld,
            "a refused resume re-holds the queue instead of leaving it looking resumable",
          );
        }),
    );

    it.effect("rejects Send now on a queued run whose instance the project turned off", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const events = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make("queued-run-start-disabled-instance-thread");

        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${threadId}:create`),
          threadId,
          projectId: queueResumeDisabledInstanceProjectId,
          title: "Send now disabled instance",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${threadId}:message:active`),
          threadId,
          messageId: MessageId.make(`${threadId}:message:active`),
          text: "Active",
          attachments: [],
          dispatchMode: { type: "defer_start" },
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${threadId}:message:queued`),
          threadId,
          messageId: MessageId.make(`${threadId}:message:queued`),
          text: "Queued",
          attachments: [],
          modelSelection: { instanceId: alternateInstanceId, model: "gpt-5.5" },
          dispatchMode: { type: "queue_after_active" },
        });

        const before = yield* orchestrator.getThreadProjection(threadId);
        const activeRun = before.runs.find((run) => run.status !== "queued")!;
        const queuedRun = before.runs.find((run) => run.status === "queued")!;
        const now = yield* DateTime.now;
        yield* events.write({
          events: [
            {
              id: EventId.make(`${threadId}:active-interrupted`),
              type: "run.updated",
              threadId,
              runId: activeRun.id,
              occurredAt: now,
              payload: { ...activeRun, status: "interrupted", completedAt: now },
            },
          ],
        });

        const rejected = yield* orchestrator
          .dispatch({
            type: "queued-run.start",
            commandId: CommandId.make(`${threadId}:send-now`),
            threadId,
            runId: queuedRun.id,
          })
          .pipe(Effect.flip);
        assert.include(String(rejected.cause), alternateInstanceId);

        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(after.runs.find((run) => run.id === queuedRun.id)?.status, "queued");
      }),
    );

    it.effect(
      "replaces a usageLimit hold with failure when a disabled instance blocks auto-resume",
      () =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const events = yield* EventSink.EventSinkV2;
          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
          const threadId = ThreadId.make("usage-limit-rehold-disabled-instance-thread");

          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`${threadId}:create`),
            threadId,
            projectId: queueResumeDisabledInstanceProjectId,
            title: "Usage limit re-hold to failure",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`${threadId}:message:active`),
            threadId,
            messageId: MessageId.make(`${threadId}:message:active`),
            text: "Active",
            attachments: [],
            dispatchMode: { type: "defer_start" },
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`${threadId}:message:queued`),
            threadId,
            messageId: MessageId.make(`${threadId}:message:queued`),
            text: "Queued on disabled alternate",
            attachments: [],
            modelSelection: { instanceId: alternateInstanceId, model: "gpt-5.5" },
            dispatchMode: { type: "queue_after_active" },
          });

          const before = yield* orchestrator.getThreadProjection(threadId);
          const activeRun = before.runs.find((run) => run.status !== "queued")!;
          const queuedRun = before.runs.find((run) => run.status === "queued")!;
          const earlier = DateTime.subtract(yield* DateTime.now, { minutes: 10 });
          const now = yield* DateTime.now;
          yield* events.write({
            events: [
              {
                id: EventId.make(`${threadId}:active-completed`),
                type: "run.updated",
                threadId,
                runId: activeRun.id,
                occurredAt: now,
                payload: { ...activeRun, status: "completed", completedAt: now },
              },
            ],
          });
          // Let the terminal run-update listener finish its failure hold before seeding usageLimit.
          yield* events.stream({ threadId, afterSequence: 0, eventType: "run.updated" }).pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "run.updated" &&
                stored.event.payload.id === queuedRun.id &&
                stored.event.payload.queueHeld === true,
            ),
            Stream.runHead,
          );
          yield* events.write({
            events: [
              {
                id: EventId.make(`${threadId}:queued-usage-limit-held`),
                type: "run.updated",
                threadId,
                runId: queuedRun.id,
                occurredAt: earlier,
                payload: {
                  ...queuedRun,
                  queueHeld: true,
                  queueHoldReason: "usageLimit",
                  queueHeldAt: earlier,
                },
              },
            ],
          });

          assert.isTrue(yield* projectionStore.canStartQueuedRun(threadId));
          yield* orchestrator.resumeQueuedRuns;

          const after = yield* orchestrator.getThreadProjection(threadId);
          const reheld = after.runs.find((run) => run.id === queuedRun.id);
          assert.equal(reheld?.status, "queued");
          assert.isTrue(reheld?.queueHeld);
          assert.equal(
            reheld?.queueHoldReason,
            "failure",
            "re-holding a usageLimit run on failure must replace the stale usageLimit reason",
          );
          assert.deepEqual(reheld?.queueHeldAt, earlier);
          assert.isFalse(
            yield* projectionStore.canStartQueuedRun(threadId),
            "re-held failure run must no longer be re-selected by canStartQueuedRun",
          );
          assert.equal(yield* orchestrator.resumeQueuedRuns, 0);
        }),
    );
  },
);

// Seats whose usage readings show a model spent, as `${instanceId}/${model}`.
const spentSeats = new Set<string>();
const layerSeatReadingsTest = layerTest.pipe(
  Layer.provide(
    Layer.succeed(SeatUsageReadings.SeatUsageReadings, {
      recoveryProviders: (nowMs) => {
        const checkedAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
        return Effect.succeed([
          {
            instanceId: alternateInstanceId,
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            installed: true,
            status: "ready",
            version: null,
            auth: { status: "authenticated" },
            checkedAt,
            models: ["gpt-5.5", "gpt-5.6", "unknown-room"].map((slug) => ({
              slug,
              name: slug,
              isCustom: false,
              capabilities: null,
            })),
            slashCommands: [],
            skills: [],
            usageLimits: {
              checkedAt,
              windows: [
                {
                  id: "session",
                  label: "Session",
                  usedPercent: 20,
                  kind: "session",
                  modelIds: ["gpt-5.5", "gpt-5.6"],
                },
              ],
            },
          } satisfies ServerProvider,
        ]);
      },
      spent: (instanceId, model) => Effect.sync(() => spentSeats.has(`${instanceId}/${model}`)),
      sharesQuota: (instanceId, limitedModel, model) =>
        Effect.succeed(
          instanceId !== alternateInstanceId ||
            limitedModel === model ||
            limitedModel.startsWith("gemini-") === model.startsWith("gemini-"),
        ),
      supersedes: ({ resetAt }) => Effect.succeed(resetAt === "2026-12-21T22:50:40.000Z"),
      spentUntil: (instanceId, model) =>
        Effect.sync(() =>
          spentSeats.has(`${instanceId}/${model}`)
            ? { resetAt: "2999-01-01T00:00:00.000Z", seatName: instanceId }
            : undefined,
        ),
    }),
  ),
);

it.layer(layerSeatReadingsTest)("queued runs after a usage limit", (it) => {
  const switchedSelection = { instanceId: alternateInstanceId, model: "gpt-5.5" };
  /**
   * A run limited on `modelSelection` with one queued message pinned to it, and any `extra`
   * queued after it, all held by the limit. `pickWhileRunning` is picked before the limit hits,
   * so it waits as the thread's pending selection.
   */
  const limitedWithQueue = (
    name: string,
    extra: ReadonlyArray<readonly [string, ModelSelection, ModelSelection?]> = [],
    pickWhileRunning?: ModelSelection,
    followsThread = false,
  ) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make(`queued-after-limit:${name}`);
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`${threadId}:create`),
        threadId,
        createdBy: "user",
        creationSource: "web",
        projectId: ProjectId.make(`${threadId}:project`),
        title: "Queued after limit",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
      });
      const send = (
        message: string,
        selection: ModelSelection | undefined,
        type: "start_immediately" | "queue_after_active",
        basis?: ModelSelection,
      ) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`${threadId}:${message}`),
          threadId,
          messageId: MessageId.make(`${threadId}:${message}`),
          text: message,
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          ...(selection === undefined ? {} : { modelSelection: selection }),
          ...(basis === undefined ? {} : { modelPickBasis: basis }),
          dispatchMode: { type },
        });
      yield* send("limited", modelSelection, "start_immediately");
      yield* send("queued", followsThread ? undefined : modelSelection, "queue_after_active");
      for (const [message, selection, basis] of extra) {
        yield* send(message, selection, "queue_after_active", basis);
      }
      if (pickWhileRunning !== undefined) {
        yield* orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make(`${threadId}:pick-while-running`),
          threadId,
          modelSelection: pickWhileRunning,
        });
        assert.deepEqual(
          (yield* orchestrator.getThreadProjection(threadId)).thread.pendingModelSelection,
          pickWhileRunning,
        );
      }
      const [limited, queued] = (yield* orchestrator.getThreadProjection(threadId)).runs;
      const now = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(`${threadId}:error`),
            type: "turn-item.updated",
            threadId,
            runId: limited!.id,
            nodeId: limited!.rootNodeId!,
            providerInstanceId: limited!.providerInstanceId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make(`${threadId}:error`),
              type: "error",
              threadId,
              runId: limited!.id,
              nodeId: limited!.rootNodeId!,
              providerThreadId: limited!.providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 2,
              status: "failed",
              title: "Usage limit",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              failure: {
                class: "usage_limit",
                message: "Usage limit reached",
                code: "usage_limit",
                retryable: null,
                resetAt: DateTime.formatIso(DateTime.add(now, { hours: 1 })),
              },
            },
          },
          {
            id: EventId.make(`${threadId}:failed`),
            type: "run.updated",
            threadId,
            runId: limited!.id,
            providerInstanceId: limited!.providerInstanceId,
            occurredAt: now,
            payload: { ...limited!, status: "failed", completedAt: now },
          },
        ],
      });
      yield* orchestrator.resumeQueuedRuns;
      const queuedRun = () =>
        orchestrator
          .getThreadProjection(threadId)
          .pipe(Effect.map((projection) => projection.runs.find((run) => run.id === queued!.id)));
      if (pickWhileRunning === undefined) {
        assert.equal((yield* queuedRun())?.queueHoldReason, "usageLimit");
      }
      return { orchestrator, eventSink, threadId, queuedRun, send };
    });

  const firstRecoveryEntry = {
    driver: ProviderDriverKind.make("codex"),
    instanceId: alternateInstanceId,
    model: switchedSelection.model,
  };
  const laterRecoveryEntry = { ...firstRecoveryEntry, model: "gpt-5.6" };

  const setExternalRecoveryPolicy = Effect.fnUntraced(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const previous = yield* settings.getSettings;
    yield* Effect.addFinalizer(() =>
      settings
        .updateSettings({
          providerRecoveryOwner: previous.providerRecoveryOwner,
          continueLimitedThreadsDownModelChain: previous.continueLimitedThreadsDownModelChain,
          modelChain: previous.modelChain,
          providerInstances: previous.providerInstances,
          projectSettingsOverrides: previous.projectSettingsOverrides,
        })
        .pipe(Effect.ignore),
    );
    yield* settings.updateSettings({
      providerRecoveryOwner: "external",
      continueLimitedThreadsDownModelChain: true,
      providerInstances: {
        ...previous.providerInstances,
        [modelSelection.instanceId]: { driver: "codex", enabled: true, seatGroup: "personal" },
        [alternateInstanceId]: { driver: "codex", enabled: true, seatGroup: "personal" },
      },
      modelChain: [firstRecoveryEntry, laterRecoveryEntry],
    });
    return settings;
  });

  // state:externalQueueRecovery=eligible-head,held-or-stale-head
  it.effect("external queue recovery starts the same head once and keeps the remaining queue", () =>
    Effect.gen(function* () {
      yield* setExternalRecoveryPolicy();
      const { orchestrator, threadId, queuedRun } = yield* limitedWithQueue(
        "external-recovery",
        [["later", modelSelection]],
        undefined,
        true,
      );
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const before = (yield* queuedRun())!;
      const command = {
        type: "queued-run.recover-external",
        commandId: CommandId.make(`${threadId}:recover`),
        threadId,
        runId: before.id,
        expectedModelSelection: modelSelection,
        modelSelection: switchedSelection,
      } as const;
      const competing = { ...command, commandId: CommandId.make(`${threadId}:competing`) };
      const outcomes = yield* Effect.all(
        [
          orchestrator.dispatch(command).pipe(Effect.result),
          orchestrator.dispatch(competing).pipe(Effect.result),
        ],
        { concurrency: 2 },
      );
      assert.equal(outcomes.filter(Result.isSuccess).length, 1);
      const accepted = Result.isSuccess(outcomes[0]) ? command : competing;
      const rejected = accepted === command ? competing : command;
      const replay = yield* orchestrator.dispatch(accepted);
      assert.isTrue(replay.replayed);
      const started = (yield* queuedRun())!;
      assert.equal(started.status, "starting");
      assert.equal(started.id, before.id);
      assert.equal(started.userMessageId, before.userMessageId);
      assert.deepEqual(started.modelSelection, switchedSelection);
      const later = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.userMessageId === MessageId.make(`${threadId}:later`),
      );
      assert.equal(later?.status, "queued");
      assert.equal(later?.queueHoldReason, "usageLimit");
      assert.deepEqual(later?.modelSelection, modelSelection);
      const starts = (yield* outbox.listByCommandId(accepted.commandId)).filter(
        ({ request }) => request.type === "provider-turn.start",
      );
      assert.deepEqual(
        starts.map(({ request }) => request),
        [{ type: "provider-turn.start", runId: before.id, fromQueue: true }],
      );
      assert.deepEqual(yield* outbox.listByCommandId(rejected.commandId), []);
    }),
  );

  it.effect(
    "external queue recovery refuses stale state, user holds, and unauthorized targets",
    () =>
      Effect.gen(function* () {
        const settings = yield* setExternalRecoveryPolicy();
        const { orchestrator, eventSink, threadId, queuedRun } = yield* limitedWithQueue(
          "external-recovery-refused",
          [["later", modelSelection]],
          undefined,
          true,
        );
        const head = (yield* queuedRun())!;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const refuse = (
          name: string,
          patch: {
            runId?: RunId;
            expectedModelSelection?: ModelSelection;
            modelSelection?: ModelSelection;
          } = {},
        ) =>
          Effect.gen(function* () {
            const commandId = CommandId.make(`${threadId}:${name}`);
            const result = yield* orchestrator
              .dispatch({
                type: "queued-run.recover-external",
                commandId,
                threadId,
                runId: head.id,
                expectedModelSelection: modelSelection,
                modelSelection: switchedSelection,
                ...patch,
              })
              .pipe(Effect.result);
            assert.isTrue(Result.isFailure(result), name);
            assert.deepEqual(yield* outbox.listByCommandId(commandId), [], name);
            assert.equal((yield* queuedRun())?.status, "queued", name);
          });
        const later = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.userMessageId === MessageId.make(`${threadId}:later`),
        )!;
        yield* refuse("head-changed", { runId: later.id });
        yield* refuse("stale-selection", { expectedModelSelection: switchedSelection });
        yield* refuse("wrong-order", {
          modelSelection: { ...switchedSelection, model: laterRecoveryEntry.model },
        });
        yield* refuse("unlisted", { modelSelection: { ...switchedSelection, model: "unlisted" } });
        yield* settings.updateSettings({ providerRecoveryOwner: "t3" });
        yield* refuse("wrong-owner");
        yield* settings.updateSettings({
          providerRecoveryOwner: "external",
          continueLimitedThreadsDownModelChain: false,
        });
        yield* refuse("chain-disabled");
        yield* settings.updateSettings({
          continueLimitedThreadsDownModelChain: true,
          modelChain: [],
        });
        yield* refuse("empty-chain");
        yield* settings.updateSettings({
          modelChain: [{ ...firstRecoveryEntry, model: "unknown-room" }],
        });
        yield* refuse("unknown-room", {
          modelSelection: { ...switchedSelection, model: "unknown-room" },
        });
        const original = (yield* orchestrator.getThreadProjection(threadId)).thread;
        yield* settings.updateSettings({
          modelChain: [firstRecoveryEntry, laterRecoveryEntry],
          projectSettingsOverrides: {
            [original.projectId]: {
              providerInstances: { [alternateInstanceId]: { enabled: false } },
            },
          },
        });
        yield* refuse("project-disabled");
        yield* settings.updateSettings({
          projectSettingsOverrides: { [original.projectId]: null },
        });
        const now = yield* DateTime.now;
        const updateThread = (key: string, patch: Partial<typeof original>) =>
          eventSink.write({
            events: [
              {
                id: EventId.make(`${threadId}:${key}`),
                type: "thread.metadata-updated",
                threadId,
                occurredAt: now,
                payload: { ...original, ...patch },
              },
            ],
          });
        yield* updateThread("pending", { pendingModelSelection: switchedSelection });
        yield* refuse("pending-selection");
        yield* updateThread("pin", { pinnedAt: now });
        yield* refuse("pinned");
        yield* updateThread("snooze", { snoozedUntil: DateTime.add(now, { hours: 1 }) });
        yield* refuse("snoozed");
        yield* updateThread("awake", {});
        const { runs } = yield* orchestrator.getThreadProjection(threadId);
        const failed = runs.find((run) => run.status === "failed")!;
        const updateRun = (key: string, payload: typeof failed) =>
          eventSink.write({
            events: [
              {
                id: EventId.make(`${threadId}:${key}`),
                type: "run.updated",
                threadId,
                runId: payload.id,
                providerInstanceId: payload.providerInstanceId,
                occurredAt: now,
                payload,
              },
            ],
          });
        yield* updateRun("busy", { ...failed, status: "running", completedAt: null });
        yield* refuse("active");
        yield* updateRun("idle", failed);
        yield* updateRun("stop-hold", { ...head, queueHoldReason: "stop" });
        yield* refuse("stopped");
      }),
  );

  it.effect(
    "external queue recovery preserves an explicit queued pick and manual queue start",
    () =>
      Effect.gen(function* () {
        yield* setExternalRecoveryPolicy();
        const { orchestrator, threadId, queuedRun } = yield* limitedWithQueue(
          "external-recovery-explicit",
          [["manual", switchedSelection]],
        );
        const original = (yield* queuedRun())!;
        const refused = yield* orchestrator
          .dispatch({
            type: "queued-run.recover-external",
            commandId: CommandId.make(`${threadId}:recover`),
            threadId,
            runId: original.id,
            expectedModelSelection: modelSelection,
            modelSelection: switchedSelection,
          })
          .pipe(Effect.result);
        assert.isTrue(Result.isFailure(refused));
        const manual = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.userMessageId === MessageId.make(`${threadId}:manual`),
        )!;
        yield* orchestrator.dispatch({
          type: "queued-run.start",
          commandId: CommandId.make(`${threadId}:manual-start`),
          threadId,
          runId: manual.id,
        });
        const { runs } = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(runs.find((run) => run.id === manual.id)?.status, "starting");
        assert.equal((yield* queuedRun())?.status, "queued");
      }),
  );

  // Codeguard, 9 Dec: limited on one seat with runs queued for it, the thread was moved to
  // another seat, and the queue started back on the full seat or Send all was refused.
  it.effect("after a move off a limited seat, its queue runs on the new seat", () =>
    Effect.gen(function* () {
      const otherSelection = {
        ...switchedSelection,
        options: [{ id: "reasoningEffort", value: "high" }],
      } satisfies ModelSelection;
      const { orchestrator, threadId, queuedRun } = yield* limitedWithQueue("codeguard", [
        ["other-pick", otherSelection],
      ]);
      // The user (or t3_thread_configure) moves the thread to a seat with room.
      yield* orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make(`${threadId}:move`),
        threadId,
        modelSelection: switchedSelection,
      });
      const started = yield* queuedRun();
      assert.equal(started?.status, "starting");
      assert.deepEqual(started?.modelSelection, switchedSelection);
      assert.deepEqual(
        (yield* orchestrator.getThreadProjection(threadId)).thread.modelSelection,
        switchedSelection,
      );
      const other = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.userMessageId === MessageId.make(`${threadId}:other-pick`),
      );
      assert.equal(other?.status, "queued");
      assert.deepEqual(other?.modelSelection, otherSelection);
      // Send all on the moved thread is no longer refused.
      const resumed = yield* orchestrator
        .dispatch({
          type: "queue.resume",
          commandId: CommandId.make(`${threadId}:send-all`),
          threadId,
        })
        .pipe(Effect.result);
      assert.ok(Result.isSuccess(resumed));
    }),
  );

  it.effect("a send routed off a full model records the pick on its run and turn", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("full-pick:routed");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`${threadId}:create`),
        threadId,
        createdBy: "user",
        creationSource: "web",
        projectId: ProjectId.make(`${threadId}:project`),
        title: "Routed send",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`${threadId}:send`),
        threadId,
        messageId: MessageId.make(`${threadId}:send`),
        text: "send",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        modelSelection: switchedSelection,
        fullModelPick: modelSelection,
        dispatchMode: { type: "start_immediately" },
      });
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const run = projection.runs.find(
        (candidate) => candidate.userMessageId === MessageId.make(`${threadId}:send`),
      );
      assert.deepEqual(run?.fullModelPick, modelSelection);
      const item = projection.turnItems.find(
        (candidate) =>
          candidate.type === "user_message" &&
          candidate.messageId === MessageId.make(`${threadId}:send`),
      );
      assert.deepEqual(item?.type === "user_message" ? item.fullPick : undefined, {
        from: modelSelection,
        to: switchedSelection,
      });
    }),
  );

  it.effect("a usage-limit move to another model on the same seat takes the queue along", () =>
    Effect.gen(function* () {
      const { orchestrator, threadId, queuedRun } = yield* limitedWithQueue("same-seat-move");
      const nextModel = { instanceId: modelSelection.instanceId, model: "gpt-5.5" };
      yield* orchestrator.dispatch({
        type: "provider.switch",
        commandId: CommandId.make(`limit-chain:${threadId}:same-seat`),
        threadId,
        modelSelection: nextModel,
        expectedModelSelection: modelSelection,
      });
      const moved = yield* queuedRun();
      assert.deepEqual(moved?.modelSelection, nextModel);
      assert.notEqual(moved?.status, "failed");
    }),
  );

  it.effect("a run pinned to the limited seat and never held follows the thread off it", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make("queued-after-limit:unheld");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`${threadId}:create`),
        threadId,
        createdBy: "user",
        creationSource: "web",
        projectId: ProjectId.make(`${threadId}:project`),
        title: "Unheld pin",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
      });
      for (const [name, type] of [
        ["limited", "start_immediately"],
        ["pinned", "queue_after_active"],
      ] as const) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`${threadId}:${name}`),
          threadId,
          messageId: MessageId.make(`${threadId}:${name}`),
          text: name,
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          modelSelection,
          dispatchMode: { type },
        });
      }
      const [limited, pinned] = (yield* orchestrator.getThreadProjection(threadId)).runs;
      const now = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(`${threadId}:error`),
            type: "turn-item.updated",
            threadId,
            runId: limited!.id,
            nodeId: limited!.rootNodeId!,
            providerInstanceId: limited!.providerInstanceId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make(`${threadId}:error`),
              type: "error",
              threadId,
              runId: limited!.id,
              nodeId: limited!.rootNodeId!,
              providerThreadId: limited!.providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 2,
              status: "failed",
              title: "Usage limit",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              failure: {
                class: "usage_limit",
                message: "Usage limit reached",
                code: "usage_limit",
                retryable: null,
                resetAt: DateTime.formatIso(DateTime.add(now, { hours: 4 })),
              },
            },
          },
          {
            id: EventId.make(`${threadId}:failed`),
            type: "run.updated",
            threadId,
            runId: limited!.id,
            providerInstanceId: limited!.providerInstanceId,
            occurredAt: now,
            payload: { ...limited!, status: "failed", completedAt: now },
          },
        ],
      });
      // As on Codeguard, the pinned run waits without a usage-limit hold.
      const waiting = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.id === pinned!.id,
      )!;
      const { queueHoldReason: _reason, queueHeldAt: _heldAt, ...unheld } = waiting;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(`${threadId}:unheld`),
            type: "run.updated",
            threadId,
            runId: waiting.id,
            providerInstanceId: waiting.providerInstanceId,
            occurredAt: now,
            payload: { ...unheld, queueHeld: false },
          },
        ],
      });
      yield* orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make(`${threadId}:move`),
        threadId,
        modelSelection: switchedSelection,
      });
      const after = yield* orchestrator.getThreadProjection(threadId);
      const moved = after.runs.find((run) => run.id === pinned!.id);
      assert.equal(moved?.status, "starting");
      assert.deepEqual(moved?.modelSelection, switchedSelection);
      assert.deepEqual(after.thread.modelSelection, switchedSelection);
    }),
  );

  it.effect(
    "a composer pick queued on the limited seat lapses when its run follows the thread off it",
    () =>
      Effect.gen(function* () {
        const pick = { instanceId: modelSelection.instanceId, model: "gpt-pick" };
        const { orchestrator, threadId } = yield* limitedWithQueue("pick-follows", [
          ["picked", pick, modelSelection],
        ]);
        yield* orchestrator.dispatch({
          type: "provider.switch",
          commandId: CommandId.make(`${threadId}:seat-move`),
          threadId,
          modelSelection: switchedSelection,
          expectedModelSelection: modelSelection,
        });
        const picked = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.userMessageId === MessageId.make(`${threadId}:picked`),
        );
        assert.deepEqual(picked?.modelSelection, switchedSelection);
        assert.deepEqual(picked?.ignoredModelPick, pick);
        assert.isUndefined(picked?.modelPickBasis);
      }),
  );

  it.effect("an automatic switch takes queued runs pinned to the limited selection along", () =>
    Effect.gen(function* () {
      const { orchestrator, threadId, queuedRun } = yield* limitedWithQueue("automatic");
      yield* orchestrator.dispatch({
        type: "provider.switch",
        commandId: CommandId.make(`${threadId}:seat-move`),
        threadId,
        modelSelection: switchedSelection,
        expectedModelSelection: modelSelection,
      });
      // Its own continue goes first; the queue waits for it.
      assert.equal((yield* queuedRun())?.status, "queued");
      assert.deepEqual((yield* queuedRun())?.modelSelection, switchedSelection);
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make(`${threadId}:resume`),
        threadId,
      });
      const started = yield* queuedRun();
      assert.equal(started?.status, "starting");
      assert.deepEqual(started?.modelSelection, switchedSelection);
    }),
  );

  it.effect("a user's or an agent's switch releases runs the limit held on the seat it left", () =>
    Effect.gen(function* () {
      const { orchestrator, threadId, queuedRun } = yield* limitedWithQueue("user");
      yield* orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make(`${threadId}:pick`),
        threadId,
        modelSelection: switchedSelection,
      });
      const released = yield* queuedRun();
      assert.equal(released?.status, "starting");
      assert.deepEqual(released?.modelSelection, switchedSelection);
    }),
  );

  it.effect(
    "a configured move releases the queue when its destination's old quota was superseded",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-19T23:25:00.000Z"));
        const { orchestrator, eventSink, threadId, queuedRun } =
          yield* limitedWithQueue("move-to-reset-seat");
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const currentFailure = projection.runs.find((run) => run.status === "failed")!;
        const currentError = projection.turnItems.find(
          (item) => item.type === "error" && item.runId === currentFailure.id,
        );
        assert.isTrue(currentError?.type === "error");
        if (currentError?.type !== "error") return;

        const before = DateTime.makeUnsafe("2026-12-19T08:15:18.915Z");
        const priorRunId = RunId.make(`${threadId}:historical-limit`);
        const priorRun = {
          ...currentFailure,
          id: priorRunId,
          ordinal: 1,
          providerInstanceId: switchedSelection.instanceId,
          modelSelection: switchedSelection,
          rootNodeId: null,
          providerThreadId: null,
          requestedAt: before,
          startedAt: before,
          completedAt: before,
        };
        // Make room for the earlier failed run that belongs to the destination seat.
        yield* eventSink.write({
          events: [
            ...projection.runs.toReversed().map((run) => ({
              id: EventId.make(`${run.id}:make-room`),
              type: "run.updated" as const,
              threadId,
              runId: run.id,
              providerInstanceId: run.providerInstanceId,
              occurredAt: before,
              payload: { ...run, ordinal: run.ordinal + 1 },
            })),
            {
              id: EventId.make(`${priorRunId}:created`),
              type: "run.created",
              threadId,
              runId: priorRunId,
              providerInstanceId: switchedSelection.instanceId,
              occurredAt: before,
              payload: priorRun,
            },
            {
              id: EventId.make(`${priorRunId}:error`),
              type: "turn-item.updated",
              threadId,
              runId: priorRunId,
              providerInstanceId: switchedSelection.instanceId,
              occurredAt: before,
              payload: {
                ...currentError,
                id: TurnItemId.make(`${priorRunId}:error`),
                runId: priorRunId,
                nodeId: null,
                providerThreadId: null,
                ordinal: Math.max(...projection.turnItems.map((item) => item.ordinal)) + 1,
                failure: {
                  class: "usage_limit",
                  message: "Earlier quota exhausted",
                  code: "usage_limit",
                  retryable: null,
                  resetAt: "2026-12-21T22:50:40.000Z",
                },
              },
            },
          ],
        });
        yield* orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make(`${threadId}:configure`),
          threadId,
          modelSelection: switchedSelection,
        });
        assert.equal((yield* queuedRun())?.status, "starting");
        assert.deepEqual((yield* queuedRun())?.modelSelection, switchedSelection);
        yield* orchestrator.resumeQueuedRuns;
        const final = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(final.runs.filter((run) => run.status === "starting").length, 1);
      }),
  );

  /** Marks a run completed, as its provider's turn end would. */
  const complete = (threadId: ThreadId, messageName: string) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const run = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (candidate) => candidate.userMessageId === MessageId.make(`${threadId}:${messageName}`),
      )!;
      const now = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(`${threadId}:${messageName}:completed`),
            type: "run.updated",
            threadId,
            runId: run.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...run, status: "completed", completedAt: now },
          },
        ],
      });
    });

  // state:svc.capacity=quota-exhausted,room
  // An earlier usage limit on one quota bucket of the destination seat (e.g. Antigravity Claude)
  // must not hold a followsThreadSelection run or newer runs queued after switching to a separate
  // bucket with room (Gemini).
  it.effect(
    "a configured move to a separate quota bucket rebinds and starts queued runs without holding them",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-28T01:18:43.000Z"));
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make("queued-after-limit:separate-bucket");
        const bucketLimited = { instanceId: alternateInstanceId, model: "claude-sonnet-5-5" };
        const bucketWithRoom = { instanceId: alternateInstanceId, model: "gemini-4-neon" };
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`${threadId}:create`),
          threadId,
          createdBy: "user",
          creationSource: "web",
          projectId: ProjectId.make(`${threadId}:project`),
          title: "Separate bucket move",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
        });
        // Earlier run on the destination seat's Claude bucket failed with a future reset.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`${threadId}:earlier`),
          threadId,
          messageId: MessageId.make(`${threadId}:earlier`),
          text: "earlier",
          attachments: [],
          createdBy: "agent",
          creationSource: "mcp",
          modelSelection: bucketLimited,
          dispatchMode: { type: "start_immediately" },
        });
        const earlierRun = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        const earlierAt = DateTime.makeUnsafe("2026-12-27T12:37:29.656Z");
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`${threadId}:earlier-error`),
              type: "turn-item.updated",
              threadId,
              runId: earlierRun.id,
              nodeId: earlierRun.rootNodeId!,
              providerInstanceId: earlierRun.providerInstanceId,
              occurredAt: earlierAt,
              payload: {
                id: TurnItemId.make(`${threadId}:earlier-error`),
                type: "error",
                threadId,
                runId: earlierRun.id,
                nodeId: earlierRun.rootNodeId!,
                providerThreadId: earlierRun.providerThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 2,
                status: "failed",
                title: "Usage limit reached",
                startedAt: earlierAt,
                completedAt: earlierAt,
                updatedAt: earlierAt,
                failure: {
                  class: "usage_limit",
                  message: "Claude bucket exhausted",
                  code: "RESOURCE_EXHAUSTED",
                  retryable: true,
                  resetAt: "2027-01-01T01:32:55.000Z",
                },
              },
            },
            {
              id: EventId.make(`${threadId}:earlier-failed`),
              type: "run.updated",
              threadId,
              runId: earlierRun.id,
              providerInstanceId: earlierRun.providerInstanceId,
              occurredAt: earlierAt,
              payload: { ...earlierRun, status: "failed", completedAt: earlierAt },
            },
          ],
        });
        // Later run runs on the other provider; while active, an agent send queues with
        // followsThreadSelection (no explicit modelSelection).
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`${threadId}:active`),
          threadId,
          messageId: MessageId.make(`${threadId}:active`),
          text: "active",
          attachments: [],
          createdBy: "agent",
          creationSource: "mcp",
          modelSelection,
          dispatchMode: { type: "start_immediately" },
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`${threadId}:queued-old`),
          threadId,
          messageId: MessageId.make(`${threadId}:queued-old`),
          text: "queued before switch",
          attachments: [],
          createdBy: "agent",
          creationSource: "mcp",
          dispatchMode: { type: "queue_after_active" },
        });
        // While active runs, t3_thread_configure switches to the destination seat's Gemini bucket
        // (queued as pendingModelSelection) and a newer run queues on that new provider.
        yield* orchestrator.dispatch({
          type: "provider.switch",
          commandId: CommandId.make(`${threadId}:configure`),
          threadId,
          modelSelection: bucketWithRoom,
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`${threadId}:queued-new`),
          threadId,
          messageId: MessageId.make(`${threadId}:queued-new`),
          text: "queued after switch",
          attachments: [],
          createdBy: "agent",
          creationSource: "mcp",
          dispatchMode: { type: "queue_after_active" },
        });
        yield* complete(threadId, "active");
        yield* orchestrator.resumeQueuedRuns;
        const runs = (yield* orchestrator.getThreadProjection(threadId)).runs;
        const firstQueued = runs.find(
          (run) => run.userMessageId === MessageId.make(`${threadId}:queued-old`),
        );
        const secondQueued = runs.find(
          (run) => run.userMessageId === MessageId.make(`${threadId}:queued-new`),
        );
        assert.equal(firstQueued?.status, "starting");
        assert.equal(firstQueued?.providerInstanceId, bucketWithRoom.instanceId);
        assert.deepEqual(firstQueued?.modelSelection, bucketWithRoom);
        assert.isUndefined(firstQueued?.queueHoldReason);
        assert.equal(secondQueued?.status, "queued");
        assert.isUndefined(secondQueued?.queueHoldReason);
      }),
  );

  it.effect(
    "a configured move rebinds a usage-limit-held run even when a later run completed elsewhere",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-28T01:20:00.000Z"));
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make("queued-after-limit:historical-source-limit");
        const otherSeat = { instanceId: claudeInstanceId, model: "claude-haiku" };
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`${threadId}:create`),
          threadId,
          createdBy: "user",
          creationSource: "web",
          projectId: ProjectId.make(`${threadId}:project`),
          title: "Historical source limit",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
        });
        // Run 1 on modelSelection fails with a future usage-limit reset.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`${threadId}:limited`),
          threadId,
          messageId: MessageId.make(`${threadId}:limited`),
          text: "limited",
          attachments: [],
          createdBy: "agent",
          creationSource: "mcp",
          modelSelection,
          dispatchMode: { type: "start_immediately" },
        });
        const limitedRun = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        const now = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`${threadId}:limited-error`),
              type: "turn-item.updated",
              threadId,
              runId: limitedRun.id,
              nodeId: limitedRun.rootNodeId!,
              providerInstanceId: limitedRun.providerInstanceId,
              occurredAt: now,
              payload: {
                id: TurnItemId.make(`${threadId}:limited-error`),
                type: "error",
                threadId,
                runId: limitedRun.id,
                nodeId: limitedRun.rootNodeId!,
                providerThreadId: limitedRun.providerThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 2,
                status: "failed",
                title: "Usage limit",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                failure: {
                  class: "usage_limit",
                  message: "Usage limit reached",
                  code: "usage_limit",
                  retryable: null,
                  resetAt: DateTime.formatIso(DateTime.add(now, { hours: 2 })),
                },
              },
            },
            {
              id: EventId.make(`${threadId}:limited-failed`),
              type: "run.updated",
              threadId,
              runId: limitedRun.id,
              providerInstanceId: limitedRun.providerInstanceId,
              occurredAt: now,
              payload: { ...limitedRun, status: "failed", completedAt: now },
            },
          ],
        });
        // Run 2 runs and completes on a third seat, so latestExecutedRun is no longer failed.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`${threadId}:elsewhere`),
          threadId,
          messageId: MessageId.make(`${threadId}:elsewhere`),
          text: "elsewhere",
          attachments: [],
          createdBy: "agent",
          creationSource: "mcp",
          modelSelection: otherSeat,
          dispatchMode: { type: "start_immediately" },
        });
        // While Run 2 runs, a pinned run for modelSelection and a newer run for switchedSelection queue.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`${threadId}:pinned-old`),
          threadId,
          messageId: MessageId.make(`${threadId}:pinned-old`),
          text: "pinned old",
          attachments: [],
          createdBy: "agent",
          creationSource: "mcp",
          modelSelection,
          dispatchMode: { type: "queue_after_active" },
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`${threadId}:newer-good`),
          threadId,
          messageId: MessageId.make(`${threadId}:newer-good`),
          text: "newer good",
          attachments: [],
          createdBy: "agent",
          creationSource: "mcp",
          modelSelection: switchedSelection,
          dispatchMode: { type: "queue_after_active" },
        });
        yield* complete(threadId, "elsewhere");
        // Move thread back onto modelSelection, then resumeQueuedRuns hits the earlier limit on
        // modelSelection and holds both pinned-old and newer-good with queueHoldReason: "usageLimit".
        yield* orchestrator.dispatch({
          type: "provider.switch",
          commandId: CommandId.make(`${threadId}:back-to-limited`),
          threadId,
          modelSelection,
        });
        const heldBefore = (yield* orchestrator.getThreadProjection(threadId)).runs;
        assert.equal(
          heldBefore.find((run) => run.userMessageId === MessageId.make(`${threadId}:pinned-old`))
            ?.queueHoldReason,
          "usageLimit",
        );
        assert.equal(
          heldBefore.find((run) => run.userMessageId === MessageId.make(`${threadId}:newer-good`))
            ?.queueHoldReason,
          "usageLimit",
        );
        // Now t3_thread_configure switches off the limited provider to switchedSelection.
        yield* orchestrator.dispatch({
          type: "provider.switch",
          commandId: CommandId.make(`${threadId}:switch-to-room`),
          threadId,
          modelSelection: switchedSelection,
        });
        const after = (yield* orchestrator.getThreadProjection(threadId)).runs;
        const head = after.find(
          (run) => run.userMessageId === MessageId.make(`${threadId}:pinned-old`),
        );
        const tail = after.find(
          (run) => run.userMessageId === MessageId.make(`${threadId}:newer-good`),
        );
        assert.equal(head?.status, "starting");
        assert.deepEqual(head?.modelSelection, switchedSelection);
        assert.equal(tail?.status, "queued");
        assert.isUndefined(tail?.queueHoldReason);
      }),
  );

  it.effect(
    "a configured move to another quota bucket on the same seat rebinds and starts held runs",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-28T01:20:00.000Z"));
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make("queued-after-limit:same-seat-other-bucket");
        const bucketLimited = { instanceId: alternateInstanceId, model: "claude-sonnet-5-5" };
        const bucketWithRoom = { instanceId: alternateInstanceId, model: "gemini-4-neon" };
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`${threadId}:create`),
          threadId,
          createdBy: "user",
          creationSource: "web",
          projectId: ProjectId.make(`${threadId}:project`),
          title: "Same seat other bucket",
          modelSelection: bucketLimited,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`${threadId}:limited`),
          threadId,
          messageId: MessageId.make(`${threadId}:limited`),
          text: "limited",
          attachments: [],
          createdBy: "agent",
          creationSource: "mcp",
          modelSelection: bucketLimited,
          dispatchMode: { type: "start_immediately" },
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`${threadId}:queued`),
          threadId,
          messageId: MessageId.make(`${threadId}:queued`),
          text: "queued",
          attachments: [],
          createdBy: "agent",
          creationSource: "mcp",
          modelSelection: bucketLimited,
          dispatchMode: { type: "queue_after_active" },
        });
        const [limited] = (yield* orchestrator.getThreadProjection(threadId)).runs;
        const now = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`${threadId}:error`),
              type: "turn-item.updated",
              threadId,
              runId: limited!.id,
              nodeId: limited!.rootNodeId!,
              providerInstanceId: limited!.providerInstanceId,
              occurredAt: now,
              payload: {
                id: TurnItemId.make(`${threadId}:error`),
                type: "error",
                threadId,
                runId: limited!.id,
                nodeId: limited!.rootNodeId!,
                providerThreadId: limited!.providerThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 2,
                status: "failed",
                title: "Usage limit",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                failure: {
                  class: "usage_limit",
                  message: "Claude bucket exhausted",
                  code: "RESOURCE_EXHAUSTED",
                  retryable: true,
                  resetAt: DateTime.formatIso(DateTime.add(now, { hours: 4 })),
                },
              },
            },
            {
              id: EventId.make(`${threadId}:failed`),
              type: "run.updated",
              threadId,
              runId: limited!.id,
              providerInstanceId: limited!.providerInstanceId,
              occurredAt: now,
              payload: { ...limited!, status: "failed", completedAt: now },
            },
          ],
        });
        yield* orchestrator.resumeQueuedRuns;
        const before = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.userMessageId === MessageId.make(`${threadId}:queued`),
        );
        assert.equal(before?.queueHoldReason, "usageLimit");
        // t3_thread_configure switches to Gemini on the same seat (separate quota bucket).
        yield* orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make(`${threadId}:switch-bucket`),
          threadId,
          modelSelection: bucketWithRoom,
        });
        const after = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.userMessageId === MessageId.make(`${threadId}:queued`),
        );
        assert.equal(after?.status, "starting");
        assert.deepEqual(after?.modelSelection, bucketWithRoom);
        assert.isUndefined(after?.queueHoldReason);
      }),
  );

  // Review of the first fix: a web pick on another seat goes out with the next message, and
  // t3_thread_send can name a model too; neither moved the runs pinned to the limited seat.
  it.effect.each([
    ["the user's web message", "user", "web"],
    ["an agent's t3_thread_send", "agent", "mcp"],
  ] as const)(
    "%s on another seat takes the runs the limit held along",
    ([, createdBy, creationSource]) =>
      Effect.gen(function* () {
        const { orchestrator, threadId, queuedRun } = yield* limitedWithQueue(
          `message-${creationSource}`,
        );
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`${threadId}:switch`),
          threadId,
          messageId: MessageId.make(`${threadId}:switch`),
          text: "switch",
          attachments: [],
          createdBy,
          creationSource,
          modelSelection: switchedSelection,
          dispatchMode: { type: "start_immediately" },
        });
        assert.deepEqual((yield* queuedRun())?.modelSelection, switchedSelection);
        yield* complete(threadId, "switch");
        yield* orchestrator.resumeQueuedRuns;
        const started = yield* queuedRun();
        assert.equal(started?.status, "starting");
        assert.deepEqual(started?.modelSelection, switchedSelection);
      }),
  );

  // Review of the second fix: a pick made while the limited run was still running waits as the
  // pending selection, and applying it later must still take the runs off the seat it leaves.
  it.effect("a pick made while the run ran takes the runs along once the limit hits", () =>
    Effect.gen(function* () {
      const { orchestrator, threadId, queuedRun } = yield* limitedWithQueue(
        "pending-pick",
        [],
        switchedSelection,
      );
      // The run end applies the pending pick; Send all applies it too, whichever comes first.
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make(`${threadId}:send-all`),
        threadId,
      });
      const started = yield* queuedRun();
      assert.equal(started?.status, "starting");
      assert.deepEqual(started?.modelSelection, switchedSelection);
      assert.deepEqual(
        (yield* orchestrator.getThreadProjection(threadId)).thread.modelSelection,
        switchedSelection,
      );
    }),
  );

  it.effect("a pick of another model on the limited seat keeps the queued pins", () =>
    Effect.gen(function* () {
      const { orchestrator, threadId, queuedRun } = yield* limitedWithQueue("same-seat");
      yield* orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make(`${threadId}:pick`),
        threadId,
        modelSelection: { instanceId: modelSelection.instanceId, model: "gpt-5.5" },
      });
      const kept = yield* queuedRun();
      assert.equal(kept?.status, "queued");
      assert.deepEqual(kept?.modelSelection, modelSelection);
    }),
  );

  it.effect("runs on the limited seat follow the thread off it whatever their model", () =>
    Effect.gen(function* () {
      const otherModel = { instanceId: modelSelection.instanceId, model: "gpt-5.3" };
      const elsewhere = { instanceId: claudeInstanceId, model: "claude-haiku" };
      const { orchestrator, threadId, queuedRun } = yield* limitedWithQueue("other-model", [
        ["other-model", otherModel],
        ["elsewhere", elsewhere],
      ]);
      const runFor = (name: string) =>
        orchestrator
          .getThreadProjection(threadId)
          .pipe(
            Effect.map((projection) =>
              projection.runs.find(
                (run) => run.userMessageId === MessageId.make(`${threadId}:${name}`),
              ),
            ),
          );
      assert.equal((yield* runFor("elsewhere"))?.queueHoldReason, "usageLimit");
      yield* orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make(`${threadId}:move`),
        threadId,
        modelSelection: switchedSelection,
      });
      assert.deepEqual((yield* queuedRun())?.modelSelection, switchedSelection);
      assert.deepEqual((yield* runFor("other-model"))?.modelSelection, switchedSelection);
      // A run held by the limit but pinned to another seat keeps its pick.
      assert.deepEqual((yield* runFor("elsewhere"))?.modelSelection, elsewhere);
    }),
  );

  const agentSend = (threadId: ThreadId, name: string, selection?: ModelSelection) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`${threadId}:${name}`),
        threadId,
        messageId: MessageId.make(`${threadId}:${name}`),
        text: "from another session",
        attachments: [],
        createdBy: "agent",
        creationSource: "mcp",
        ...(selection === undefined ? {} : { modelSelection: selection }),
        dispatchMode: { type: "start_immediately" },
      });
      return (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (candidate) => candidate.userMessageId === MessageId.make(`${threadId}:${name}`),
      );
    });

  // Dotfiles, 9 Dec: agents' sends to a thread whose Antigravity seat was out until the 14th
  // each started a run that failed on the spent seat, and the limit was lost behind it.
  it.effect("an agent's message waits behind a limit whose reset is ahead, armed to resume", () =>
    Effect.gen(function* () {
      const { orchestrator, threadId } = yield* limitedWithQueue("agent-send");
      const run = yield* agentSend(threadId, "agent");
      assert.equal(run?.status, "queued");
      assert.equal(run?.queueHoldReason, "usageLimit");
      // It used to fail where the user saw it, so it must not wait past the reset.
      const { thread, runs } = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(thread.limitRecovery?.autoResume, true);
      assert.equal(thread.limitRecovery?.runId, runs[0]?.id);
    }),
  );

  // Review, 9 Dec: the pending pick's clear replaced the whole thread after the arm and wiped
  // it. A pick stays pending at a held send while the last started run awaits its checkpoint.
  it.effect("a held send's pick clear and recovery arm commit one merged thread", () =>
    Effect.gen(function* () {
      const { orchestrator, threadId } = yield* limitedWithQueue("merged-thread");
      const { thread, runs } = yield* orchestrator.getThreadProjection(threadId);
      const now = yield* DateTime.now;
      const updates = Orchestrator.queuedThreadUpdates({
        thread: { ...thread, pendingModelSelection: switchedSelection },
        clearsPendingPick: true,
        heldBehindLimit: { run: runs[0]!, resetAt: DateTime.formatIso(now) },
        commandId: CommandId.make(`${threadId}:agent`),
        now,
      });
      assert.deepEqual(
        updates.map((update) => update.type),
        ["thread.model-selection-updated", "thread.metadata-updated"],
      );
      const committed = updates.at(-1)!.thread;
      assert.isNull(committed.pendingModelSelection ?? null);
      assert.equal(committed.limitRecovery?.autoResume, true);
      assert.equal(committed.limitRecovery?.runId, runs[0]!.id);
    }),
  );

  it.effect("an agent's message for another model on the limited seat starts", () =>
    Effect.gen(function* () {
      const { threadId } = yield* limitedWithQueue("agent-other-model");
      const run = yield* agentSend(threadId, "agent", {
        instanceId: modelSelection.instanceId,
        model: "gpt-5.3",
      });
      assert.equal(run?.status, "starting");
    }),
  );

  it.effect("an agent's message after the reset queues behind messages still held", () =>
    Effect.gen(function* () {
      const { threadId } = yield* limitedWithQueue("agent-after-reset");
      yield* TestClock.adjust("2 hours");
      const run = yield* agentSend(threadId, "agent");
      assert.equal(run?.status, "queued");
      assert.equal(run?.queueHoldReason, "usageLimit");
    }),
  );

  it.effect("a person's send after the reset queues behind messages the limit still holds", () =>
    Effect.gen(function* () {
      const { orchestrator, threadId, send } = yield* limitedWithQueue("user-after-reset");
      yield* TestClock.adjust("2 hours");
      yield* send("after-reset", modelSelection, "start_immediately");
      const runs = (yield* orchestrator.getThreadProjection(threadId)).runs;
      const queued = runs.find(
        (candidate) => candidate.userMessageId === MessageId.make(`${threadId}:queued`),
      );
      const late = runs.find(
        (candidate) => candidate.userMessageId === MessageId.make(`${threadId}:after-reset`),
      );
      assert.equal(late?.status, "queued");
      assert.isTrue(
        (late?.queuePosition ?? late?.ordinal ?? 0) >
          (queued?.queuePosition ?? queued?.ordinal ?? 0),
      );
    }),
  );

  it.effect("a person's send retries the limited seat even when its readings show it spent", () =>
    Effect.gen(function* () {
      const { orchestrator, threadId, send } = yield* limitedWithQueue("user-send");
      spentSeats.add(`${modelSelection.instanceId}/${modelSelection.model}`);
      yield* send("retry", modelSelection, "start_immediately");
      spentSeats.clear();
      const run = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (candidate) => candidate.userMessageId === MessageId.make(`${threadId}:retry`),
      );
      assert.equal(run?.status, "starting");
    }),
  );

  it.effect("a user's release of a run pinned to a seat its readings show spent waits", () =>
    Effect.gen(function* () {
      const { orchestrator, threadId, queuedRun, send } = yield* limitedWithQueue("release");
      // A turn on another seat takes the held run along.
      yield* send("switch", switchedSelection, "start_immediately");
      // Queued for the limited seat after the thread left it, so it keeps that pick.
      yield* send("pinned", modelSelection, "queue_after_active");
      yield* complete(threadId, "switch");
      yield* orchestrator.resumeQueuedRuns;
      assert.deepEqual((yield* queuedRun())?.modelSelection, switchedSelection);
      yield* complete(threadId, "queued");
      spentSeats.add(`${modelSelection.instanceId}/${modelSelection.model}`);
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make(`${threadId}:resume`),
        threadId,
      });
      const held = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.userMessageId === MessageId.make(`${threadId}:pinned`),
      );
      assert.equal(held?.status, "queued");
      assert.equal(held?.queueHoldReason, "usageLimit");
      assert.deepEqual(held?.modelSelection, modelSelection);
      spentSeats.clear();
    }),
  );
});

// Dotfiles, 19 Dec: the thread's Claude seat was refused by Anthropic ("Claude Code can't use
// your Claude subscription"). Every t3_thread_send started a turn that failed on it at once, and
// the stop notice, itself a message, started one every sweep: 104 failed turns in 8.5 minutes.
type MessageDispatch = Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;

it.layer(layerTest)("sends to a thread whose seat refused it", (it) => {
  const refusedThread = (name: string) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make(`seat-refused:${name}`);
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`${threadId}:create`),
        threadId,
        createdBy: "user",
        creationSource: "web",
        projectId: ProjectId.make(`${threadId}:project`),
        title: "Seat refused",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`${threadId}:first`),
        threadId,
        messageId: MessageId.make(`${threadId}:first`),
        text: "first",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        dispatchMode: { type: "start_immediately" },
      });
      const [refused] = (yield* orchestrator.getThreadProjection(threadId)).runs;
      const now = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(`${threadId}:error`),
            type: "turn-item.updated",
            threadId,
            runId: refused!.id,
            nodeId: refused!.rootNodeId!,
            providerInstanceId: refused!.providerInstanceId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make(`${threadId}:error`),
              type: "error",
              threadId,
              runId: refused!.id,
              nodeId: refused!.rootNodeId!,
              providerThreadId: refused!.providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 2,
              status: "failed",
              title: "Seat unavailable",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              failure: {
                class: "seat_unavailable",
                message: "Claude Code can't use your Claude subscription",
                code: null,
                retryable: false,
              },
            },
          },
          {
            id: EventId.make(`${threadId}:failed`),
            type: "run.updated",
            threadId,
            runId: refused!.id,
            providerInstanceId: refused!.providerInstanceId,
            occurredAt: now,
            payload: { ...refused!, status: "failed", completedAt: now },
          },
        ],
      });
      const send = (
        name: string,
        from: Pick<MessageDispatch, "createdBy" | "creationSource">,
        extra: Partial<MessageDispatch> = {},
      ) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`${threadId}:${name}`),
          threadId,
          messageId: MessageId.make(`${threadId}:${name}`),
          text: name,
          attachments: [],
          ...from,
          dispatchMode: { type: "start_immediately" },
          ...extra,
        });
      const runs = () =>
        orchestrator
          .getThreadProjection(threadId)
          .pipe(Effect.map((projection) => projection.runs));
      const runOf = (name: string) =>
        runs().pipe(
          Effect.map((all) =>
            all.find((run) => run.userMessageId === MessageId.make(`${threadId}:${name}`)),
          ),
        );
      return { orchestrator, threadId, refused: refused!, send, runs, runOf };
    });

  it.effect("three agent sends start no turn and the stop notice is written once", () =>
    Effect.gen(function* () {
      const { orchestrator, threadId, refused, send, runs } = yield* refusedThread("three");
      const recordStopNotice = yield* RunStopNotice.make.pipe(
        Effect.provide(IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer))),
      );
      const notice = {
        threadId,
        runId: refused.id,
        signal: "seat-failure-stop",
        title: "Thread stopped",
        message: "No live seat can run it.",
      };
      for (const name of ["send-1", "send-2", "send-3"]) {
        yield* send(name, { createdBy: "agent", creationSource: "mcp" });
        // Each send wakes the recovery sweep, which finds the same failed run every time.
        yield* recordStopNotice(notice);
      }
      const all = yield* runs();
      assert.deepEqual(
        all.filter((run) => run.status !== "queued").map((run) => run.id),
        [refused.id],
      );
      assert.deepEqual(
        all.filter((run) => run.status === "queued").map((run) => run.queueHoldReason),
        ["failure", "failure", "failure"],
      );
      const notices = (yield* orchestrator.getThreadProjection(threadId)).turnItems.filter(
        (item) => item.type === "system_notice",
      );
      assert.lengthOf(notices, 1);
      assert.equal(notices[0]?.runId, refused.id);
    }),
  );

  it.effect("a scheduled send waits too, and one on another model starts", () =>
    Effect.gen(function* () {
      const { threadId, send, runOf } = yield* refusedThread("siblings");
      yield* send(
        "scheduled",
        { createdBy: "user", creationSource: "server" },
        { scheduledTaskId: ScheduledTaskId.make(`scheduled-task:${threadId}`) },
      );
      assert.equal((yield* runOf("scheduled"))?.status, "queued");
      yield* send(
        "other-model",
        { createdBy: "agent", creationSource: "mcp" },
        { modelSelection: { instanceId: modelSelection.instanceId, model: "gpt-5.3" } },
      );
      assert.equal((yield* runOf("other-model"))?.status, "starting");
    }),
  );

  it.effect("a person's send also waits on the refused seat", () =>
    Effect.gen(function* () {
      const { send, runOf } = yield* refusedThread("person");
      yield* send("agent", { createdBy: "agent", creationSource: "mcp" });
      yield* send("person", { createdBy: "user", creationSource: "web" });
      assert.equal((yield* runOf("agent"))?.queueHeld, true);
      assert.equal((yield* runOf("person"))?.status, "queued");
      assert.equal((yield* runOf("person"))?.queueHeld, true);
    }),
  );

  it.effect.each([false, true])(
    "a model change releases the queue unless Stop reached it (%s)",
    (stopped) =>
      Effect.gen(function* () {
        const { orchestrator, threadId, refused, send, runOf } = yield* refusedThread(
          stopped ? "stopped" : "reconfigured",
        );
        yield* send("person", { createdBy: "user", creationSource: "web" });
        if (stopped) {
          yield* orchestrator.dispatch({
            type: "thread.stop",
            commandId: CommandId.make(`${threadId}:stop`),
            threadId,
          });
        }
        yield* orchestrator.dispatch({
          type: "provider.switch",
          commandId: CommandId.make(`${threadId}:change-model`),
          threadId,
          modelSelection: { ...modelSelection, model: "gpt-5.3" },
        });
        const resume = yield* Effect.exit(
          send(
            "resume",
            { createdBy: "agent", creationSource: "server" },
            { manualContinuationOfRunId: refused.id },
          ),
        );
        assert.equal(Exit.isSuccess(resume), !stopped);
        const queued = yield* runOf("person");
        assert.equal(queued?.status, "queued");
        assert.equal(queued?.queueHeld === true, stopped);
      }),
  );
});

it.layer(layerTest)("composer pick basis", (it) => {
  const pickA = { instanceId: modelSelection.instanceId, model: "gpt-pick-a" } as const;
  const pickB = { instanceId: modelSelection.instanceId, model: "gpt-pick-b" } as const;
  const seat = { instanceId: alternateInstanceId, model: modelSelection.model } as const;

  const createThread = (name: string) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make(`pick-basis:${name}`);
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`${threadId}:create`),
        threadId,
        createdBy: "user",
        creationSource: "web",
        projectId: ProjectId.make(`${threadId}:project`),
        title: "Pick basis",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
      });
      return threadId;
    });

  const send = (
    threadId: ThreadId,
    name: string,
    input: {
      readonly pick?: ModelSelection;
      readonly basis?: ModelSelection;
      readonly queue?: boolean;
      readonly creationSource?: "web" | "mobile";
    } = {},
  ) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`${threadId}:${name}`),
        threadId,
        messageId: MessageId.make(`${threadId}:${name}`),
        text: name,
        attachments: [],
        createdBy: "user",
        creationSource: input.creationSource ?? "web",
        ...(input.pick === undefined ? {} : { modelSelection: input.pick }),
        ...(input.basis === undefined ? {} : { modelPickBasis: input.basis }),
        dispatchMode: { type: input.queue === true ? "queue_after_active" : "start_immediately" },
      });
    });

  const runFor = (threadId: ThreadId, name: string) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const run = projection.runs.find(
        (candidate) => candidate.userMessageId === MessageId.make(`${threadId}:${name}`),
      );
      assert.isDefined(run);
      return { run: run!, thread: projection.thread };
    });

  const complete = (threadId: ThreadId, name: string) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const { run } = yield* runFor(threadId, name);
      const now = yield* DateTime.now;
      yield* sink.write({
        events: [
          {
            id: EventId.make(`${threadId}:${name}:completed`),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "completed", completedAt: now },
          },
        ],
      });
      yield* orchestrator.resumeQueuedRuns;
    });

  const moveSeat = (threadId: ThreadId) =>
    Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
      orchestrator.dispatch({
        type: "provider.switch",
        commandId: CommandId.make(`${threadId}:seat-move`),
        threadId,
        modelSelection: seat,
      }),
    );

  it.effect("runs a pick made before a seat move on the seat the thread moved to", () =>
    Effect.gen(function* () {
      const threadId = yield* createThread("seat-move-stale");
      yield* moveSeat(threadId);
      yield* send(threadId, "stale", { pick: pickA, basis: modelSelection });
      const { run, thread } = yield* runFor(threadId, "stale");
      assert.deepEqual(run.modelSelection, seat);
      assert.deepEqual(run.ignoredModelPick, pickA);
      assert.deepEqual(run.fullModelPick, pickA);
      assert.equal(run.fullModelPickReason, "stale_pick");
      assert.deepEqual(thread.modelSelection, seat);
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const userMessage = projection.turnItems.find(
        (item) =>
          item.type === "user_message" && item.messageId === MessageId.make(`${threadId}:stale`),
      );
      assert.isDefined(userMessage);
      assert.deepEqual(userMessage?.type === "user_message" ? userMessage.fullPick : undefined, {
        from: pickA,
        to: seat,
        reason: "stale_pick",
      });
    }),
  );

  it.effect("applies a pick made after the seat move", () =>
    Effect.gen(function* () {
      const threadId = yield* createThread("seat-move-fresh");
      yield* moveSeat(threadId);
      yield* send(threadId, "fresh", { pick: pickA, basis: seat });
      const { run, thread } = yield* runFor(threadId, "fresh");
      assert.deepEqual(run.modelSelection, pickA);
      assert.isUndefined(run.ignoredModelPick);
      assert.deepEqual(thread.modelSelection, pickA);
    }),
  );

  it.effect.each([
    ["the model the composer showed", modelSelection],
    ["the earlier queued pick", pickA],
  ] as const)("applies queued picks in order when the later one is based on %s", ([, basis]) =>
    Effect.gen(function* () {
      const threadId = yield* createThread(`chain:${basis.model}`);
      yield* send(threadId, "active");
      yield* send(threadId, "a", { pick: pickA, basis: modelSelection, queue: true });
      yield* send(threadId, "b", { pick: pickB, basis, queue: true });
      yield* complete(threadId, "active");
      assert.deepEqual((yield* runFor(threadId, "a")).run.modelSelection, pickA);
      yield* complete(threadId, "a");
      const { run } = yield* runFor(threadId, "b");
      assert.equal(run.status, "starting");
      assert.deepEqual(run.modelSelection, pickB);
      assert.isUndefined(run.ignoredModelPick);
    }),
  );

  it.effect("applies a held pick based on the earlier held pick that already started", () =>
    Effect.gen(function* () {
      const threadId = yield* createThread("held-chain");
      yield* send(threadId, "a", { pick: pickA, basis: modelSelection, creationSource: "mobile" });
      yield* send(threadId, "b", { pick: pickB, basis: pickA, creationSource: "mobile" });
      yield* complete(threadId, "a");
      assert.deepEqual((yield* runFor(threadId, "b")).run.modelSelection, pickB);
    }),
  );

  it.effect("runs an Outbox message delivered after a seat move on the new seat", () =>
    Effect.gen(function* () {
      const threadId = yield* createThread("outbox-after-move");
      yield* send(threadId, "active");
      yield* moveSeat(threadId);
      yield* send(threadId, "offline", {
        pick: pickA,
        basis: modelSelection,
        queue: true,
        creationSource: "mobile",
      });
      yield* complete(threadId, "active");
      const { run } = yield* runFor(threadId, "offline");
      assert.equal(run.status, "starting");
      assert.deepEqual(run.modelSelection, seat);
      assert.deepEqual(run.ignoredModelPick, pickA);
    }),
  );

  it.effect("runs a queued pick on the seat the thread moved to before the run started", () =>
    Effect.gen(function* () {
      const threadId = yield* createThread("queued-then-move");
      yield* send(threadId, "active");
      yield* send(threadId, "queued", { pick: pickA, basis: modelSelection, queue: true });
      yield* moveSeat(threadId);
      yield* complete(threadId, "active");
      const { run } = yield* runFor(threadId, "queued");
      assert.equal(run.status, "starting");
      assert.deepEqual(run.modelSelection, seat);
      assert.deepEqual(run.ignoredModelPick, pickA);
    }),
  );

  it.effect("runs a pick made before an agent configured the thread on the configured model", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = yield* createThread("configured");
      yield* orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make(`${threadId}:configure`),
        threadId,
        modelSelection: pickB,
      });
      yield* send(threadId, "stale", { pick: pickA, basis: modelSelection });
      const { run } = yield* runFor(threadId, "stale");
      assert.deepEqual(run.modelSelection, pickB);
      assert.deepEqual(run.ignoredModelPick, pickA);
    }),
  );

  it.effect("applies a pick queued after a seat move behind an earlier pick that lapses", () =>
    Effect.gen(function* () {
      const threadId = yield* createThread("lapsed-ahead");
      yield* send(threadId, "active");
      yield* send(threadId, "a", { pick: pickA, basis: modelSelection, queue: true });
      yield* moveSeat(threadId);
      yield* send(threadId, "b", { pick: pickB, basis: seat, queue: true });
      yield* complete(threadId, "active");
      const a = (yield* runFor(threadId, "a")).run;
      assert.deepEqual(a.modelSelection, seat);
      assert.deepEqual(a.ignoredModelPick, pickA);
      yield* complete(threadId, "a");
      const b = (yield* runFor(threadId, "b")).run;
      assert.deepEqual(b.modelSelection, pickB);
      assert.isUndefined(b.ignoredModelPick);
    }),
  );

  it.effect.each([
    ["applies a pick edited in after the seat move", "seen", true],
    ["runs a pick edited in over the pre-move model on the moved seat", "stale", false],
  ] as const)("%s", ([, name, applies]) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = yield* createThread(`edit:${name}`);
      yield* send(threadId, "active");
      yield* send(threadId, "queued", { pick: pickA, basis: modelSelection, queue: true });
      yield* moveSeat(threadId);
      const { run } = yield* runFor(threadId, "queued");
      yield* orchestrator.dispatch({
        type: "queued-run.edit",
        commandId: CommandId.make(`${threadId}:edit`),
        threadId,
        runId: run.id,
        text: "edited",
        modelSelection: pickB,
        modelPickBasis: applies ? seat : modelSelection,
      });
      yield* complete(threadId, "active");
      const started = (yield* runFor(threadId, "queued")).run;
      assert.equal(started.status, "starting");
      assert.deepEqual(started.modelSelection, applies ? pickB : seat);
      if (applies) assert.isUndefined(started.ignoredModelPick);
      else assert.deepEqual(started.ignoredModelPick, pickB);
    }),
  );

  it.effect(
    "applies a pick whose basis spells fast mode off where the thread leaves it unset",
    () =>
      Effect.gen(function* () {
        const threadId = yield* createThread("fast-mode-off");
        yield* send(threadId, "fresh", {
          pick: pickA,
          basis: { ...modelSelection, options: [{ id: "fastMode", value: false }] },
        });
        const { run } = yield* runFor(threadId, "fresh");
        assert.deepEqual(run.modelSelection, pickA);
        assert.isUndefined(run.ignoredModelPick);
      }),
  );
});
