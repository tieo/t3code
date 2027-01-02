import { makeMessage, messageUpdatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { managedPolicyDeniedMessage } from "@t3tools/contracts/managedPolicy";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import {
  ORCHESTRATOR_MCP_WAIT_YIELD_NEXT,
  OrchestratorMcpThreadListItem,
  type T3JobId,
} from "@t3tools/contracts/orchestratorMcp";
import { AgentScope } from "@t3tools/shared/AgentScope";
import { Project } from "@t3tools/contracts/project";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { SourceControlCloneRepositoryInput } from "@t3tools/contracts/sourceControl";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { expect, it } from "@effect/vitest";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as McpSchema from "effect/ai/McpSchema";
import * as Schema from "effect/Schema";
import * as McpServer from "effect/ai/McpServer";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as AssetSigner from "../assets/AssetSigner.ts";
import { createPendingAttachmentId } from "../attachmentStore.ts";
import * as Jobs from "../jobs/Jobs.ts";
import { JOB_FILES } from "../jobs/jobRunner.ts";
import * as ServerHttp from "../http.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as AgentSessionImporter from "../project/AgentSessionImporter.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type { ProjectionTimelinePageOptions } from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box");
const boxProject = ProjectId.make("project:box");
const boxThread = ThreadId.make("thread:box-auto");
const boxRun = RunId.make("run:box-auto");

/** What B's thread service was asked to do. */
interface Seen {
  readonly waitStarted?: Deferred.Deferred<void>;
  readonly sends: ReadonlyArray<ThreadManagement.ThreadManagementSendInput>;
  readonly waits: ReadonlyArray<ThreadManagement.ThreadManagementWaitInput>;
  readonly reads: ReadonlyArray<ProjectionTimelinePageOptions>;
  readonly launches: ReadonlyArray<ThreadLaunch.ThreadLaunchInput>;
  readonly projects: ReadonlyArray<ProjectService.ProjectCreateInput>;
  readonly clones: ReadonlyArray<SourceControlCloneRepositoryInput>;
  /** Commands dispatched and delegated-task stops, as `<type> <threadId>`. */
  readonly stops: ReadonlyArray<string>;
}
const nothingSeen: Seen = {
  sends: [],
  waits: [],
  reads: [],
  launches: [],
  projects: [],
  clones: [],
  stops: [],
};

const makeRun = (threadId: ThreadId, status: OrchestrationV2Run["status"]): OrchestrationV2Run => ({
  id: boxRun,
  threadId,
  ordinal: 1,
  providerInstanceId: ProviderInstanceId.make("codex"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  providerThreadId: null,
  userMessageId: MessageId.make(`msg:${threadId}:1`),
  rootNodeId: null,
  activeAttemptId: null,
  status,
  requestedAt: DateTime.makeUnsafe(0),
  startedAt: null,
  completedAt: null,
  checkpointId: null,
  contextHandoffId: null,
});

/** Real OrchestrationV2 + SQLite core for either the box or the laptop. */
const layerOrchestrationCore = (name: string) => {
  const layerDatabase = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
  const layerStores = Layer.mergeAll(
    layerDatabase,
    EventStore.layer.pipe(Layer.provide(layerDatabase)),
    ProjectionStore.layer.pipe(Layer.provide(layerDatabase), Layer.provide(NodeCrypto.layer)),
  );
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name },
    ProviderAdapterRegistry.layerFromAdapters([]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      continuationRequests: Layer.succeed(
        ProviderContinuationRequests.ProviderContinuationRequests,
        { offer: () => Effect.void, take: Effect.never },
      ),
    },
  );
  return ThreadManagement.layer.pipe(
    Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
    Layer.provideMerge(EventSink.layer.pipe(Layer.provide(layerStores))),
    Layer.provideMerge(layerStores),
  );
};

/**
 * B's threads on real ThreadManagement + SQLite: one `auto` thread in `boxProject` that the
 * laptop's link started, and the box user's own. Every send, wait, read, and stop is recorded.
 */
const wrapBoxThreads = (seen: Ref.Ref<Seen>, linkSession: Ref.Ref<string>) =>
  Layer.effect(
    ThreadManagement.ThreadManagementService,
    Effect.gen(function* () {
      const real = yield* ThreadManagement.ThreadManagementService;
      const attachLinkOrigin = <T extends { readonly id: ThreadId }>(thread: T): Effect.Effect<T> =>
        thread.id !== boxThread
          ? Effect.succeed(thread)
          : Ref.get(linkSession).pipe(
              Effect.map((sessionId) => ({
                ...thread,
                linkOrigin: { sessionId, label: "T3 Code · Laptop" },
              })),
            );
      return ThreadManagement.ThreadManagementService.of({
        ...real,
        getThreadShell: (threadId) =>
          real
            .getThreadShell(threadId)
            .pipe(
              Effect.flatMap((shell) =>
                shell === null ? Effect.succeed(null) : attachLinkOrigin(shell),
              ),
            ),
        getProjectThreadRecords: (input, kinds, options) =>
          real
            .getProjectThreadRecords(input, kinds, options)
            .pipe(
              Effect.flatMap((records) =>
                attachLinkOrigin(records.thread).pipe(
                  Effect.map((thread) => ({ ...records, thread })),
                ),
              ),
            ),
        getThreadRecords: (threadId, kinds, options) =>
          real
            .getThreadRecords(threadId, kinds, options)
            .pipe(
              Effect.flatMap((records) =>
                attachLinkOrigin(records.thread).pipe(
                  Effect.map((thread) => ({ ...records, thread })),
                ),
              ),
            ),
        listProjectThreads: (input) =>
          real
            .listProjectThreads(input)
            .pipe(Effect.flatMap((threads) => Effect.forEach(threads, attachLinkOrigin))),
        readShellSnapshot: () =>
          real
            .readShellSnapshot()
            .pipe(
              Effect.map(
                Effect.flatMap((snapshot) =>
                  Effect.forEach(snapshot.threads, attachLinkOrigin).pipe(
                    Effect.map((threads) => ({ ...snapshot, threads })),
                  ),
                ),
              ),
            ),
        getTimelinePage: (threadId, options) =>
          Ref.update(seen, (current) => ({ ...current, reads: [...current.reads, options] })).pipe(
            Effect.andThen(real.getTimelinePage(threadId, options)),
          ),
        sendToThread: (input) =>
          Ref.update(seen, (current) => ({ ...current, sends: [...current.sends, input] })).pipe(
            Effect.as({
              dispatch: { sequence: 1, storedEvents: [] },
              message: {
                id: input.messageId,
                threadId: input.threadId,
                runId: boxRun,
                nodeId: null,
                createdBy: "agent" as const,
                creationSource: "mcp" as const,
                role: "user" as const,
                text: input.text,
                attachments: [],
                turnId: null,
                streaming: false,
                createdAt: DateTime.makeUnsafe(0),
                updatedAt: DateTime.makeUnsafe(0),
              },
              run: makeRun(input.threadId, "running"),
              turnItem: null,
              delivery: "started" as const,
              queuePosition: null,
              queueLength: 0,
            }),
          ),
        dispatch: (command) =>
          Ref.update(seen, (current) => ({
            ...current,
            stops: [
              ...current.stops,
              `${command.type} ${"threadId" in command ? command.threadId : ""}`,
            ],
          })).pipe(
            Effect.andThen(
              command.type === "thread.stop"
                ? Effect.succeed({
                    sequence: 1,
                    storedEvents: [
                      {
                        sequence: 1,
                        commandId: command.commandId,
                        event: {
                          id: EventId.make(`event:interrupt:${command.commandId}`),
                          type: "turn-item.updated" as const,
                          threadId: command.threadId,
                          runId: boxRun,
                          occurredAt: DateTime.makeUnsafe(0),
                          payload: {
                            id: TurnItemId.make(`item:interrupt:${command.commandId}`),
                            threadId: command.threadId,
                            runId: boxRun,
                            nodeId: null,
                            providerThreadId: null,
                            providerTurnId: ProviderTurnId.make("provider-turn:box-auto"),
                            nativeItemRef: null,
                            parentItemId: null,
                            ordinal: 1,
                            type: "run_interrupt_request" as const,
                            message: "Interrupt requested",
                            status: "completed" as const,
                            title: null,
                            startedAt: DateTime.makeUnsafe(0),
                            completedAt: DateTime.makeUnsafe(0),
                            updatedAt: DateTime.makeUnsafe(0),
                          },
                        },
                      },
                    ],
                  })
                : real.dispatch(command),
            ),
          ),
        stopDelegatedTasks: (input) =>
          Ref.update(seen, (current) => ({
            ...current,
            stops: [...current.stops, `delegated-tasks.stop ${input.threadId}`],
          })),
        waitForThread: (input) =>
          Effect.gen(function* () {
            const state = yield* Ref.updateAndGet(seen, (current) => ({
              ...current,
              waits: [...current.waits, input],
            }));
            if (state.waitStarted && state.waits.length === 1) {
              yield* Deferred.succeed(state.waitStarted, undefined);
              return yield* Effect.never;
            }
            return {
              threadId: input.threadId,
              run: makeRun(input.threadId, state.waitStarted ? "running" : "completed"),
              timedOut: state.waitStarted !== undefined,
            };
          }),
      });
    }),
  );

/** A server config on a directory that lives as long as the test. */
const tempConfig = (prefix: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix });
    return yield* ServerConfig.layerTest(process.cwd(), baseDir).pipe(Layer.build);
  }).pipe(Effect.provide(NodeServices.layer));

/** B launches whatever it is asked to, and records it. */
const wrapBoxLaunches = (seen: Ref.Ref<Seen>) =>
  Layer.effect(
    ThreadLaunch.ThreadLaunchService,
    Effect.map(ThreadLaunch.ThreadLaunchService, (real) =>
      ThreadLaunch.ThreadLaunchService.of({
        ...real,
        launch: (input) =>
          Ref.update(seen, (current) => ({
            ...current,
            launches: [...current.launches, input],
          })).pipe(
            Effect.as({
              threadId: input.threadId!,
              projection: {
                ...idleThreadProjection({
                  ...liveThreadShell(input.threadId!, {
                    runtimeMode: input.runtimeMode,
                    interactionMode: input.interactionMode,
                  }),
                  projectId: input.projectId,
                  title: input.title,
                  modelSelection: input.modelSelection ?? {
                    instanceId: ProviderInstanceId.make("codex"),
                    model: "gpt-5.4",
                  },
                }),
                runs:
                  input.initialMessage === undefined
                    ? []
                    : [
                        {
                          ...makeRun(input.threadId!, "running"),
                          userMessageId: input.initialMessage.messageId!,
                        },
                      ],
                messages: [{ attachments: input.initialMessage?.attachments ?? [] }] as never,
              },
              resumed: false,
            }),
          ),
      }),
    ),
  );

/** B clones and registers whatever it is asked to, and records it. */
const wrapBoxProjects = (seen: Ref.Ref<Seen>) =>
  Layer.merge(
    Layer.effect(
      ProjectService.ProjectService,
      Effect.map(ProjectService.ProjectService, (real) =>
        ProjectService.ProjectService.of({
          ...real,
          create: (input) =>
            Ref.update(seen, (current) => ({
              ...current,
              projects: [...current.projects, input],
            })).pipe(
              Effect.as({
                id: input.projectId,
                title: input.title,
                workspaceRoot: input.workspaceRoot,
                defaultModelSelection: null,
                scripts: [],
                createdAt: "2026-10-18T00:00:00.000Z",
                updatedAt: "2026-10-18T00:00:00.000Z",
                deletedAt: null,
              }),
            ),
        }),
      ),
    ),
    Layer.effect(
      SourceControlRepositoryService.SourceControlRepositoryService,
      Effect.map(SourceControlRepositoryService.SourceControlRepositoryService, (real) =>
        SourceControlRepositoryService.SourceControlRepositoryService.of({
          ...real,
          cloneRepository: (input) =>
            Ref.update(seen, (current) => ({
              ...current,
              clones: [...current.clones, input],
            })).pipe(
              Effect.as({
                cwd: input.destinationPath,
                remoteUrl: "https://github.com/pingdotgg/t3code.git",
                repository: null,
              }),
            ),
        }),
      ),
    ),
  );

const seedBoxState = (runStatus: OrchestrationV2Run["status"] = "running") =>
  Effect.gen(function* () {
    const projectStore = yield* ProjectStore.ProjectStoreV2;
    yield* projectStore.apply({
      sequence: 1,
      eventId: EventId.make("seed:project:box"),
      aggregateKind: "project",
      aggregateId: boxProject,
      occurredAt: "2026-10-18T00:00:00.000Z",
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId: boxProject,
        title: "t3code",
        workspaceRoot: "/box/t3code",
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-10-18T00:00:00.000Z",
        updatedAt: "2026-10-18T00:00:00.000Z",
      },
    });
    const eventSink = yield* EventSink.EventSinkV2;
    const boxShell = {
      ...liveThreadShell(boxThread, { runtimeMode: "auto" }),
      projectId: boxProject,
    };
    const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
      {
        id: EventId.make("seed:thread:box"),
        type: "thread.created",
        threadId: boxThread,
        occurredAt: DateTime.makeUnsafe(0),
        payload: idleThreadProjection(boxShell).thread,
      },
      {
        id: EventId.make("seed:run:box"),
        type: "run.created",
        threadId: boxThread,
        runId: boxRun,
        occurredAt: DateTime.makeUnsafe(0),
        payload: makeRun(boxThread, runStatus),
      },
    ];
    yield* eventSink.write({ events });
  }).pipe(Layer.effectDiscard, Layer.provide(ProjectStore.layer));

const layerNamedProjectsRoot = Layer.effect(
  ManagedProjectFolders.ManagedProjectFolders,
  Effect.map(ManagedProjectFolders.ManagedProjectFolders, (real) =>
    ManagedProjectFolders.ManagedProjectFolders.of({
      ...real,
      namedProjectsRoot: "/projects",
    }),
  ),
);

/**
 * The orchestrator and project toolkits on B's real `/mcp`, behind its real
 * OAuth. `linkSession` is filled in once A links, so B's fixture thread reads
 * as one that link started.
 */
const serveBox = (
  seen: Ref.Ref<Seen>,
  linkSession: Ref.Ref<string>,
  runStatus?: OrchestrationV2Run["status"],
  jobListInputs?: Ref.Ref<ReadonlyArray<ReadonlyArray<string> | null>>,
) =>
  Effect.gen(function* () {
    // One config and one signer for the tool that signs an upload URL and the route that checks it.
    const config = yield* tempConfig("t3-peer-forwarding-box-");
    const layerConfig = Layer.succeedContext(config);
    const layerBoxSecrets = ServerSecretStore.layer.pipe(
      Layer.provideMerge(layerConfig),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const layerUploads = Layer.succeedContext(
      yield* Layer.mergeAll(AssetSigner.layer, DocumentText.layer).pipe(
        Layer.provide(layerBoxSecrets),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        Layer.build,
      ),
    );
    const layerBoxCore = Layer.succeedContext(
      yield* seedBoxState(runStatus).pipe(
        Layer.provideMerge(
          layerOrchestrationCore("peer-forwarding-box").pipe(
            Layer.provideMerge(layerBoxSecrets),
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
        Layer.build,
      ),
    );
    const layerBoxEnv = Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(box.environmentId),
      getDescriptor: Effect.succeed(box),
    });
    const layerBoxPeerLinks = PeerMcpClient.layer.pipe(
      Layer.provideMerge(PeerLinks.layer),
      Layer.provide(FetchHttpClient.layer),
    );
    const layerBoxSupport = McpToolkitSupport.layerMcpToolkitSupport.pipe(
      Layer.provide(layerBoxPeerLinks),
      Layer.provide(layerBoxEnv),
      Layer.provide(FetchHttpClient.layer),
    );
    const stoppedUnits = yield* Ref.make<ReadonlyArray<string>>([]);
    const layerBoxJobs = Jobs.layer.pipe(
      Layer.provide(layerConfig),
      Layer.provide(layerBoxCore),
      Layer.provide(
        Layer.succeed(AgentScope, {
          ...AgentScope.defaultValue(),
          wrap: () =>
            Effect.succeed({
              command: process.execPath,
              args: ["-e", ""],
              unit: "t3code-job-box.scope",
            }),
          stop: (unit) => Ref.update(stoppedUnits, (units) => [...units, unit]),
        }),
      ),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const boxJobsContext = yield* Layer.build(layerBoxJobs);
    const boxJobs = Context.get(boxJobsContext, Jobs.Jobs);
    const layerBuiltBoxJobs = Layer.succeedContext(boxJobsContext);
    const layerBoxJobsForTools =
      jobListInputs === undefined
        ? layerBuiltBoxJobs
        : Layer.succeed(Jobs.Jobs, {
            ...boxJobs,
            list: (input) =>
              Ref.update(jobListInputs, (recorded) => [
                ...recorded,
                input?.statuses === undefined ? null : [...input.statuses],
              ]).pipe(Effect.andThen(boxJobs.list(input))),
          });
    const tools = Layer.mergeAll(
      McpHttpServer.layerOrchestratorToolkit,
      McpHttpServer.layerProjectRegistration,
      McpHttpServer.layerThreadToolkit,
      McpHttpServer.layerAttachmentToolkit,
    ).pipe(
      Layer.provide(Layer.merge(layerConfig, layerUploads)),
      Layer.provide(layerBoxJobsForTools),
      Layer.provide(wrapBoxThreads(seen, linkSession)),
      Layer.provide(wrapBoxLaunches(seen)),
      Layer.provide(wrapBoxProjects(seen)),
      Layer.provide(layerNamedProjectsRoot),
      Layer.provide(layerBoxSupport),
      Layer.provide(layerBoxCore),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const served = yield* servePeer(box, tools, ServerHttp.layerAttachmentUploadRoute).pipe(
      Effect.provide(Layer.merge(layerConfig, layerUploads)),
    );
    return {
      ...served,
      attachmentsDir: Context.get(config, ServerConfig.ServerConfig).attachmentsDir,
      stateDir: Context.get(config, ServerConfig.ServerConfig).stateDir,
      jobs: Context.get(boxJobsContext, Jobs.Jobs),
      stoppedUnits,
    };
  });

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "peer-forwarding-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "peer-forwarding-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const seedLaptopThreads = Layer.effectDiscard(
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const shells = [
      liveThreadShell(ThreadId.make("thread:laptop-full"), { runtimeMode: "full-access" }),
      liveThreadShell(ThreadId.make("thread:laptop-other"), { runtimeMode: "full-access" }),
      liveThreadShell(ThreadId.make("thread:laptop-plan"), {
        runtimeMode: "full-access",
        interactionMode: "plan",
      }),
      {
        ...liveThreadShell(ThreadId.make("thread:laptop-from-desk"), {
          runtimeMode: "full-access",
        }),
        // Work another environment's link started on this laptop.
        linkOrigin: { sessionId: "session:desk", label: "T3 Code · Desk" },
      },
    ];
    yield* eventSink.write({
      events: shells.flatMap((shell, index): ReadonlyArray<OrchestrationV2DomainEvent> => {
        const runId = RunId.make(`run:laptop:${index}`);
        return [
          {
            id: EventId.make(`seed:laptop:thread:${index}`),
            type: "thread.created",
            threadId: shell.id,
            occurredAt: DateTime.makeUnsafe(0),
            payload: idleThreadProjection(shell).thread,
          },
          {
            id: EventId.make(`seed:laptop:run:${index}`),
            type: "run.created",
            threadId: shell.id,
            runId,
            occurredAt: DateTime.makeUnsafe(0),
            payload: { ...makeRun(shell.id, "running"), id: runId },
          },
        ];
      }),
    });
  }),
);

/**
 * Environment A: its own orchestrator toolkit with forwarding, and a thread
 * caller whose modes the test picks. Its local threads never matter here.
 */
const makeLaptop = Effect.gen(function* () {
  const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
  const layerLaptopCore = layerOrchestrationCore("peer-forwarding-laptop").pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const config = yield* tempConfig("t3-peer-forwarding-laptop-");
  const layerHere = Layer.mergeAll(
    McpHttpServer.layerOrchestratorToolkit,
    McpHttpServer.layerProjectRegistration,
    McpHttpServer.layerThreadToolkit,
  ).pipe(
    Layer.provide(DocumentText.layer),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(layerNamedProjectsRoot),
    Layer.provide(McpToolkitSupport.layerMcpToolkitSupport),
    Layer.provide(seedLaptopThreads),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(PeerForwarding.layer),
    Layer.provide(Layer.succeedContext(linking)),
    Layer.provideMerge(layerLaptopCore),
    Layer.provide(Layer.succeedContext(config)),
    Layer.provide(
      Layer.succeed(
        AgentSessionImporter.AgentSessionImporter,
        AgentSessionImporter.AgentSessionImporter.of({
          importRecentAgentThreads: () => Effect.succeed({ importedCount: 0, skippedCount: 0 }),
          importNativeHistory: () => Effect.succeed(0),
          countFolderSessions: () => Effect.succeed({ importedCount: 0, skippedCount: 0 }),
          scan: Effect.succeed({ candidates: [], scannedAt: "2026-01-01T00:00:00.000Z" }),
        }),
      ),
    ),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.fresh,
  );
  const here = yield* Layer.build(layerHere);
  const server = Context.get(here, McpServer.McpServer);
  const scopeOf = (
    caller: string,
    capabilities: ReadonlySet<McpInvocationContext.McpCapability> = new Set(["orchestration"]),
  ): McpInvocationContext.McpInvocationScope => ({
    environmentId: laptop.environmentId,
    requestNamespace: `provider-session:${caller}`,
    thread: {
      threadId: ThreadId.make(caller),
      providerSessionId: `provider-session:${caller}`,
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
    capabilities,
    issuedAt: 1,
  });
  const call = (
    caller: string,
    name: string,
    args: Record<string, unknown>,
    capabilities?: ReadonlySet<McpInvocationContext.McpCapability>,
  ) =>
    server
      .callTool({ name, arguments: args })
      .pipe(
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          scopeOf(caller, capabilities),
        ),
        Effect.provideService(McpSchema.McpServerClient, mcpClient),
      );
  const callAsClient = (
    name: string,
    args: Record<string, unknown>,
    access: AuthMcpClientAccess = "read-only",
  ) =>
    server.callTool({ name, arguments: args }).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        ...scopeOf("outside-client"),
        requestNamespace: "client:session-1",
        thread: undefined,
        client: { sessionId: "session-1", label: "claude.ai", access },
      }),
      Effect.provideService(McpSchema.McpServerClient, mcpClient),
    );
  return {
    sink: Context.get(here, EventSink.EventSinkV2),
    links: Context.get(linking, PeerLinks.PeerLinks),
    peers: Context.get(linking, PeerMcpClient.PeerMcpClient),
    attachmentsDir: Context.get(config, ServerConfig.ServerConfig).attachmentsDir,
    call,
    callAsClient,
  };
});

const setupLinked = (
  access: AuthMcpClientAccess = "auto",
  runStatus?: OrchestrationV2Run["status"],
  jobListInputs?: Ref.Ref<ReadonlyArray<ReadonlyArray<string> | null>>,
) =>
  Effect.gen(function* () {
    const seen = yield* Ref.make<Seen>(nothingSeen);
    const linkSession = yield* Ref.make("");
    const b = yield* serveBox(seen, linkSession, runStatus, jobListInputs);
    const a = yield* makeLaptop;
    yield* linkTo(a.links, b, access);
    yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);
    return { a, b, seen };
  });

const failureOf = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text" ? JSON.parse(text.text) : undefined;
};

it.effect("the links list says the machine it runs on is left out, not unlinked", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a } = yield* setupLinked("full-access");

      const listed = yield* a.call("thread:laptop-full", "t3_environment_links", {});
      expect(listed.structuredContent).toMatchObject({
        environmentId: laptop.environmentId,
        links: [{ environmentId: box.environmentId }],
        notListed: expect.stringMatching(/\b(this|current|own) (machine|environment)\b/i),
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("an agent here works on a linked environment's threads within its own modes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, seen } = yield* setupLinked("auto");

      const listed = yield* a.call("thread:laptop-full", "t3_environment_links", {});
      expect(listed.structuredContent).toMatchObject({
        environmentId: laptop.environmentId,
        links: [
          { environmentId: box.environmentId, label: "Box", status: "reachable", access: "auto" },
        ],
      });

      const threads = yield* a.call("thread:laptop-full", "t3_thread_list", {
        environmentId: box.environmentId,
        projectId: boxProject,
      });
      expect(threads.isError).toBe(false);
      expect(threads.structuredContent).toMatchObject({
        projectId: boxProject,
        threads: [
          {
            threadId: boxThread,
            runtimeMode: "auto",
            link: `t3-thread://v2/${box.environmentId}/${boxThread}`,
            settledAt: null,
            snoozedUntil: null,
          },
        ],
      });
      const projects = yield* a.call("thread:laptop-full", "t3_project_list", {
        environmentId: box.environmentId,
      });
      expect(projects.structuredContent).toEqual({
        projects: [{ id: boxProject, title: "t3code", workspaceRoot: "/box/t3code" }],
        nextCursor: null,
      });
      expect(JSON.stringify(threads.structuredContent)).not.toMatch(
        /"(latestRunId|settled|snoozed|pinned)"/,
      );

      // An older version there or here refuses a row without every field, so the link carries them.
      const overLink = <S extends Schema.Decoder<unknown>>(tool: string, success: S) =>
        a.peers.call({
          environmentId: box.environmentId,
          tool,
          arguments: tool === "t3_thread_list" ? { projectId: boxProject } : {},
          limits: { runtimeMode: "auto", interactionMode: "default" },
          success,
        });
      const full = yield* overLink(
        "t3_thread_list",
        Schema.Struct({ threads: Schema.Array(OrchestratorMcpThreadListItem) }),
      );
      expect(full.threads).toMatchObject([{ threadId: boxThread, snoozed: false, pinned: false }]);
      yield* overLink("t3_project_list", Schema.Struct({ projects: Schema.Array(Project) }));

      // A full-access agent here is held to the link's `auto` there, which
      // the box's `auto` thread is within.
      const sent = yield* a.call("thread:laptop-full", "t3_thread_send", {
        environmentId: box.environmentId,
        threadId: boxThread,
        message: "Carry on there.",
        clientRequestId: "send-1",
      });
      expect(failureOf(sent)).toBeUndefined();
      expect(sent.structuredContent).toMatchObject({ threadId: boxThread, delivery: "started" });
      // The box records which thread here sent it.
      expect((yield* Ref.get(seen)).sends[0]?.linkedSender).toEqual({
        environmentId: laptop.environmentId,
        threadId: "thread:laptop-full",
        title: "thread:laptop-full",
        receiverLabel: "Box",
      });

      // A plan-mode agent here may not steer that thread there: the box
      // refuses it, because the call carries the agent's own modes.
      const planned = yield* a.call("thread:laptop-plan", "t3_thread_send", {
        environmentId: box.environmentId,
        threadId: boxThread,
        message: "Change course.",
      });
      expect(failureOf(planned)).toMatchObject({ code: "interaction_mode_escalation_denied" });
      expect((yield* Ref.get(seen)).sends).toHaveLength(1);

      // stop=true stops the thread there as its Stop button does: the whole
      // thread and the tasks it delegated, not just the running turn.
      const stopped = yield* a.call("thread:laptop-full", "t3_thread_interrupt", {
        environmentId: box.environmentId,
        threadId: boxThread,
        stop: true,
        clientRequestId: "stop-1",
      });
      expect(stopped.structuredContent).toMatchObject({
        threadId: boxThread,
        runId: boxRun,
        status: "interrupt_requested",
      });
      expect((yield* Ref.get(seen)).stops).toEqual([
        `thread.stop ${boxThread}`,
        `delegated-tasks.stop ${boxThread}`,
      ]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "a policy turning links off stops existing ones from reading threads or probing peers",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const seen = yield* Ref.make<Seen>(nothingSeen);
        const linkSession = yield* Ref.make("");
        const b = yield* serveBox(seen, linkSession);
        const linking = yield* Layer.build(layerLinkingEnvironment(laptop));
        yield* linkTo(Context.get(linking, PeerLinks.PeerLinks), b);
        yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);

        const readThread = Effect.gen(function* () {
          const forwarding = yield* PeerForwarding.PeerForwarding;
          return yield* forwarding.readThread(
            {
              environmentId: laptop.environmentId,
              requestNamespace: "client:test",
              thread: undefined,
              client: { sessionId: "test", label: "Test", access: "full-access" },
              capabilities: new Set(["orchestration"]),
              issuedAt: 1,
            },
            box.environmentId,
            { threadId: boxThread },
          );
        }).pipe(
          Effect.provide(
            PeerForwarding.layer.pipe(
              Layer.provide(
                layerOrchestrationCore("peer-forwarding-policy").pipe(
                  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
                ),
              ),
              Layer.provide(
                ServerConfig.layerTest(process.cwd(), { prefix: "t3-peer-forwarding-read-" }),
              ),
              Layer.provide(NodeServices.layer),
            ),
          ),
        );
        yield* readThread.pipe(Effect.provideContext(linking));

        const policy = {
          organization: "Example Corp",
          lockedSettings: [],
          limits: { linkedEnvironments: false },
        };
        const locked = yield* Layer.build(
          layerLinkingEnvironment(
            laptop,
            Layer.succeed(
              ServerSecretStore.ServerSecretStore,
              Context.get(linking, ServerSecretStore.ServerSecretStore),
            ),
            Layer.succeed(SqlClient.SqlClient, Context.get(linking, SqlClient.SqlClient)),
            ServerSettings.layerTest({}, policy),
          ),
        );
        yield* Ref.set(b.probes, 0);
        yield* Ref.set(b.bearers, []);
        const read = yield* readThread.pipe(Effect.provideContext(locked), Effect.result);
        const links = yield* Context.get(locked, PeerLinks.PeerLinks).list;
        const message = managedPolicyDeniedMessage(policy.organization, "linked environments");
        expect.soft(read).toMatchObject({ _tag: "Failure", failure: { message } });
        expect
          .soft(links)
          .toMatchObject([
            { environmentId: box.environmentId, status: "unreachable", lastError: message },
          ]);
        expect.soft(yield* Ref.get(b.probes)).toBe(0);
        expect(yield* Ref.get(b.bearers)).toHaveLength(0);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a new caller instruction yields a forwarded wait without stopping the peer", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, seen } = yield* setupLinked("auto");
      const waitStarted = yield* Deferred.make<void>();
      yield* Ref.update(seen, (state) => ({ ...state, waitStarted }));
      const waiting = yield* a
        .call("thread:laptop-full", "t3_thread_wait", {
          environmentId: box.environmentId,
          threadId: boxThread,
          runId: boxRun,
          timeoutMs: 45000,
        })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(waitStarted);
      const instruction = makeMessage(
        ThreadId.make("thread:laptop-full"),
        MessageId.make("message:mobile-input"),
        yield* DateTime.now,
        { role: "user", creationSource: "mobile", createdBy: "user", text: "New instruction" },
      );
      yield* a.sink.write({ events: [messageUpdatedEvent("mobile-input", instruction)] });
      const result = yield* Fiber.join(waiting);
      expect(result.structuredContent).toEqual({
        threadId: boxThread,
        runId: boxRun,
        status: "running",
        timedOut: true,
        next: ORCHESTRATOR_MCP_WAIT_YIELD_NEXT,
      });
      const state = yield* Ref.get(seen);
      expect(state.stops).toEqual([]);
      expect(state.waits.map(({ timeoutMs }) => timeoutMs)).toEqual([45000, 1]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("keeps a forwarded wait short and its retries scoped to the caller", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, seen } = yield* setupLinked("auto");

      const overCap = yield* a.call("thread:laptop-full", "t3_thread_wait", {
        environmentId: box.environmentId,
        threadId: boxThread,
        timeoutMs: 600_000,
      });
      expect(failureOf(overCap)).toMatchObject({ code: "invalid_request" });
      expect(failureOf(overCap)?.message).toContain("45000");
      expect((yield* Ref.get(seen)).waits).toEqual([]);

      const waited = yield* a.call("thread:laptop-full", "t3_thread_wait", {
        environmentId: box.environmentId,
        threadId: boxThread,
        timeoutMs: 45_000,
      });
      expect(waited.structuredContent).toEqual({
        threadId: boxThread,
        runId: boxRun,
        status: "completed",
        timedOut: false,
      });
      expect((yield* Ref.get(seen)).waits.map(({ timeoutMs }) => timeoutMs)).toEqual([45_000]);

      const send = (caller: string, clientRequestId: string) =>
        a.call(caller, "t3_thread_send", {
          environmentId: box.environmentId,
          threadId: boxThread,
          message: "Once.",
          clientRequestId,
        });
      yield* send("thread:laptop-full", "same-key");
      yield* send("thread:laptop-full", "same-key");
      yield* send("thread:laptop-other", "same-key");
      const [first, retried, other] = (yield* Ref.get(seen)).sends.map((input) => input.commandId);
      // The box sees every caller here as the one link, so the key is scoped
      // to its caller before it leaves: a retry matches, another agent's same
      // key does not.
      expect(retried).toBe(first);
      expect(other).not.toBe(first);
      expect(first).not.toContain("same-key");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("launches in a linked environment with the caller's modes, retry-safe", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b, seen } = yield* setupLinked("full-access");
      const codex = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };
      const launch = (caller: string, args: Record<string, unknown> = {}) =>
        a.call(caller, "t3_thread_launch", {
          environmentId: box.environmentId,
          projectId: boxProject,
          workspaceStrategy: { type: "root" },
          title: "Run the suite there",
          modelSelection: codex,
          message: "Run the suite.",
          clientRequestId: "launch-1",
          ...args,
        });

      const first = yield* launch("thread:laptop-plan");
      expect(first.isError, failureOf(first)?.message).toBe(false);
      expect(first.structuredContent).toMatchObject({
        projectId: boxProject,
        modelSelection: codex,
      });
      const retried = yield* launch("thread:laptop-plan");
      const [launched, relaunched] = (yield* Ref.get(seen)).launches;
      // The thread there runs with the caller's own modes here, below the
      // link's full access, and a retry asks for the same thread.
      expect(launched).toMatchObject({ runtimeMode: "full-access", interactionMode: "plan" });
      expect(relaunched?.threadId).toBe(launched?.threadId);
      expect(retried.structuredContent).toEqual(first.structuredContent);
      expect(first.structuredContent).not.toHaveProperty("next");

      // An escalation past the caller's own modes is refused here.
      const escalated = yield* launch("thread:laptop-plan", { interactionMode: "default" });
      expect(failureOf(escalated)).toMatchObject({ code: "interaction_mode_escalation_denied" });
      // A pending upload lives here, so it cannot go along.
      yield* Ref.set(b.bearers, []);
      const withUpload = yield* launch("thread:laptop-full", {
        clientRequestId: "launch-2",
        attachments: [
          { type: "image", id: "upload-1", name: "a.png", mimeType: "image/png", sizeBytes: 1 },
        ],
      });
      expect(failureOf(withUpload)).toMatchObject({ code: "invalid_request" });
      expect((yield* Ref.get(seen)).launches).toHaveLength(2);

      // An outside client here has no thread to wake, so it is told how to follow the run there.
      const outside = yield* a.callAsClient(
        "t3_thread_launch",
        {
          environmentId: box.environmentId,
          projectId: boxProject,
          title: "Run the suite there",
          modelSelection: codex,
          message: "Run the suite.",
        },
        "full-access",
      );
      const { threadId, runId, next } = outside.structuredContent as Record<string, string>;
      expect(next).toContain(
        JSON.stringify({
          environmentId: box.environmentId,
          threadId,
          runId,
          untilDelegatedWorkSettled: true,
        }),
      );
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);

/** A pending upload as this machine holds it: staged in its attachments directory, not yet sent. */
const stagePending = Effect.fn("stagePending")(function* (
  dir: string,
  bytes: Uint8Array = PNG,
  declaredSize = bytes.byteLength,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const id = createPendingAttachmentId();
  yield* fileSystem.makeDirectory(dir, { recursive: true });
  yield* fileSystem.writeFile(path.join(dir, `${id}.png`), bytes);
  return { type: "image", id, name: "p.png", mimeType: "image/png", sizeBytes: declaredSize };
});

const heldBy = Effect.fn("heldBy")(function* (dir: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const names = (yield* fileSystem.exists(dir)) ? yield* fileSystem.readDirectory(dir) : [];
  return names.filter((name) => name.startsWith("pending-"));
});

it.effect("carries a pending upload to a linked environment before launching there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const b = yield* serveBox(seen, yield* Ref.make(""));
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "full-access");
      const launch = (attachments: ReadonlyArray<unknown>, clientRequestId: string) =>
        a.call("thread:laptop-full", "t3_thread_launch", {
          environmentId: box.environmentId,
          projectId: boxProject,
          workspaceStrategy: { type: "root" },
          title: "Look at this",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          message: "See the image.",
          clientRequestId,
          attachments,
        });

      const upload = yield* stagePending(a.attachmentsDir);
      const sent = yield* launch([upload], "carry-1");
      expect(failureOf(sent)).toBeUndefined();
      const [launched] = (yield* Ref.get(seen)).launches;
      const [carried] = launched?.initialMessage?.attachments ?? [];
      // The box claimed a file of that size under an id of its own.
      expect(carried).toMatchObject({ type: "image", name: "p.png", sizeBytes: PNG.byteLength });
      expect(carried?.id).not.toBe(upload.id);

      // A retry and a concurrent send of the same file each get an upload of their own there.
      const results = yield* Effect.all(
        [launch([upload], "carry-3"), launch([upload], "carry-4"), launch([upload], "carry-3")],
        { concurrency: "unbounded" },
      );
      expect(results.map((result) => result.isError)).toEqual([false, false, false]);
      const ids = (yield* Ref.get(seen)).launches
        .slice(1)
        .map((l) => l.initialMessage?.attachments?.[0]?.id);
      expect(ids.every((id) => id !== undefined && id !== upload.id)).toBe(true);
      expect(new Set(ids).size).toBe(ids.length);
    }),
  ).pipe(Effect.provide(Layer.merge(NodeHttpServer.layerTest, NodeServices.layer))),
);

it.effect("sends nothing and leaves no upload there when one file cannot be carried", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const b = yield* serveBox(seen, yield* Ref.make(""));
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "full-access");
      const launch = (attachments: ReadonlyArray<unknown>) =>
        a.call("thread:laptop-full", "t3_thread_launch", {
          environmentId: box.environmentId,
          projectId: boxProject,
          workspaceStrategy: { type: "root" },
          title: "Look at this",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          message: "See the images.",
          clientRequestId: "partial-1",
          attachments,
        });

      // The second file holds fewer bytes than it says, after the first already went over.
      const whole = yield* stagePending(a.attachmentsDir);
      const short = yield* stagePending(a.attachmentsDir, PNG, PNG.byteLength + 5);
      const refused = yield* launch([whole, short]);
      expect(failureOf(refused)).toMatchObject({ code: "invalid_request" });
      expect(failureOf(refused)?.message).toContain("nothing was sent");
      expect((yield* Ref.get(seen)).launches).toEqual([]);
      expect(yield* heldBy(b.attachmentsDir)).toEqual([]);

      // A file that is gone here is read as the box's own id, which the box refuses.
      const gone = { ...whole, id: createPendingAttachmentId() };
      yield* (yield* FileSystem.FileSystem).remove(
        (yield* Path.Path).join(a.attachmentsDir, `${whole.id}.png`),
      );
      const unknown = yield* launch([gone]);
      expect(failureOf(unknown)?.message).toContain("cannot be sent");
      expect((yield* Ref.get(seen)).launches).toEqual([]);
    }),
  ).pipe(Effect.provide(Layer.merge(NodeHttpServer.layerTest, NodeServices.layer))),
);

it.effect("tells the agent a sleeping linked environment did not receive the files", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const b = yield* serveBox(seen, yield* Ref.make(""));
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "full-access");
      const upload = yield* stagePending(a.attachmentsDir);
      yield* Ref.set(b.asleep, true);
      const sending = yield* a
        .call("thread:laptop-full", "t3_thread_launch", {
          environmentId: box.environmentId,
          projectId: boxProject,
          title: "Look at this",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          message: "See the image.",
          clientRequestId: "asleep-1",
          attachments: [upload],
        })
        .pipe(Effect.forkScoped);
      yield* Queue.take(b.unanswered);
      yield* TestClock.adjust(Duration.seconds(30));
      const refused = failureOf(yield* Fiber.join(sending));
      expect(refused?.message).toContain("did not run there");
      expect((yield* Ref.get(seen)).launches).toEqual([]);
      expect(yield* heldBy(b.attachmentsDir)).toEqual([]);
      // The file stays here, so the agent can send it again once the box is back.
      expect(yield* heldBy(a.attachmentsDir)).toHaveLength(1);
    }),
  ).pipe(Effect.provide(Layer.merge(NodeHttpServer.layerTest, NodeServices.layer))),
);

it.effect("brings a repository to a linked environment, only through full access", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b, seen } = yield* setupLinked("full-access");
      const clone = { repository: "pingdotgg/t3code", destinationPath: "/home/box/t3code" };
      const register = { title: "t3code", workspaceRoot: "/home/box/t3code" };

      const cloned = yield* a.call("thread:laptop-full", "t3_project_clone", {
        environmentId: box.environmentId,
        ...clone,
      });
      expect(cloned.structuredContent).toMatchObject({ cwd: clone.destinationPath });
      const created = yield* a.call("thread:laptop-full", "t3_project_create", {
        environmentId: box.environmentId,
        ...register,
      });
      expect(created.structuredContent).toMatchObject(register);
      expect((yield* Ref.get(seen)).clones).toEqual([clone]);
      expect((yield* Ref.get(seen)).projects).toMatchObject([register]);

      // A plan-mode agent here may not, and nothing leaves.
      yield* Ref.set(b.bearers, []);
      const planned = yield* a.call("thread:laptop-plan", "t3_project_create", {
        environmentId: box.environmentId,
        ...register,
      });
      expect(failureOf(planned)).toMatchObject({ code: "capability_denied" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);

      // Nor may a full-access agent through a link with less: the box holds it.
      yield* linkTo(a.links, b, "auto");
      for (const [name, args] of [
        ["t3_project_clone", clone],
        ["t3_project_create", register],
      ] as const) {
        const refused = yield* a.call("thread:laptop-full", name, {
          environmentId: box.environmentId,
          ...args,
        });
        const failure = failureOf(refused);
        expect(failure, name).toMatchObject({ code: "capability_denied" });
        // The agent's thread is full access; what holds it is the link's access.
        expect(failure.message, name).toContain("linked environment");
        expect(failure.message, name).not.toContain("calling thread");
      }
      expect((yield* Ref.get(seen)).clones).toHaveLength(1);
      expect((yield* Ref.get(seen)).projects).toHaveLength(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("runs any tool that takes a linked environment there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, seen } = yield* setupLinked("auto");

      const there = yield* a.call("thread:laptop-full", "t3_thread_configure", {
        environmentId: box.environmentId,
        threadId: boxThread,
      });
      expect(there.structuredContent).toMatchObject({ threadId: boxThread, runtimeMode: "auto" });
      const archived = yield* a.call("thread:laptop-full", "t3_thread_organize", {
        environmentId: box.environmentId,
        threadId: boxThread,
        action: "archive",
      });
      expect(archived.isError).toBe(false);
      expect((yield* Ref.get(seen)).stops).toEqual([`thread.archive ${boxThread}`]);
      // A cursorless read from here gets the newest page there, as it does locally.
      const read = yield* a.call("thread:laptop-full", "t3_thread_read", {
        environmentId: box.environmentId,
        threadId: boxThread,
      });
      expect(read.isError).toBe(false);
      const clientRead = yield* a.callAsClient("t3_thread_read", {
        environmentId: box.environmentId,
        threadId: boxThread,
      });
      expect(clientRead.isError).toBe(false);
      expect((yield* Ref.get(seen)).reads).toEqual([
        { beforePosition: Number.MAX_SAFE_INTEGER, limit: 10, view: "messages" },
        { beforePosition: Number.MAX_SAFE_INTEGER, limit: 10, view: "messages" },
      ]);
      // The link carries the full result, which an older version needs; the agent here gets it short.
      const item = {
        environmentId: box.environmentId,
        threadId: boxThread,
        itemId: "turn-item:box",
      };
      const itemRead = yield* a.call("thread:laptop-full", "t3_thread_read", item);
      expect(itemRead.structuredContent).toMatchObject({
        thread: { threadId: boxThread, title: expect.any(String), link: expect.any(String) },
      });
      expect(JSON.stringify(itemRead.structuredContent)).not.toContain('"runtimeMode"');
      const clientItemRead = yield* a.callAsClient("t3_thread_read", item);
      expect(clientItemRead.structuredContent).toMatchObject({ thread: { runtimeMode: "auto" } });

      // This environment's own id keeps the call here.
      const own = yield* a.call("thread:laptop-full", "t3_thread_configure", {
        environmentId: laptop.environmentId,
      });
      expect(own.structuredContent).toMatchObject({
        threadId: "thread:laptop-full",
        runtimeMode: "full-access",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("forwards fields this build does not know to a linked environment untouched", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, seen } = yield* setupLinked("auto", "completed");

      // Neither field is in every build's t3_thread_organize schema: older
      // builds expose only snoozedUntil, newer ones require snoozeReason.
      // Whichever side lags, this environment must neither reject nor strip
      // fields it does not know — the target validates with its own schema.
      const snoozed = yield* a.call("thread:laptop-full", "t3_thread_organize", {
        environmentId: box.environmentId,
        threadId: boxThread,
        action: "snooze",
        snoozeReason: "signal:review-complete",
        futureFieldForParityTest: "pass me through",
      });
      expect(snoozed.isError, failureOf(snoozed)?.message).toBe(false);
      expect((yield* Ref.get(seen)).stops).toEqual([`thread.snooze ${boxThread}`]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("refuses what a linked environment cannot take before anything leaves", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b } = yield* setupLinked("auto");
      yield* Ref.set(b.bearers, []);

      const unknown = yield* a.call("thread:laptop-full", "t3_thread_read", {
        environmentId: EnvironmentId.make("environment-elsewhere"),
        threadId: boxThread,
      });
      expect(failureOf(unknown)).toMatchObject({ code: "invalid_request" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);

      // The box sees only the link's credential, so one that may not control
      // threads here may not reach them there either.
      const previewOnly = new Set<McpInvocationContext.McpCapability>(["preview"]);
      for (const [name, args] of [
        ["t3_environment_links", {}],
        ["t3_project_list", { environmentId: box.environmentId }],
        ["t3_job_list", { environmentId: box.environmentId }],
        [
          "t3_job_stop",
          { environmentId: box.environmentId, jobId: "t3job-0123456789ab" as T3JobId },
        ],
        ["t3_thread_list", { environmentId: box.environmentId, projectId: boxProject }],
        ["t3_thread_read", { environmentId: box.environmentId, threadId: boxThread }],
        ["t3_thread_wait", { environmentId: box.environmentId, threadId: boxThread }],
        [
          "t3_thread_send",
          { environmentId: box.environmentId, threadId: boxThread, message: "Carry on there." },
        ],
        [
          "t3_thread_organize",
          { environmentId: box.environmentId, threadId: boxThread, action: "archive" },
        ],
        [
          "t3_thread_launch",
          {
            environmentId: box.environmentId,
            projectId: boxProject,
            title: "Start there",
            modelSelection: { instanceId: "codex", model: "gpt-5" },
            message: "Start there.",
          },
        ],
      ] as const) {
        const refused = yield* a.call("thread:laptop-full", name, args, previewOnly);
        expect(failureOf(refused), name).toMatchObject({ code: "capability_denied" });
      }
      expect(yield* Ref.get(b.bearers)).toEqual([]);

      // Work a desk's link started here never uses this laptop's links: the
      // box would see the laptop, not the desk, so its fence could not hold.
      for (const [name, args] of [
        ["t3_thread_read", { environmentId: box.environmentId, threadId: boxThread }],
        ["t3_job_list", { environmentId: box.environmentId }],
        [
          "t3_job_stop",
          { environmentId: box.environmentId, jobId: "t3job-0123456789ab" as T3JobId },
        ],
        [
          "t3_thread_send",
          { environmentId: box.environmentId, threadId: boxThread, message: "From the desk." },
        ],
        [
          "t3_thread_launch",
          { environmentId: box.environmentId, projectId: boxProject, title: "x" },
        ],
      ] as const) {
        const relayed = yield* a.call("thread:laptop-from-desk", name, args);
        expect(failureOf(relayed), name).toMatchObject({ code: "capability_denied" });
      }
      expect(yield* Ref.get(b.bearers)).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("lists and stops T3 jobs on a linked environment respecting access and mode limits", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b } = yield* setupLinked("full-access");
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const running = yield* b.jobs.start({
        threadId: boxThread,
        command: "git repack -ad",
        cwd: b.stateDir,
        label: "git repack",
      });
      const finished = yield* b.jobs.start({
        threadId: boxThread,
        command: "echo ok",
        cwd: b.stateDir,
        label: "quick check",
      });
      yield* fileSystem.writeFileString(
        path.join(path.dirname(finished.outputPath), JOB_FILES.status),
        JSON.stringify({
          endedAt: "2026-12-28T01:00:00.000Z",
          exitCode: 0,
          stopped: false,
          timedOut: false,
        }),
      );
      yield* b.jobs.sweep;

      // Any authorized caller can list jobs on the linked host.
      const listed = yield* a.call("thread:laptop-plan", "t3_job_list", {
        environmentId: box.environmentId,
        statuses: ["running", "exited"],
      });
      expect(failureOf(listed)).toBeUndefined();
      expect(listed.structuredContent).toEqual({
        jobs: [
          {
            jobId: running.jobId,
            label: "git repack",
            threadId: boxThread,
            status: "running",
            startedAt: expect.any(String),
            endedAt: null,
            exitCode: null,
            outputPath: running.outputPath,
          },
          {
            jobId: finished.jobId,
            label: "quick check",
            threadId: boxThread,
            status: "exited",
            startedAt: expect.any(String),
            endedAt: "2026-12-28T01:00:00.000Z",
            exitCode: 0,
            outputPath: finished.outputPath,
          },
        ],
      });

      const onlyRunning = yield* a.call("thread:laptop-full", "t3_job_list", {
        environmentId: box.environmentId,
        statuses: ["running"],
      });
      expect(onlyRunning.structuredContent).toMatchObject({
        jobs: [{ jobId: running.jobId, status: "running" }],
      });

      // A plan-mode thread or read-only client cannot stop remote jobs; refused before leaving.
      yield* Ref.set(b.bearers, []);
      const planStop = yield* a.call("thread:laptop-plan", "t3_job_stop", {
        environmentId: box.environmentId,
        jobId: running.jobId,
      });
      expect(failureOf(planStop)).toMatchObject({ code: "capability_denied" });
      const readOnlyClientStop = yield* a.callAsClient("t3_job_stop", {
        environmentId: box.environmentId,
        jobId: running.jobId,
      });
      expect(failureOf(readOnlyClientStop)).toMatchObject({ code: "capability_denied" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);
      expect(yield* Ref.get(b.stoppedUnits)).toEqual([]);

      // A full-access caller over a full-access link stops the remote job without an LLM turn.
      const stopped = yield* a.call("thread:laptop-full", "t3_job_stop", {
        environmentId: box.environmentId,
        jobId: running.jobId,
      });
      expect(failureOf(stopped)).toBeUndefined();
      expect(stopped.structuredContent).toEqual({ state: "stopping" });
      expect(yield* Ref.get(b.stoppedUnits)).toEqual(["t3code-job-box.scope"]);
      expect(
        yield* fileSystem.exists(path.join(path.dirname(running.outputPath), JOB_FILES.stop)),
      ).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["read-only", "auto"] as const)(
  "allows t3_job_list over a %s link while refusing remote t3_job_stop below full-access",
  (access) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { a, b } = yield* setupLinked(access);
        const running = yield* b.jobs.start({
          threadId: boxThread,
          command: "git repack -ad",
          cwd: b.stateDir,
          label: "git repack",
        });

        const listed = yield* a.call("thread:laptop-full", "t3_job_list", {
          environmentId: box.environmentId,
        });
        expect(failureOf(listed), access).toBeUndefined();
        expect(listed.structuredContent).toMatchObject({
          jobs: [{ jobId: running.jobId, status: "running" }],
        });

        const stopped = yield* a.call("thread:laptop-full", "t3_job_stop", {
          environmentId: box.environmentId,
          jobId: running.jobId,
        });
        expect(failureOf(stopped), access).toMatchObject({ code: "capability_denied" });
        expect(yield* Ref.get(b.stoppedUnits), access).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "forwards t3_job_list with statuses ['running'] when the caller passes none, and keeps explicit statuses",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const jobListInputs = yield* Ref.make<ReadonlyArray<ReadonlyArray<string> | null>>([]);
        const { a, b } = yield* setupLinked("full-access", undefined, jobListInputs);
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const running = yield* b.jobs.start({
          threadId: boxThread,
          command: "git repack -ad",
          cwd: b.stateDir,
          label: "git repack",
        });
        const finished = yield* b.jobs.start({
          threadId: boxThread,
          command: "echo ok",
          cwd: b.stateDir,
          label: "quick check",
        });
        yield* fileSystem.writeFileString(
          path.join(path.dirname(finished.outputPath), JOB_FILES.status),
          JSON.stringify({
            endedAt: "2026-12-28T01:00:00.000Z",
            exitCode: 0,
            stopped: false,
            timedOut: false,
          }),
        );
        yield* b.jobs.sweep;

        const listed = yield* a.call("thread:laptop-full", "t3_job_list", {
          environmentId: box.environmentId,
        });
        expect(failureOf(listed)).toBeUndefined();
        expect(listed.structuredContent).toMatchObject({
          jobs: [{ jobId: running.jobId, status: "running" }],
        });
        expect(yield* Ref.get(jobListInputs)).toEqual([["running"]]);

        const ended = yield* a.call("thread:laptop-full", "t3_job_list", {
          environmentId: box.environmentId,
          statuses: ["exited"],
        });
        expect(failureOf(ended)).toBeUndefined();
        expect(ended.structuredContent).toMatchObject({
          jobs: [{ jobId: finished.jobId, status: "exited" }],
        });
        expect(yield* Ref.get(jobListInputs)).toEqual([["running"], ["exited"]]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
