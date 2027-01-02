import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as RunPlacement from "../../scheduling/RunPlacement.ts";
import * as RemoteDelegation from "../RemoteDelegation.ts";
import * as ClusterScheduler from "../../scheduling/ClusterScheduler.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EnvironmentId,
  EventId,
  NodeId,
  MessageId,
  PlanId,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import {
  linkOriginIsFenced,
  OrchestrationV2TurnItem,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { Project } from "@t3tools/contracts/project";
import { ProviderInstanceId, ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { TaskFolder } from "@t3tools/contracts/workspaceFolders";
import { expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Context from "effect/Context";
import * as Queue from "effect/Queue";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { ATTACHMENT_UPLOAD_ROUTE_PREFIX } from "../../assets/AttachmentUpload.ts";
import * as AssetSigner from "../../assets/AssetSigner.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ServerHttp from "../../http.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadImportService from "../../orchestration-v2/ThreadImportService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import {
  type CapturedTurn,
  makeCapturingCodexAdapter,
} from "../../../testkit/CapturingCodexAdapter.ts";
import * as McpToolkitSupport from "../../../testkit/McpToolkitSupport.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as TaskFolders from "../../workspace/TaskFolders.ts";
import * as PeerForwarding from "../PeerForwarding.ts";
import * as PeerLinks from "../PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "../PeerLinks.testkit.ts";
import * as PeerMcpClient from "../PeerMcpClient.ts";
import * as HandoffGit from "./HandoffGit.ts";
import * as HandoffImport from "./HandoffImport.ts";
import * as ThreadHandoff from "./ThreadHandoff.ts";
import * as ThreadPull from "./ThreadPull.ts";
import * as PullProtocol from "./PullProtocol.ts";
import * as PullHttp from "./PullHttp.ts";
import { createAttachmentId, resolveAttachmentPath } from "../../attachmentStore.ts";
import * as HostResources from "../../resourceTelemetry/HostResources.ts";
import * as NativeTelemetryClient from "../../resourceTelemetry/NativeTelemetryClient.ts";
import * as ProviderRegistryMock from "../../provider/testUtils/providerRegistryMock.ts";
import { AuthEnvironmentScope } from "@t3tools/contracts/auth";

// A thread on the laptop moves to the box: both are real orchestrators, the
// box behind its real /mcp, OAuth and upload route, the laptop linked to it,
// and both with a real clone of the same repository. The thread arrives with
// its conversation and its git work, and only one copy stays live.

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box");
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };

const git = (cwd: string, args: ReadonlyArray<string>) =>
  VcsProcess.VcsProcess.pipe(
    Effect.flatMap((processes) =>
      processes.run({
        operation: "ThreadHandoff.test",
        command: "git",
        cwd,
        args,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      }),
    ),
    Effect.map((result) => result.stdout),
    Effect.orDie,
  );

/** An origin and the laptop's and the box's clones of it. */
const makeRepos = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-thread-handoff-" });
  const origin = path.join(root, "origin.git");
  const seed = path.join(root, "seed");
  yield* fileSystem.makeDirectory(seed);
  yield* git(root, ["init", "--quiet", "--bare", "--initial-branch=main", origin]);
  yield* git(seed, ["init", "--quiet", "--initial-branch=main"]);
  yield* fileSystem.writeFileString(path.join(seed, "app.ts"), "export const version = 1;\n");
  yield* git(seed, ["add", "."]);
  yield* git(seed, ["commit", "--quiet", "-m", "start"]);
  yield* git(seed, ["remote", "add", "origin", origin]);
  yield* git(seed, ["push", "--quiet", "origin", "main"]);
  const laptopRepo = path.join(root, "laptop");
  const boxRepo = path.join(root, "box");
  yield* git(root, ["clone", "--quiet", origin, laptopRepo]);
  yield* git(root, ["clone", "--quiet", origin, boxRepo]);
  // A local remote names no repository to match on, so each clone knows the origin by a
  // forge address that git rewrites to the local one.
  const forgeUrl = "https://github.com/acme/handoff-app.git";
  for (const repo of [laptopRepo, boxRepo]) {
    yield* git(repo, ["remote", "set-url", "origin", forgeUrl]);
    yield* git(repo, ["config", `url.${origin}.insteadOf`, forgeUrl]);
  }
  return { root, laptopRepo, boxRepo, origin, forgeUrl };
});

const projectAt = (id: string, workspaceRoot: string): Project => ({
  id: ProjectId.make(id),
  title: "app",
  workspaceRoot,
  // Blank, as a cold enrichment cache leaves it: both sides resolve the
  // clones' shared origin themselves.
  repositoryIdentity: null,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z",
  deletedAt: null,
});

/** Seeds `projects` into the environment's real ProjectStore so ProjectService resolves them. */
const seedProjects = (projects: ReadonlyArray<Project>) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const store = yield* ProjectStore.ProjectStoreV2;
      yield* Effect.forEach(projects, (project, index) =>
        store.apply({
          sequence: index + 1,
          eventId: EventId.make(`seed-project:${project.id}`),
          aggregateKind: "project",
          aggregateId: project.id,
          occurredAt: project.createdAt,
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "project.created",
          payload: {
            projectId: project.id,
            title: project.title,
            workspaceRoot: project.workspaceRoot,
            defaultModelSelection: project.defaultModelSelection,
            scripts: project.scripts,
            ...(project.trackedFolders === undefined
              ? {}
              : { trackedFolders: project.trackedFolders }),
            createdAt: project.createdAt,
            updatedAt: project.updatedAt,
          },
        }),
      );
      yield* Effect.forEach(
        projects.filter((project) => project.archivedAt != null),
        (project, index) =>
          store.apply({
            sequence: projects.length + index + 1,
            eventId: EventId.make(`archive-project:${project.id}`),
            aggregateKind: "project",
            aggregateId: project.id,
            occurredAt: project.updatedAt,
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "project.meta-updated",
            payload: {
              projectId: project.id,
              archivedAt: project.archivedAt,
              updatedAt: project.updatedAt,
            },
          }),
      );
    }),
  ).pipe(Layer.provide(ProjectStore.layer));

/** What each test runs on: a test HTTP server, git, and Node. */
const layerTestHost = Layer.mergeAll(NodeHttpServer.layerTest, VcsProcess.layer).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

/** A real orchestrator on an in-memory database, with a capturing provider. */
const layerOrchestration = (
  name: string,
  workspace: string,
  captured: Ref.Ref<ReadonlyArray<CapturedTurn>>,
  holdTurn?: Effect.Effect<void>,
  serverSettingsOverrides: Parameters<typeof ServerSettings.layerTest>[0] = {},
) => {
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerStores = Layer.mergeAll(
    layerDatabase,
    EventStore.layer.pipe(Layer.provideMerge(layerDatabase)),
    ProjectionStore.layer.pipe(Layer.provideMerge(layerDatabase)),
  );
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    {
      name,
      runtimePolicyOverride: {
        cwd: workspace,
        approvalPolicy: "never",
        sandboxPolicy: { type: "readOnly", access: { type: "fullAccess" }, networkAccess: false },
      },
    },
    ProviderAdapterRegistry.layerSingle(
      makeCapturingCodexAdapter(captured, {
        response: `${name} replied.`,
        modelSelection,
        ...(holdTurn === undefined ? {} : { holdTurn }),
      }),
    ),
    { databaseLayer: layerDatabase, settings: serverSettingsOverrides },
  );
  return ThreadManagement.layer.pipe(
    Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(
      Layer.merge(layerOrchestrator, ServerSettings.layerTest(serverSettingsOverrides)),
    ),
    Layer.provideMerge(EventSink.layer.pipe(Layer.provide(layerStores))),
    Layer.provideMerge(layerStores),
  );
};

type FakeHostProbes = {
  readonly statfs: (path: string) => Promise<{
    readonly blocks: number;
    readonly bsize: number;
    readonly bavail: number;
  }>;
  readonly realpath: (path: string) => Promise<string>;
  readonly cpus: () => ReadonlyArray<{
    readonly times: {
      readonly user: number;
      readonly nice: number;
      readonly sys: number;
      readonly idle: number;
      readonly irq: number;
    };
  }>;
  readonly totalmem: () => number;
  readonly freemem: () => number;
  readonly loadavg: () => ReadonlyArray<number>;
  readonly availableParallelism: () => number;
};

const idleProbes: FakeHostProbes = {
  statfs: () => Promise.reject(new Error("no statfs in test")),
  realpath: (path) => Promise.resolve(path),
  cpus: () => [],
  totalmem: () => 32_000_000_000,
  freemem: () => 24_000_000_000,
  loadavg: () => [0.4, 0.4, 0.4],
  availableParallelism: () => 16,
};

const overloadedProbes: FakeHostProbes = {
  ...idleProbes,
  freemem: () => 12_000_000_000,
  loadavg: () => [33, 0, 0],
  availableParallelism: () => 12,
};

const resourcesFor = (probes: FakeHostProbes) =>
  Layer.effect(
    HostResources.HostResources,
    Effect.map(HostResources.HostResources, (resources) => ({
      ...resources,
      read: Clock.currentTimeMillis.pipe(
        Effect.map((sampledAt) => ({
          sampledAt,
          cpuCount: probes.availableParallelism(),
          cpuUtilization: Math.min(1, probes.loadavg()[0]! / probes.availableParallelism()),
          totalMemoryBytes: probes.totalmem(),
          availableMemoryBytes: probes.freemem(),
        })),
      ),
    })),
  ).pipe(Layer.provide(HostResources.layer), Layer.provide(NativeTelemetryClient.layerTest()));

const signedIn = ProviderRegistryMock.layer([
  {
    instanceId: modelSelection.instanceId,
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready" as const,
    auth: { status: "authenticated" as const },
    checkedAt: "2026-10-01T00:00:00.000Z",
    models: [{ slug: "gpt-6.3-astra", name: "Astra", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  },
]);

/** The box: its real tools on a real /mcp, with uploads, on its own repo. */
const serveBox = (
  boxRepo: string,
  stateDir: string,
  captured: Ref.Ref<ReadonlyArray<CapturedTurn>>,
  projects: ReadonlyArray<Project> = [projectAt("project:box", boxRepo)],
  descriptor = box,
  environmentProbes?: FakeHostProbes,
) =>
  Effect.gen(function* () {
    const core = yield* Layer.mergeAll(
      ThreadImportService.layer.pipe(
        Layer.provideMerge(layerOrchestration("box", boxRepo, captured)),
      ),
      VcsProcess.layer,
    ).pipe(
      Layer.provide(NodeCrypto.layer),
      // Not merged out: uploads are signed, stored and read with the served peer's own.
      Layer.provide(
        ServerSecretStore.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(process.cwd(), stateDir)),
        ),
      ),
      Layer.provideMerge(NodeServices.layer),
      Layer.build,
    );
    const layerCore = Layer.succeedContext(core);
    // One signer for the tool that signs an upload URL and the route that checks it.
    const layerUploads = Layer.succeedContext(
      yield* Layer.mergeAll(AssetSigner.layer, DocumentText.layer).pipe(
        Layer.provide(
          ServerSecretStore.layer.pipe(
            Layer.provideMerge(ServerConfig.layerTest(process.cwd(), stateDir)),
          ),
        ),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        Layer.build,
      ),
    );
    const layerBoxEnv = Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(descriptor.environmentId),
      getDescriptor: Effect.succeed(descriptor),
    });
    const layerBoxPeerLinks = PeerMcpClient.layer.pipe(
      Layer.provideMerge(PeerLinks.layer),
      Layer.provide(FetchHttpClient.layer),
    );
    const layerBoxSupport = McpToolkitSupport.layerMcpToolkitSupport.pipe(
      Layer.provideMerge(seedProjects(projects)),
      Layer.provide(ServerConfig.layerTest(process.cwd(), stateDir)),
      Layer.provide(layerBoxPeerLinks),
      Layer.provide(layerBoxEnv),
      Layer.provide(FetchHttpClient.layer),
    );
    const tools = Layer.mergeAll(
      McpHttpServer.layerOrchestratorToolkit,
      McpHttpServer.layerProjectRegistration.pipe(Layer.provide(signedIn)),
      McpHttpServer.layerAttachmentToolkit,
      ...(environmentProbes === undefined
        ? []
        : [
            McpHttpServer.layerEnvironmentToolkit.pipe(
              Layer.provide(signedIn),
              Layer.provide(resourcesFor(environmentProbes)),
              Layer.provide(Layer.succeed(HostResources.HostSystemProbes, environmentProbes)),
            ),
          ]),
    ).pipe(
      Layer.provide(HandoffImport.layer.pipe(Layer.provide(HandoffGit.layer))),
      Layer.provide(layerBoxSupport),
      Layer.provide(layerCore),
      Layer.provide(layerUploads),
      Layer.provide(NodeCrypto.layer),
    );
    const served = yield* servePeer(descriptor, tools, ServerHttp.layerAttachmentUploadRoute).pipe(
      Effect.provide(Layer.merge(layerCore, layerUploads)),
    );
    return {
      ...served,
      orchestrator: Context.get(core, Orchestrator.OrchestratorV2),
    };
  });

/** The laptop: a real orchestrator with a thread mid-conversation, linked to the box. */
const makeLaptop = (
  laptopRepo: string,
  captured: Ref.Ref<ReadonlyArray<CapturedTurn>>,
  holdTurn?: Effect.Effect<void>,
  lostImportReplies?: Ref.Ref<number>,
  pauseFirstPack?: Effect.Effect<void>,
  laptopProjects: ReadonlyArray<Project> = [projectAt("project:laptop", laptopRepo)],
  taskFolder?: TaskFolder,
  // Runs after each settle reads a thread's turns, before it acts on them.
  afterSettleReadsTurns?: Effect.Effect<void>,
  descriptor = laptop,
  serverSettingsOverrides?: Parameters<typeof ServerSettings.layerTest>[0],
  probes?: FakeHostProbes,
  // An import argument the box is too old to know.
  unknownImportArgument?: string,
  followMovedDelegates = false,
) =>
  Effect.gen(function* () {
    const linking = yield* layerLinkingEnvironment(
      descriptor,
      undefined,
      undefined,
      ServerSettings.layerTest(serverSettingsOverrides),
    ).pipe(Layer.build);
    const path = yield* Path.Path;
    const placement = probes === undefined ? Layer.empty : RunPlacement.layer;
    const core = yield* layerOrchestration(
      "laptop",
      laptopRepo,
      captured,
      holdTurn,
      serverSettingsOverrides,
    ).pipe(
      Layer.provideMerge(placement),
      Layer.provideMerge(
        ServerSecretStore.layer.pipe(
          Layer.provideMerge(
            ServerConfig.layerTest(
              process.cwd(),
              path.join(path.dirname(laptopRepo), "laptop-state"),
            ),
          ),
        ),
      ),
      Layer.provideMerge(NodeServices.layer),
      Layer.build,
    );
    const forwarding =
      lostImportReplies === undefined && unknownImportArgument === undefined
        ? PeerForwarding.layer
        : Layer.effect(
            PeerForwarding.PeerForwarding,
            Effect.gen(function* () {
              const peer = yield* PeerForwarding.PeerForwarding;
              return PeerForwarding.PeerForwarding.of({
                ...peer,
                call: (scope, tool, environmentId, input) =>
                  (tool.name === "t3_thread_import" &&
                  unknownImportArgument !== undefined &&
                  Predicate.hasProperty(input, unknownImportArgument)
                    ? Effect.fail(
                        new OrchestratorMcpFailure({
                          code: "invalid_request",
                          message: `Invalid parameters for tool 't3_thread_import': Unknown argument "${unknownImportArgument}". Accepted arguments: source, messages.`,
                        }),
                      )
                    : peer.call(scope, tool, environmentId, input)
                  ).pipe(
                    Effect.result,
                    Effect.tap(() =>
                      tool.name === "t3_thread_import" && lostImportReplies !== undefined
                        ? Ref.getAndUpdate(lostImportReplies, (count) =>
                            Math.max(0, count - 1),
                          ).pipe(
                            Effect.flatMap((count) =>
                              count > 0
                                ? Effect.fail(
                                    new OrchestratorMcpFailure({
                                      code: "orchestration_error",
                                      message: "The linked environment stopped answering.",
                                    }),
                                  )
                                : Effect.void,
                            ),
                          )
                        : Effect.void,
                    ),
                    Effect.flatMap(Effect.fromResult),
                  ),
              });
            }),
          ).pipe(Layer.provide(PeerForwarding.layer));
    const handoffGit =
      pauseFirstPack === undefined
        ? HandoffGit.layer
        : Layer.effect(
            HandoffGit.HandoffGit,
            Effect.gen(function* () {
              const git = yield* HandoffGit.HandoffGit;
              const first = yield* Ref.make(true);
              return HandoffGit.HandoffGit.of({
                ...git,
                pack: (input) =>
                  Ref.getAndSet(first, false).pipe(
                    Effect.flatMap((pause) => (pause ? pauseFirstPack : Effect.void)),
                    Effect.andThen(git.pack(input)),
                  ),
              });
            }),
          ).pipe(Layer.provide(HandoffGit.layer));
    const threadsHere =
      afterSettleReadsTurns === undefined
        ? Layer.empty
        : Layer.effect(
            ThreadManagement.ThreadManagementService,
            Effect.gen(function* () {
              const threads = yield* ThreadManagement.ThreadManagementService;
              return ThreadManagement.ThreadManagementService.of({
                ...threads,
                getThreadRecords: (id, kinds, options) => {
                  const read: ReadonlyArray<string> = kinds;
                  return threads
                    .getThreadRecords(id, kinds, options)
                    .pipe(
                      Effect.tap(() =>
                        read.includes("runs") && read.includes("messages")
                          ? afterSettleReadsTurns
                          : Effect.void,
                      ),
                    );
                },
              });
            }),
          ).pipe(Layer.provide(Layer.succeedContext(core)));
    const layerTaskFolders =
      taskFolder === undefined
        ? Layer.empty
        : Layer.effect(
            TaskFolders.TaskFolders,
            Effect.map(TaskFolders.TaskFolders, (real) =>
              TaskFolders.TaskFolders.of({
                ...real,
                find: (target) =>
                  Effect.succeed(target.startsWith(taskFolder.root) ? taskFolder : null),
              }),
            ),
          );
    const delegateFollower = followMovedDelegates
      ? Layer.effectDiscard(
          RemoteDelegation.RemoteDelegation.pipe(Effect.flatMap((service) => service.start())),
        ).pipe(Layer.provide(RemoteDelegation.layer), Layer.provide(signedIn))
      : Layer.empty;
    const layerHere = Layer.mergeAll(
      delegateFollower,
      ThreadHandoff.layer.pipe(
        Layer.provide(
          probes === undefined
            ? Layer.empty
            : ClusterScheduler.layer.pipe(
                Layer.provide(signedIn),
                Layer.provide(Layer.succeed(HostResources.HostSystemProbes, probes)),
                Layer.provide(resourcesFor(probes)),
              ),
        ),
      ),
      ThreadPull.layer.pipe(
        Layer.provide(HandoffImport.layer),
        Layer.provide(ThreadImportService.layer),
        Layer.provide(
          Layer.unwrap(
            Effect.map(Ref.make<ReadonlyArray<CapturedTurn>>([]), (captured) =>
              ProviderAdapterRegistry.layerSingle(
                makeCapturingCodexAdapter(captured, { response: "", modelSelection }),
              ),
            ),
          ),
        ),
        Layer.provide(signedIn),
      ),
    ).pipe(
      Layer.provideMerge(forwarding),
      Layer.provide(handoffGit),
      Layer.provide(layerTaskFolders),
      Layer.provide(McpToolkitSupport.layerMcpToolkitSupport),
      Layer.provide(seedProjects(laptopProjects)),
      Layer.provide(
        Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(descriptor.environmentId),
          getDescriptor: Effect.succeed(descriptor),
        }),
      ),
      Layer.provide(Layer.succeedContext(linking)),
      Layer.provide(threadsHere),
      Layer.provide(Layer.succeedContext(core)),
      Layer.provide(VcsProcess.layer),
      Layer.provide(NodeCrypto.layer),
      // Uploads go to the box's own address, not the test server's.
      Layer.provide(FetchHttpClient.layer),
      Layer.provideMerge(NodeServices.layer),
      Layer.fresh,
    );
    const here = yield* Layer.build(layerHere);
    return {
      links: Context.get(linking, PeerLinks.PeerLinks),
      sink: Context.get(core, EventSink.EventSinkV2),
      orchestrator: Context.get(core, Orchestrator.OrchestratorV2),
      threads: Context.get(core, ThreadManagement.ThreadManagementService),
      pull: Context.get(here, ThreadPull.ThreadPull),
      attachmentsDir: Context.get(core, ServerConfig.ServerConfig).attachmentsDir,
      handoff: Context.get(here, ThreadHandoff.ThreadHandoff),
    };
  });

const threadId = ThreadId.make("thread:laptop-login");

/** The laptop's thread: one finished turn about the bug, on the laptop's checkout. */
const createThread = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  laptopRepo: string,
  id = threadId,
) =>
  laptopEnv.orchestrator.dispatch({
    type: "thread.create",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make(`command:create:${id}`),
    threadId: id,
    projectId: ProjectId.make("project:laptop"),
    title: "Flaky login test",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: laptopRepo,
  });

const seedThread = (laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>, laptopRepo: string) =>
  Effect.gen(function* () {
    yield* createThread(laptopEnv, laptopRepo);
    yield* laptopEnv.orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:send:laptop-login"),
      threadId,
      messageId: MessageId.make("message:laptop-login:1"),
      text: "LAPTOP_QUESTION: why does the login test flake?",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
    });
    yield* idle(laptopEnv.orchestrator, threadId);
  });

/** The thread's projection once `done` holds, read after each of its events. */
const until = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  id: ThreadId,
  done: (projection: OrchestrationV2ThreadProjection) => boolean,
) =>
  orchestrator.streamStoredEvents.pipe(
    Stream.filter((stored) => stored.event.threadId === id),
    Stream.mapEffect(() => orchestrator.getThreadProjection(id)),
    Stream.filter(done),
    Stream.runHead,
    Effect.flatMap(Effect.fromOption),
    Effect.orDie,
  );

const idle = (orchestrator: Orchestrator.OrchestratorV2["Service"], id: ThreadId) =>
  until(
    orchestrator,
    id,
    (projection) =>
      projection.runs.length > 0 &&
      projection.runs.every(
        (run) => !["queued", "starting", "running", "waiting", "preparing"].includes(run.status),
      ),
  );

it.live("picks the active clone of the fork over its upstream and an archived clone", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo, origin, forgeUrl } = yield* makeRepos;
      const oldRepo = path.join(root, "old");
      yield* git(root, ["clone", "--quiet", origin, oldRepo]);
      yield* git(oldRepo, ["remote", "set-url", "origin", forgeUrl]);
      const upstream = path.join(root, "upstream");
      const upstreamUrl = "https://github.com/company/handoff-app.git";
      yield* git(laptopRepo, ["remote", "add", "upstream", upstreamUrl]);
      yield* git(root, ["clone", "--quiet", origin, upstream]);
      yield* git(upstream, ["remote", "set-url", "origin", upstreamUrl]);
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const active = projectAt("project:box", boxRepo);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns, [
        projectAt("project:upstream", upstream),
        active,
        { ...projectAt("project:old", oldRepo), title: "old", archivedAt: active.updatedAt },
      ]);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* createThread(a, laptopRepo);

      expect((yield* a.handoff.options(threadId)).options).toMatchObject([
        { environmentId: box.environmentId, projectId: active.id, reason: null },
      ]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("finishes the original thread move after disconnecting during packaging", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const packaging = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const a = yield* makeLaptop(
        laptopRepo,
        turns,
        undefined,
        undefined,
        Deferred.succeed(packaging, undefined).pipe(Effect.andThen(Deferred.await(resume))),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);

      const request = yield* a.handoff
        .start({
          threadId,
          environmentId: box.environmentId,
          projectId: ProjectId.make("project:box"),
        })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(packaging);
      const source = yield* a.orchestrator.getThreadProjection(threadId);
      // A WebSocket disconnect interrupts its outstanding request.
      const disconnect = yield* Fiber.interrupt(request).pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(disconnect);

      const after = yield* until(
        a.orchestrator,
        threadId,
        ({ thread }) => thread.handoff?.state === "departed",
      );
      expect(after.thread.handoff?.handoffId).toBe(source.thread.handoff?.handoffId);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a manual move carries commits the receiver's mirror lacks", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      yield* fs.writeFileString(path.join(laptopRepo, "app.ts"), "export const version = 2;\n");
      yield* git(laptopRepo, ["commit", "--quiet", "-am", "published update"]);
      yield* git(laptopRepo, ["push", "--quiet", "origin", "main"]);
      // The receiver's upstream mirror stays at the previous commit.
      yield* git(boxRepo, ["config", "remote.origin.uploadpack", "false"]);
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);

      yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      const source = yield* a.orchestrator.getThreadProjection(threadId);
      const moved = source.thread.handoff;
      expect(moved?.state).toBe("departed");
      if (moved?.state !== "departed") return;
      const there = yield* idle(b.orchestrator, moved.threadId);
      expect(yield* fs.readFileString(path.join(there.thread.worktreePath!, "app.ts"))).toContain(
        "version = 2",
      );
      expect(yield* fs.readFileString(path.join(boxRepo, "app.ts"))).toContain("version = 1");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live.each([
  { lost: 0, checkoutRemoved: false },
  { lost: 2, checkoutRemoved: false },
  { lost: 2, checkoutRemoved: true },
])(
  "a thread moves with its conversation and work after $lost lost import replies (checkout removed: $checkoutRemoved)",
  ({ lost, checkoutRemoved }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const boxTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const laptopTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(boxRepo, path.join(root, "box-state"), boxTurns);
        const dropped = yield* Ref.make(lost);
        const a = yield* makeLaptop(laptopRepo, laptopTurns, undefined, dropped);
        yield* linkTo(a.links, b, "full-access");
        yield* seedThread(a, laptopRepo);
        yield* a.orchestrator.dispatch({
          type: "thread.pin",
          commandId: CommandId.make("command:pin:laptop-login"),
          threadId,
          orderKey: "gm",
        });
        const reviewComment = {
          version: 1,
          kind: "review-comment",
          contextId: ComposerContextId.make("comment"),
          label: "cart.js L2",
          sectionId: "section",
          sectionTitle: "Changes",
          filePath: "cart.js",
          startIndex: 1,
          endIndex: 1,
          rangeLabel: "L2",
          text: "Rename this to grandTotal73.",
          diff: "+const total = 0;".padEnd(30_000),
        } as const;
        const context = { version: 1 as const, records: [reviewComment] };
        const seeded = yield* a.orchestrator.getThreadProjection(threadId);
        const asked = seeded.turnItems.find((item) => item.type === "user_message")!;
        const lastOrdinal = Math.max(...seeded.turnItems.map((item) => item.ordinal));
        const now = yield* DateTime.now;
        yield* a.sink.write({
          events: [
            // More text than a move carries; what is left over is smaller than the comment.
            ...(lost === 0
              ? Array.from({ length: 220 }, () => ({ text: "OLD_HISTORY ".padEnd(20_000, "a") }))
              : []),
            {
              text: "Fix [cart.js L2](t3-context://v1/review-comment/comment)",
              context,
            },
            ...(lost === 0
              ? [
                  {
                    text: "OVERSIZED_CONTEXT",
                    context: {
                      version: 1 as const,
                      records: Array.from({ length: 64 }, (_, index) => ({
                        version: 1 as const,
                        kind: "terminal" as const,
                        contextId: ComposerContextId.make(`terminal-${index}`),
                        label: "Terminal",
                        terminalId: "terminal",
                        terminalLabel: "Terminal",
                        lineStart: 1,
                        lineEnd: 1,
                        text: "x".repeat(64_000),
                      })),
                    },
                  },
                ]
              : []),
          ].map((message, index) => ({
            type: "turn-item.updated" as const,
            id: EventId.make(`event:context:${index}`),
            threadId,
            occurredAt: now,
            payload: {
              ...asked,
              ...message,
              id: TurnItemId.make(`turn-item:context:${index}`),
              messageId: MessageId.make(`message:context:${index}`),
              ordinal: lastOrdinal + index + 1,
            },
          })),
        });
        const { pinnedAt } = (yield* a.orchestrator.getThreadProjection(threadId)).thread;

        // The thread's work on the laptop: an unpushed commit, then uncommitted edits.
        yield* git(laptopRepo, ["checkout", "--quiet", "-b", "fix/login"]);
        yield* fileSystem.writeFileString(
          path.join(laptopRepo, "app.ts"),
          "export const version = 2;\n",
        );
        yield* git(laptopRepo, ["commit", "--quiet", "-am", "unpushed fix"]);
        yield* fileSystem.writeFileString(
          path.join(laptopRepo, "app.ts"),
          "export const version = 3;\n",
        );
        yield* fileSystem.writeFileString(path.join(laptopRepo, "notes.md"), "# findings\n");

        expect((yield* a.handoff.options(threadId)).options).toEqual([
          {
            environmentId: box.environmentId,
            label: "Box",
            projectId: "project:box",
            reason: null,
          },
        ]);
        const start = a.handoff.start({ threadId, environmentId: box.environmentId });
        if (lost > 0) {
          yield* Effect.flip(start);
          const before = yield* a.orchestrator.getThreadProjection(threadId);
          expect(before.thread.handoff?.state).toBe("departing");
          if (checkoutRemoved) {
            expect((yield* b.orchestrator.getShellSnapshot()).threads).toHaveLength(1);
            yield* fileSystem.remove(laptopRepo, { recursive: true });
          }
          yield* a.handoff.settle(threadId);
        } else {
          yield* start;
        }
        const source = yield* a.orchestrator.getThreadProjection(threadId);
        const moved = source.thread.handoff;
        expect(moved?.state).toBe("departed");
        if (moved?.state !== "departed") return;

        // On the box: the thread, its history, its first run with that context.
        const there = yield* idle(b.orchestrator, moved.threadId);
        expect(there.thread.historyOrigin).toBe("v1_import");
        expect(pinnedAt).toBeDefined();
        expect(there.thread).toMatchObject({ pinnedAt, pinOrderKey: "gm" });
        expect(there.messages.some((message) => message.text.includes("LAPTOP_QUESTION"))).toBe(
          lost > 0,
        );
        expect(there.messages.find(({ text }) => text.includes("cart.js"))?.context).toEqual(
          context,
        );
        expect(
          there.turnItems.find(
            (item) => item.type === "user_message" && item.text.includes("cart.js"),
          ),
        ).toMatchObject({ context });
        if (lost === 0) {
          expect(
            there.messages.filter(({ text }) => text.startsWith("OLD_HISTORY ")).length,
          ).toBeGreaterThan(200);
          const oversized = there.messages.find(({ text }) => text === "OVERSIZED_CONTEXT");
          expect(oversized).toBeDefined();
          expect(oversized?.context).toBeUndefined();
        }
        const [firstTurn] = yield* Ref.get(boxTurns);
        if (lost > 0) expect(firstTurn?.text).toContain("LAPTOP_QUESTION");
        expect(firstTurn?.text).toContain("grandTotal73");
        expect(firstTurn?.text).toContain("Continue where it left off.");
        // ...in a new worktree on the branch, with the commit and the edits.
        const worktree = there.thread.worktreePath!;
        expect(there.thread.branch).toBe("fix/login");
        expect((yield* git(worktree, ["log", "-1", "--format=%s"])).trim()).toBe("unpushed fix");
        expect(yield* fileSystem.readFileString(path.join(worktree, "app.ts"))).toBe(
          "export const version = 3;\n",
        );
        expect(yield* fileSystem.readFileString(path.join(worktree, "notes.md"))).toBe(
          "# findings\n",
        );

        // On the laptop: read-only, pointing at the box.
        const here = yield* a.orchestrator.getThreadProjection(threadId);
        expect(here.thread.handoff).toMatchObject({ state: "departed", threadId: moved.threadId });
        const refused = yield* a.orchestrator
          .dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:send:after-move"),
            threadId,
            messageId: MessageId.make("message:after-move"),
            text: "Still here?",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          })
          .pipe(Effect.flip);
        expect(refused.message).toBe("This thread moved to Box. Continue it there.");
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move to an older machine leaves the context behind, not the messages", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const boxTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const laptopTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), boxTurns);
      const a = yield* makeLaptop(
        laptopRepo,
        laptopTurns,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        "messageContext",
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      const seeded = yield* a.orchestrator.getThreadProjection(threadId);
      const asked = seeded.turnItems.find((item) => item.type === "user_message")!;
      const lastOrdinal = Math.max(...seeded.turnItems.map((item) => item.ordinal));
      const now = yield* DateTime.now;
      // All of the text fits in a move, but not together with the excerpt.
      const messages = [
        ...Array.from({ length: 207 }, (_, index) => ({
          text: `HISTORY_${index} `.padEnd(20_000, "a"),
        })),
        {
          text: "Explain [Terminal](t3-context://v1/terminal/excerpt)",
          context: {
            version: 1 as const,
            records: [
              {
                version: 1 as const,
                kind: "terminal" as const,
                contextId: ComposerContextId.make("excerpt"),
                label: "Terminal",
                terminalId: "terminal",
                terminalLabel: "Terminal",
                lineStart: 1,
                lineEnd: 1,
                text: "x".repeat(64_000),
              },
            ],
          },
        },
      ];
      yield* a.sink.write({
        events: messages.map((message, index) => ({
          type: "turn-item.updated" as const,
          id: EventId.make(`event:older:${index}`),
          threadId,
          occurredAt: now,
          payload: {
            ...asked,
            ...message,
            id: TurnItemId.make(`turn-item:older:${index}`),
            messageId: MessageId.make(`message:older:${index}`),
            ordinal: lastOrdinal + index + 1,
          },
        })),
      });

      const moved = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      if (moved.state !== "departed") return yield* Effect.die("the thread did not move");
      const there = yield* idle(b.orchestrator, moved.threadId);
      const arrived = new Set(there.messages.map(({ text }) => text));
      expect(messages.filter(({ text }) => !arrived.has(text))).toEqual([]);
      const [firstTurn] = yield* Ref.get(boxTurns);
      expect(firstTurn?.text).toContain("T3 Code on this machine is older");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread moves with the conversation it shows, across forks and rewinds", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      const forkId = ThreadId.make("thread:laptop-login:fork");
      const send = Effect.fnUntraced(function* (id: ThreadId, text: string) {
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`command:send:${text}`),
          threadId: id,
          messageId: MessageId.make(`message:${text}`),
          text,
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        return (yield* idle(a.orchestrator, id)).runs.at(-1)!;
      });
      // What "Edit from here" records for each turn it takes back.
      const rewind = Effect.fnUntraced(function* (run: OrchestrationV2Run) {
        const now = yield* DateTime.now;
        yield* a.sink.write({
          events: [
            {
              type: "run.updated",
              id: EventId.make(`event:rewind:${run.id}`),
              threadId: run.threadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "rolled_back", completedAt: now },
            },
          ],
        });
      });
      const moved = Effect.fnUntraced(function* (id: ThreadId) {
        const handoff = yield* a.handoff.start({ threadId: id, environmentId: box.environmentId });
        if (handoff.state !== "departed") return yield* Effect.die("the thread did not move");
        const { messages } = yield* idle(b.orchestrator, handoff.threadId);
        return messages.flatMap((message) =>
          message.runId === null ? [`${message.role}: ${message.text}`] : [],
        );
      });

      yield* createThread(a, laptopRepo);
      yield* send(threadId, "BEFORE_FORK");
      const later = yield* send(threadId, "REWOUND_AFTER_FORK");
      yield* a.orchestrator.dispatch({
        type: "thread.fork",
        commandId: CommandId.make("command:fork:laptop-login"),
        sourceThreadId: threadId,
        targetThreadId: forkId,
        sourcePoint: { type: "run", runId: later.id },
        createdBy: "user",
        creationSource: "web",
      });
      yield* rewind(later);
      yield* send(forkId, "IN_FORK");
      const planTime = yield* DateTime.now;
      const projection = yield* a.orchestrator.getThreadProjection(forkId);
      const replied = projection.turnItems.find((item) => item.type === "assistant_message")!;
      const lastOrdinal = Math.max(...projection.turnItems.map((item) => item.ordinal));
      yield* a.sink.write({
        events: Array.from({ length: 1_995 }, (_, index) => ({
          type: "turn-item.updated" as const,
          id: EventId.make(`event:plan:${index}`),
          threadId: forkId,
          occurredAt: planTime,
          payload: {
            ...replied,
            id: TurnItemId.make(`turn-item:plan:${index}`),
            nativeItemRef: null,
            ordinal: lastOrdinal + index + 1,
            type: "proposed_plan" as const,
            planId: PlanId.make(`plan:${index}`),
            markdown: "A plan that is not part of the conversation.",
            streaming: false,
            startedAt: planTime,
            completedAt: planTime,
            updatedAt: planTime,
          },
        })),
      });
      yield* rewind(yield* send(forkId, "REWOUND_IN_FORK"));

      const reply = "assistant: laptop replied.";
      // A fork keeps showing a turn its source rewound later, so that turn moves too.
      expect(yield* moved(forkId)).toEqual([
        "user: BEFORE_FORK",
        reply,
        "user: REWOUND_AFTER_FORK",
        reply,
        "user: IN_FORK",
        reply,
      ]);
      expect(yield* moved(threadId)).toEqual(["user: BEFORE_FORK", reply]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live.each([
  // More than the history handed to a new session holds.
  { limit: "session history", count: 40, length: 3_000 },
  // More than a move carries.
  { limit: "move", count: 215, length: 20_000 },
])("a moved thread keeps the user's instructions ahead of automated prompts: $limit", (automated) =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const boxTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const laptopTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), boxTurns);
      const a = yield* makeLaptop(laptopRepo, laptopTurns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      const seeded = yield* a.orchestrator.getThreadProjection(threadId);
      const asked = seeded.turnItems.find((item) => item.type === "user_message")!;
      const lastOrdinal = Math.max(...seeded.turnItems.map((item) => item.ordinal));
      const now = yield* DateTime.now;
      const scheduled = { scheduledTaskId: ScheduledTaskId.make("scheduled-task:nightly") };
      const fromAgent = {
        createdBy: "agent" as const,
        senderThreadId: ThreadId.make("thread:laptop-reviewer"),
      };
      const messages = [
        { text: "SCHEDULED_BRIEF", ...scheduled },
        // As long as the others, so it cannot slip into room they leave over.
        { text: "USER_CORRECTION: edit only the new migration ".padEnd(3_000, "a") },
        ...Array.from({ length: automated.count }, (_, index) => ({
          text: `AUTOMATED_${index} `.padEnd(automated.length, "a"),
          ...(index % 2 === 0 ? scheduled : fromAgent),
        })),
      ];
      yield* a.sink.write({
        events: messages.map((message, index) => ({
          type: "turn-item.updated" as const,
          id: EventId.make(`event:automated:${index}`),
          threadId,
          occurredAt: now,
          payload: {
            ...asked,
            ...message,
            id: TurnItemId.make(`turn-item:automated:${index}`),
            messageId: MessageId.make(`message:automated:${index}`),
            ordinal: lastOrdinal + index + 1,
          },
        })),
      });

      const moved = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      if (moved.state !== "departed") return yield* Effect.die("the thread did not move");
      yield* idle(b.orchestrator, moved.threadId);
      const [firstTurn] = yield* Ref.get(boxTurns);
      // The history was cut, and what was cut is not what the user typed first or last.
      expect(firstTurn?.text).not.toContain("AUTOMATED_0 ");
      expect(firstTurn?.text).toContain("LAPTOP_QUESTION");
      expect(firstTurn?.text).toContain("USER_CORRECTION");
      expect(firstTurn?.text).toContain('scheduled task "scheduled-task:nightly" sent this prompt');
      expect(firstTurn?.text).toContain(
        'the agent in T3 thread "thread:laptop-reviewer" on linked environment "environment-laptop" sent this message, not the user. You are running on "Box"',
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread whose subagents were stopped moves with their task and their work", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const releases = yield* Queue.unbounded<void>();
      const a = yield* makeLaptop(laptopRepo, turns, Queue.take(releases));
      yield* linkTo(a.links, b, "full-access");
      const seeding = yield* seedThread(a, laptopRepo).pipe(Effect.forkScoped);
      const asked = (yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some((run) => run.status === "running"),
      )).runs.at(-1)!;
      yield* a.orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("command:delegate:laptop-login"),
        parentThreadId: threadId,
        parentRunId: asked.id,
        parentNodeId: asked.rootNodeId!,
        task: "SUBAGENT_TASK: bisect the flake",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        createdBy: "agent",
        creationSource: "mcp",
      });
      // The thread's own turn ends; its subagent is still at work.
      yield* Queue.offer(releases, undefined);
      yield* Fiber.join(seeding);
      const refused = yield* a.handoff
        .start({ threadId, environmentId: box.environmentId })
        .pipe(Effect.flip);
      expect(refused.message).toContain("subagents are still working");

      // Dispose before stopping so the completion cannot wake the parent during the move.
      const [task] = (yield* a.orchestrator.getThreadProjection(threadId)).subagents;
      yield* a.orchestrator.dispatch({
        type: "delegated_task.completion-delivery.dispose",
        commandId: CommandId.make("command:delegate:laptop-login:dispose"),
        parentThreadId: threadId,
        taskId: task!.id,
      });
      yield* a.threads.stopDelegatedTasks({
        threadId,
        commandId: CommandId.make("command:delegate:laptop-login:stop"),
      });
      // The subagent worked in a checkout of its own, and left a file there.
      const child = task!.childThreadId!;
      const own = path.join(root, "laptop-subagent");
      yield* git(laptopRepo, ["worktree", "add", "--quiet", "-b", "sub/bisect", own]);
      // Only the subagent branch uses LFS.
      yield* fileSystem.writeFileString(
        path.join(own, "asset.bin"),
        `version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 123\n`,
      );
      yield* git(own, ["add", "asset.bin"]);
      yield* git(own, ["commit", "--quiet", "-m", "Add LFS asset"]);
      yield* git(own, ["push", "--quiet", "--no-verify", "origin", "HEAD"]);
      yield* fileSystem.writeFileString(path.join(own, "bisect.md"), "# first bad commit\n");
      yield* a.orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("command:delegate:laptop-login:checkout"),
        threadId: child,
        branch: "sub/bisect",
        worktreePath: own,
      });
      const [stopped] = (yield* until(a.orchestrator, threadId, (projection) =>
        ["cancelled", "interrupted"].includes(projection.subagents[0]?.status ?? ""),
      )).subagents;
      const answer = "LAPTOP_ANSWER: retry race. " + "trace ".repeat(1000);
      const replied = (yield* a.orchestrator.getThreadProjection(threadId)).turnItems.find(
        (item) => item.type === "assistant_message",
      )!;
      // The newest result alone exceeds one report chunk. Older reports exhaust both budgets.
      const newest = "結果".repeat(3900) + " NEWEST_RESULT";
      yield* a.sink.write({
        events: [
          {
            type: "message.updated",
            threadId,
            runId: asked.id,
            id: EventId.make("event:laptop:answer"),
            occurredAt: stopped!.updatedAt,
            payload: {
              id: MessageId.make("message:laptop:answer"),
              threadId,
              runId: asked.id,
              nodeId: asked.rootNodeId,
              role: "assistant",
              text: answer,
              attachments: [],
              streaming: false,
              createdBy: "agent",
              creationSource: "provider",
              createdAt: stopped!.updatedAt,
              updatedAt: stopped!.updatedAt,
            },
          },
          {
            type: "turn-item.updated",
            threadId,
            runId: asked.id,
            id: EventId.make("event:laptop:answer:item"),
            occurredAt: stopped!.updatedAt,
            payload: {
              ...replied,
              id: TurnItemId.make("turn-item:laptop:answer"),
              messageId: MessageId.make("message:laptop:answer"),
              text: answer,
              ordinal: replied.ordinal + 1,
            },
          },
          {
            type: "subagent.updated",
            threadId,
            id: EventId.make("event:report:latest"),
            occurredAt: stopped!.updatedAt,
            payload: { ...stopped!, startedAt: stopped!.updatedAt, result: newest },
          },
          ...Array.from({ length: 21 }, (_, index) => ({
            type: "subagent.updated" as const,
            threadId,
            id: EventId.make(`event:report:${index}`),
            occurredAt: stopped!.updatedAt,
            payload: {
              ...stopped!,
              id: NodeId.make(`node:report:${index}`),
              childThreadId: null,
              startedAt: null,
              origin: "provider_native" as const,
              status: "completed" as const,
              prompt: `Check log ${index} for retries`,
              result: `LOG_RESULT ${index} found retries ` + "x".repeat(7900),
            },
          })),
        ],
      });
      yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      if (moved?.state !== "departed") return yield* Effect.die("the thread did not move");
      const there = yield* idle(b.orchestrator, moved.threadId);
      const reports = there.messages.find((message) =>
        message.text.includes("Task: SUBAGENT_TASK: bisect the flake"),
      );
      expect(reports?.role).toBe("assistant");
      expect(reports?.text).toContain("(interrupted)");
      const branch = `t3code/moved/${moved.handoffId.slice(0, 8)}/1-sub-bisect`;
      expect(there.thread.movedSubagentBranches).toEqual([branch]);
      const first = (yield* Ref.get(turns)).find((turn) => turn.threadId === moved.threadId);
      expect(first?.text).toContain(`${branch} (Git LFS pointers)`);
      expect(first?.text).toContain("LFS endpoint already trusted on this machine");
      expect(first?.text).toContain("LOG_RESULT");
      expect(first?.text).toContain("SUBAGENT_TASK");
      expect(first?.text).toContain("NEWEST_RESULT");
      expect(first?.text).toContain("LAPTOP_QUESTION");
      expect(first?.text).toContain("LAPTOP_ANSWER");
      const summary = there.contextHandoffs[0]?.summaryText;
      expect(summary).toContain("LAPTOP_QUESTION");
      expect(summary).toContain("LAPTOP_ANSWER");
      const history = there.messages.map((message) => message.text).join("\n");
      expect(history).toContain("Check log 0 for retries");
      expect(history).toContain("LOG_RESULT 0 found retries");
      expect(reports?.text).toContain(`here as the branch ${branch}, whose last commit holds`);
      expect((yield* git(boxRepo, ["show", `${branch}:bisect.md`])).trim()).toBe(
        "# first bad commit",
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("moves only this No project folder and resumes once after a lost reply", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-scratch-handoff-" });
      const scratch = path.join(root, "laptop-state", "scratch");
      const folder = path.join(scratch, "login");
      yield* fs.makeDirectory(path.join(folder, "results"), { recursive: true });
      yield* fs.writeFileString(path.join(folder, "results", "notes.md"), "# findings");
      yield* fs.writeFileString(path.join(folder, ".gitignore"), "private.txt");
      yield* fs.writeFileString(path.join(folder, "private.txt"), "private");
      yield* fs.writeFileString(path.join(scratch, "other-thread.txt"), "other");
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const boxState = path.join(root, "box-state");
      const b = yield* serveBox(root, boxState, turns, []);
      const a = yield* makeLaptop(
        path.join(root, "laptop"),
        turns,
        undefined,
        yield* Ref.make(2),
        undefined,
        [projectAt("project:laptop", scratch)],
      );
      yield* seedThread(a, folder);
      // Link and move needs the transfer kind before the first machine is linked.
      expect(yield* a.handoff.options(threadId)).toEqual({ scratch: true, options: [] });
      const checkout = path.join(scratch, "checkout");
      yield* fs.makeDirectory(checkout);
      yield* git(checkout, ["init", "--quiet", "--initial-branch=main"]);
      yield* git(checkout, ["commit", "--quiet", "--allow-empty", "-m", "initial"]);
      const checkoutId = ThreadId.make("thread:checkout");
      yield* createThread(a, checkout, checkoutId);
      expect((yield* a.handoff.options(checkoutId)).scratch).toBe(false);
      yield* linkTo(a.links, b, "auto");
      expect((yield* a.handoff.options(threadId)).options).toEqual([
        { environmentId: box.environmentId, label: "Box", projectId: null, reason: null },
      ]);
      const link = path.join(folder, "hardlink");
      yield* fs.link(path.join(folder, "results", "notes.md"), link);
      const refused = yield* Effect.flip(
        a.handoff.start({ threadId, environmentId: box.environmentId }),
      );
      expect(refused.reason).toBe("refused");
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff?.state).toBe(
        "failed",
      );
      yield* fs.remove(link);
      yield* Effect.flip(a.handoff.start({ threadId, environmentId: box.environmentId }));
      yield* fs.remove(folder, { recursive: true });
      yield* a.handoff.settle(threadId);
      const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      expect(moved?.state).toBe("departed");
      if (moved?.state !== "departed") return;
      const there = yield* idle(b.orchestrator, moved.threadId);
      expect(there.thread.runtimeMode).toBe("auto");
      expect(there.messages.some((message) => message.text.includes("LAPTOP_QUESTION"))).toBe(true);
      const cwd = there.thread.worktreePath!;
      const destination = path.join(boxState, "scratch");
      expect(path.dirname(cwd)).toBe(destination);
      expect(yield* fs.readDirectory(destination)).toEqual([path.basename(cwd)]);
      expect(yield* fs.readFileString(path.join(cwd, "results", "notes.md"))).toBe("# findings");
      expect(yield* fs.exists(path.join(cwd, "private.txt"))).toBe(false);
      expect(yield* fs.exists(path.join(cwd, "other-thread.txt"))).toBe(false);
      expect(there.runs).toHaveLength(1);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread outside git does not arrive without its files", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-thread-handoff-" });
      const laptopFolder = path.join(root, "laptop-scratch");
      const boxFolder = path.join(root, "box-scratch");
      yield* fileSystem.makeDirectory(laptopFolder);
      yield* fileSystem.makeDirectory(boxFolder);
      yield* fileSystem.writeFileString(path.join(laptopFolder, "notes.md"), "# findings\n");
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxFolder, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopFolder, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopFolder);

      const options = yield* a.handoff.options(threadId);
      expect(options.options[0]?.reason).toBeNull();
      const moved = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      if (moved.state !== "departed") throw new Error("expected departure");
      const there = yield* idle(b.orchestrator, moved.threadId);
      const cwd = there.thread.worktreePath ?? boxFolder;
      expect(yield* fileSystem.readFileString(path.join(cwd, "notes.md"))).toBe("# findings\n");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("an agent moving to a named CAD project keeps the live destination files", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-thread-handoff-" });
      const laptopFolder = path.join(root, "laptop-scratch");
      const boxFolder = path.join(root, "box-scratch");
      yield* fileSystem.makeDirectory(laptopFolder);
      yield* fileSystem.makeDirectory(boxFolder);
      yield* fileSystem.writeFileString(path.join(laptopFolder, "notes.md"), "# findings\n");
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxFolder, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopFolder, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopFolder);

      yield* fileSystem.writeFileString(path.join(boxFolder, "Van.solidcraft"), "destination");
      const moved = yield* a.handoff.start({
        threadId,
        environmentId: box.environmentId,
        autoAccepted: true,
        projectId: ProjectId.make("project:box"),
      });
      if (moved.state !== "departed") throw new Error("expected departure");
      const there = yield* idle(b.orchestrator, moved.threadId);
      expect(there.thread.projectId).toBe("project:box");
      expect(yield* fileSystem.readFileString(path.join(boxFolder, "Van.solidcraft"))).toBe(
        "destination",
      );
      expect(yield* fileSystem.exists(path.join(boxFolder, "notes.md"))).toBe(false);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("an automatic move failure reaches the agent without a retry banner", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-thread-handoff-" });
      const laptopFolder = path.join(root, "laptop-scratch");
      const boxFolder = path.join(root, "box-scratch");
      yield* fileSystem.makeDirectory(laptopFolder);
      yield* fileSystem.makeDirectory(boxFolder);
      yield* fileSystem.writeFileString(path.join(laptopFolder, "notes.md"), "# findings\n");
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxFolder, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopFolder, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopFolder);

      yield* git(laptopFolder, ["init", "--quiet", "--initial-branch=main"]);
      const result = yield* Effect.result(
        a.handoff.start({
          threadId,
          environmentId: box.environmentId,
          autoAccepted: true,
          projectId: ProjectId.make("project:box"),
        }),
      );
      expect(result._tag).toBe("Failure");
      const here = yield* a.orchestrator.getThreadProjection(threadId);
      expect(here.messages.some((message) => message.notification?.outcome === "failed")).toBe(
        true,
      );
      expect(here.thread.handoff).toBeUndefined();
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

/** A second repository each side's project tracks beside its root, cloned from one origin. */
const makeLib = (root: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const libOrigin = path.join(root, "lib-origin.git");
    const libSeed = path.join(root, "lib-seed");
    const laptopLib = path.join(root, "laptop-lib");
    const boxLib = path.join(root, "box-lib");
    yield* fileSystem.makeDirectory(libSeed);
    yield* git(root, ["init", "--quiet", "--bare", "--initial-branch=main", libOrigin]);
    yield* git(libSeed, ["init", "--quiet", "--initial-branch=main"]);
    yield* fileSystem.writeFileString(path.join(libSeed, "lib.ts"), "export const lib = 1;\n");
    yield* git(libSeed, ["add", "."]);
    yield* git(libSeed, ["commit", "--quiet", "-m", "start"]);
    yield* git(libSeed, ["push", "--quiet", libOrigin, "main"]);
    yield* git(root, ["clone", "--quiet", libOrigin, laptopLib]);
    yield* git(root, ["clone", "--quiet", libOrigin, boxLib]);
    return { laptopLib, boxLib };
  });

const trackLib = (project: Project, lib: string): Project => ({
  ...project,
  trackedFolders: [{ path: lib, name: "lib" }],
});

it.live("a thread does not arrive without the edits in its project's tracked repositories", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const { laptopLib, boxLib } = yield* makeLib(root);

      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns, [
        trackLib(projectAt("project:box", boxRepo), boxLib),
      ]);
      const a = yield* makeLaptop(laptopRepo, turns, undefined, undefined, undefined, [
        trackLib(projectAt("project:laptop", laptopRepo), laptopLib),
      ]);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* fileSystem.writeFileString(
        path.join(laptopLib, "lib.ts"),
        "export const lib = 'SIBLING_EDIT';\n",
      );

      const started = yield* Effect.result(
        a.handoff.start({
          threadId,
          environmentId: box.environmentId,
          projectId: ProjectId.make("project:box"),
        }),
      );
      const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      // Either the move is refused, or the sibling's edit reaches a checkout on the box.
      if (moved?.state !== "departed") {
        expect(started._tag).toBe("Failure");
        return;
      }
      const boxFiles = yield* fileSystem.readDirectory(root, { recursive: true });
      const carried = yield* Effect.forEach(
        boxFiles.filter(
          (file) => file.endsWith("lib.ts") && !file.startsWith("laptop") && !file.includes(".git"),
        ),
        (file) => fileSystem.readFileString(path.join(root, file)),
      );
      expect(carried.some((text) => text.includes("SIBLING_EDIT"))).toBe(true);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a worktree thread is held to its own task folder's repositories", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const { laptopLib, boxLib } = yield* makeLib(root);
      // The thread's task folder: a worktree of the project folder and one of the tracked lib.
      const taskRoot = path.join(root, "task");
      const taskApp = path.join(taskRoot, "app");
      const taskLib = path.join(taskRoot, "lib");
      yield* git(laptopRepo, ["worktree", "add", "--quiet", "-b", "t3/task", taskApp]);
      yield* git(laptopLib, ["worktree", "add", "--quiet", "-b", "t3/task", taskLib]);
      const taskFolder: TaskFolder = {
        root: taskRoot,
        projectId: ProjectId.make("project:laptop"),
        projectRoot: laptopRepo,
        anchor: root,
        projectPath: taskApp,
        projectIsWorktree: true,
        repositories: [{ repositoryPath: laptopLib, worktreePath: taskLib, name: "lib" }],
      };

      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns, [
        trackLib(projectAt("project:box", boxRepo), boxLib),
      ]);
      const a = yield* makeLaptop(
        laptopRepo,
        turns,
        undefined,
        undefined,
        undefined,
        [trackLib(projectAt("project:laptop", laptopRepo), laptopLib)],
        taskFolder,
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, taskApp);
      // Someone else's work in the lib's own checkout is not this thread's to carry.
      yield* fileSystem.writeFileString(path.join(laptopLib, "notes.md"), "unrelated\n");
      yield* fileSystem.writeFileString(
        path.join(taskLib, "lib.ts"),
        "export const lib = 'SIBLING_EDIT';\n",
      );
      const move = a.handoff.start({
        threadId,
        environmentId: box.environmentId,
        projectId: ProjectId.make("project:box"),
      });

      const refused = yield* Effect.flip(move);
      expect(refused.message).toContain("Tracked repository lib has uncommitted changes");
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff?.state).not.toBe(
        "departed",
      );

      // A stash is saved work, not a change left in the working tree.
      yield* git(taskLib, ["config", "status.showStash", "true"]);
      yield* git(taskLib, ["stash", "push", "--quiet"]);
      yield* move;
      const departed = yield* until(
        a.orchestrator,
        threadId,
        (projection) => projection.thread.handoff?.state === "departed",
      );
      expect(departed.thread.handoff?.state).toBe("departed");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread moved over a limited link stays fenced until its user there adopts it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "auto");
      yield* seedThread(a, laptopRepo);
      yield* git(laptopRepo, ["checkout", "--quiet", "-b", "fix/login"]);

      const moved = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      if (moved.state !== "departed") return yield* Effect.die("not departed");
      const origin = b.orchestrator
        .getThreadProjection(moved.threadId)
        .pipe(Effect.map((projection) => projection.thread.linkOrigin));
      // The box cannot tell that a person accepted the move, so the link's fence holds.
      const arrived = yield* origin;
      // The thread ran in full access on the laptop; here it gets the most its link allows.
      expect((yield* b.orchestrator.getThreadProjection(moved.threadId)).thread.runtimeMode).toBe(
        "auto",
      );
      expect(arrived?.access).toBe("auto");
      expect(arrived !== undefined && linkOriginIsFenced(arrived)).toBe(true);

      const adopt = b.orchestrator.dispatch({
        type: "thread.link-origin.adopt",
        commandId: CommandId.make("command:adopt"),
        threadId: moved.threadId,
      });
      yield* adopt;
      const adopted = yield* origin;
      expect(adopted).toMatchObject({ access: "auto", adopted: true });
      expect(adopted !== undefined && linkOriginIsFenced(adopted)).toBe(false);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread still held to a limited link cannot be moved on until it is adopted", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopRepo, turns);
      // The link onward is broader than the one this thread came in over.
      yield* linkTo(a.links, b, "full-access");
      yield* a.orchestrator.dispatch({
        type: "thread.create",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make("command:create:fenced"),
        threadId,
        projectId: ProjectId.make("project:laptop"),
        title: "Came over a limited link",
        modelSelection,
        runtimeMode: "auto",
        interactionMode: "default",
        branch: null,
        worktreePath: laptopRepo,
        linkOrigin: { sessionId: "session-elsewhere", label: "Elsewhere", access: "auto" },
      });

      const refused = yield* a.handoff
        .start({ threadId, environmentId: box.environmentId })
        .pipe(Effect.flip);
      expect(refused.message).toContain("started over a limited link");
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toBeUndefined();

      yield* a.orchestrator.dispatch({
        type: "thread.link-origin.adopt",
        commandId: CommandId.make("command:adopt:fenced"),
        threadId,
      });
      const moved = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      expect(moved.state).toBe("departed");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live.each([{ lost: 0 }, { lost: 1 }])(
  "a move refused because the branch diverged releases the source thread after $lost lost import replies",
  ({ lost }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
        const a = yield* makeLaptop(laptopRepo, turns, undefined, yield* Ref.make(lost));
        yield* linkTo(a.links, b, "full-access");
        yield* seedThread(a, laptopRepo);
        // The box has its own commit on the branch the laptop's thread is on.
        yield* git(laptopRepo, ["checkout", "--quiet", "-b", "fix/login"]);
        yield* fileSystem.writeFileString(
          path.join(laptopRepo, "app.ts"),
          "export const version = 2;\n",
        );
        yield* git(laptopRepo, ["commit", "--quiet", "-am", "laptop fix"]);
        yield* git(boxRepo, ["checkout", "--quiet", "-b", "fix/login"]);
        yield* fileSystem.writeFileString(path.join(boxRepo, "box.ts"), "export const b = 1;\n");
        yield* git(boxRepo, ["add", "."]);
        yield* git(boxRepo, ["commit", "--quiet", "-m", "box fix"]);
        yield* git(boxRepo, ["checkout", "--quiet", "main"]);

        const failed = yield* a.handoff
          .start({ threadId, environmentId: box.environmentId })
          .pipe(Effect.flip);
        expect(failed.message).toContain("commits the handed-off work lacks");
        const here = yield* a.orchestrator.getThreadProjection(threadId);
        expect(here.thread.handoff).toMatchObject({ state: "failed" });
        // Released: the thread takes turns here again.
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:send:after-failure"),
          threadId,
          messageId: MessageId.make("message:after-failure"),
          text: "Keep going here then.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        // Nothing was created on the box.
        expect(
          (yield* b.orchestrator.getShellSnapshot()).threads.filter((shell) =>
            shell.title.includes("Flaky"),
          ),
        ).toEqual([]);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a refused retry of a move whose import reply was lost releases the source thread", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      // The box has its own commit on the branch, so it refuses every import.
      yield* git(laptopRepo, ["checkout", "--quiet", "-b", "fix/login"]);
      yield* fileSystem.writeFileString(path.join(laptopRepo, "app.ts"), "export const v = 2;\n");
      yield* git(laptopRepo, ["commit", "--quiet", "-am", "laptop fix"]);
      yield* git(boxRepo, ["checkout", "--quiet", "-b", "fix/login"]);
      yield* fileSystem.writeFileString(path.join(boxRepo, "box.ts"), "export const b = 1;\n");
      yield* git(boxRepo, ["add", "."]);
      yield* git(boxRepo, ["commit", "--quiet", "-m", "box fix"]);
      yield* git(boxRepo, ["checkout", "--quiet", "main"]);
      // What an earlier attempt whose import reply was lost leaves behind.
      yield* a.orchestrator.dispatch({
        type: "thread.handoff.update",
        commandId: CommandId.make("command:handoff:fenced"),
        threadId,
        expected: null,
        handoff: {
          state: "departing",
          handoffId: "fenced-move",
          environmentId: box.environmentId,
          label: "Box",
          projectId: ProjectId.make("project:box"),
          confirmingImport: true,
        },
      });

      yield* a.handoff.start_();
      yield* until(a.orchestrator, threadId, ({ thread }) => thread.handoff?.state === "failed");
      expect(
        (yield* b.orchestrator.getShellSnapshot()).threads.filter((shell) =>
          shell.title.includes("Flaky"),
        ),
      ).toEqual([]);

      // Dismissing the failure clears it on the thread, so it closes on every client.
      yield* a.handoff.cancel({ threadId, handoffId: "fenced-move" });
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toBeUndefined();
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move a restart left on an archived thread settles once it is unarchived", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* createThread(a, laptopRepo);
      yield* a.orchestrator.dispatch({
        type: "thread.handoff.update",
        commandId: CommandId.make("command:handoff:archived"),
        threadId,
        expected: null,
        handoff: {
          state: "departing",
          handoffId: "archived-move",
          environmentId: box.environmentId,
          label: "Box",
          projectId: ProjectId.make("project:box"),
          confirmingImport: true,
        },
      });
      // A move to an environment that is gone fails at once, which marks the sweep's pass.
      const active = ThreadId.make("thread:laptop-active");
      yield* createThread(a, laptopRepo, active);
      yield* a.orchestrator.dispatch({
        type: "thread.handoff.update",
        commandId: CommandId.make("command:handoff:active"),
        threadId: active,
        expected: null,
        handoff: {
          state: "departing",
          handoffId: "active-move",
          environmentId: EnvironmentId.make("environment-gone"),
          label: "Gone",
        },
      });
      yield* a.orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("command:archive"),
        threadId,
      });

      yield* a.handoff.start_();
      yield* until(a.orchestrator, active, ({ thread }) => thread.handoff?.state !== "departing");
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff?.state).toBe(
        "departing",
      );
      yield* a.orchestrator.dispatch({
        type: "thread.unarchive",
        commandId: CommandId.make("command:unarchive"),
        threadId,
      });
      yield* until(a.orchestrator, threadId, ({ thread }) => thread.handoff?.state !== "departing");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a stalled upload does not block another thread's accepted move", () =>
  Effect.gen(function* () {
    const nativeFetch = yield* FetchHttpClient.Fetch;
    const uploadStarted = Promise.withResolvers<void>();
    let stalled = false;
    const fetch: typeof nativeFetch = (input, init) => {
      if (
        !stalled &&
        new URL(String(input)).pathname.startsWith(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`)
      ) {
        stalled = true;
        uploadStarted.resolve();
        return new Promise((_, reject) => {
          const signal = init?.signal;
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
      return nativeFetch(input, init);
    };
    yield* Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo, origin, forgeUrl } = yield* makeRepos;
        yield* git(laptopRepo, ["checkout", "-qb", "move-branch"]);
        const healthyRepo = path.join(root, "healthy");
        yield* git(root, ["clone", "--quiet", origin, healthyRepo]);
        yield* git(healthyRepo, ["remote", "set-url", "origin", forgeUrl]);
        yield* git(healthyRepo, ["config", `url.${origin}.insteadOf`, forgeUrl]);
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
        const healthy = descriptorOf("environment-healthy", "Healthy box");
        const secondServer = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest));
        const c = yield* serveBox(
          healthyRepo,
          path.join(root, "healthy-state"),
          turns,
          undefined,
          healthy,
        ).pipe(Effect.provideContext(secondServer));
        const releases = yield* Queue.unbounded<void>();
        const a = yield* makeLaptop(laptopRepo, turns, Queue.take(releases));
        yield* linkTo(a.links, b, "full-access");
        yield* linkTo(a.links, c, "full-access");
        yield* a.handoff.start_();

        const acceptDuringTurn = Effect.fnUntraced(function* (
          id: ThreadId,
          environmentId: EnvironmentId,
        ) {
          yield* createThread(a, laptopRepo, id);
          yield* a.orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:send:${id}`),
            threadId: id,
            messageId: MessageId.make(`message:${id}`),
            text: "Move this thread after you finish.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
          yield* until(a.orchestrator, id, (p) => p.runs.some((run) => run.status === "running"));
          yield* a.handoff.propose(
            {
              environmentId: laptop.environmentId,
              requestNamespace: id,
              thread: {
                threadId: id,
                providerSessionId: id,
                providerInstanceId: modelSelection.instanceId,
              },
              client: undefined,
              capabilities: new Set(["orchestration"]),
              issuedAt: 0,
            },
            { environmentId },
          );
          const { turnItems } = yield* a.orchestrator.getThreadProjection(id);
          const card = turnItems.find((item) => item.type === "handoff_request");
          if (card === undefined) return yield* Effect.die("No move card");
          const move = yield* a.handoff.start({
            threadId: id,
            environmentId,
            projectId: ProjectId.make("project:box"),
            turnItemId: card.id,
          });
          expect(move.state).toBe("pending");
          yield* Queue.offer(releases, undefined);
        });

        yield* acceptDuringTurn(threadId, box.environmentId);
        yield* Effect.promise(() => uploadStarted.promise);
        const second = ThreadId.make("thread:laptop-other");
        yield* acceptDuringTurn(second, healthy.environmentId);
        yield* idle(a.orchestrator, second);
        yield* until(a.orchestrator, second, (p) => p.thread.handoff?.state === "departed").pipe(
          Effect.timeoutOption("10 seconds"),
        );
        const { thread } = yield* a.orchestrator.getThreadProjection(second);
        expect(thread.handoff?.state).toBe("departed");
      }),
    ).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
  }).pipe(Effect.provide(layerTestHost)),
);

it.live(
  "an agent's move waits for the user to accept and for its turn to end, and a message before then cancels it",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        yield* git(boxRepo, ["remote", "remove", "origin"]);
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
        // The laptop's turns stay open until the test lets one finish; each
        // release lets exactly one waiting turn end.
        const releases = yield* Queue.unbounded<void>();
        const hold = Queue.take(releases);
        const releaseTurn = Queue.offer(releases, undefined);
        const a = yield* makeLaptop(laptopRepo, turns, hold);
        yield* linkTo(a.links, b, "full-access");
        yield* a.handoff.start_();
        yield* createThread(a, laptopRepo);
        expect((yield* a.handoff.options(threadId)).options).toMatchObject([
          { environmentId: box.environmentId, projectId: null, projectSelectionRequired: true },
        ]);
        const send = (id: string, text: string) =>
          a.orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:send:${id}`),
            threadId,
            messageId: MessageId.make(`message:${id}`),
            text,
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
        const handoffState = a.orchestrator
          .getThreadProjection(threadId)
          .pipe(Effect.map((projection) => projection.thread.handoff?.state ?? null));
        // The agent only asks, with a card in its turn; the user answers it in a client.
        const askToMove = a.handoff.propose(
          {
            environmentId: laptop.environmentId,
            requestNamespace: "test",
            thread: {
              threadId,
              providerSessionId: "session",
              providerInstanceId: modelSelection.instanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 0,
          },
          {
            environmentId: EnvironmentId.make("unlinked-suggestion"),
            continuationPrompt: "SELF_HANDOFF_CONTINUE: run the e2e suite there.",
          },
        );
        const cards = a.orchestrator
          .getThreadProjection(threadId)
          .pipe(
            Effect.map((projection) =>
              projection.turnItems.flatMap((item) =>
                item.type === "handoff_request"
                  ? [{ id: item.id, status: item.handoffStatus }]
                  : [],
              ),
            ),
          );
        const openCard = cards.pipe(
          Effect.map((all) => all.filter((card) => card.status === "pending")),
          Effect.flatMap((open) =>
            open.length === 1 ? Effect.succeed(open[0]!.id) : Effect.die("not one open card"),
          ),
        );
        const accept = Effect.flatMap(openCard, (turnItemId) =>
          a.handoff.start({
            threadId,
            environmentId: box.environmentId,
            projectId: ProjectId.make("project:box"),
            turnItemId,
          }),
        );
        const runTurn = (id: string, text: string) =>
          send(id, text).pipe(
            Effect.andThen(
              until(a.orchestrator, threadId, (projection) =>
                projection.runs.some((run) => run.status === "running"),
              ),
            ),
          );

        // Mid-turn, the agent asks to move: nothing moves yet.
        yield* runTurn("turn-1", "Wrap up and move this to the box.");
        expect(yield* askToMove).toMatchObject({ environmentId: "unlinked-suggestion" });
        expect(yield* handoffState).toBe(null);
        expect((yield* accept).state).toBe("pending");
        expect((yield* cards).map((card) => card.status)).toEqual(["accepted"]);
        const [accepted] = (yield* a.orchestrator.getThreadProjection(threadId)).turnItems.filter(
          (item) => item.type === "handoff_request",
        );
        if (accepted?.runId == null || accepted.nodeId == null) {
          return yield* Effect.die("The accepted card lost its run or node.");
        }
        const lateDecline = yield* Effect.flip(
          a.orchestrator.dispatch({
            type: "handoff_request.record",
            commandId: CommandId.make("command:handoff:late-decline"),
            threadId,
            runId: accepted.runId,
            nodeId: accepted.nodeId,
            turnItemId: accepted.id,
            handoffStatus: "declined",
          }),
        );
        expect(lateDecline).toMatchObject({
          cause: "This request to move the thread was already answered.",
        });
        // An agent the user works through steers the same turn before it ends:
        // new instructions win.
        yield* until(a.orchestrator, threadId, (projection) =>
          projection.providerTurns.some((turn) => turn.status === "running"),
        );
        const running = (yield* a.orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.status === "running",
        );
        if (running === undefined) return yield* Effect.die("no running turn");
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "web",
          commandId: CommandId.make("command:send:steer"),
          threadId,
          messageId: MessageId.make("message:steer"),
          text: "Actually, stay here.",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: running.id },
        });
        yield* releaseTurn;
        yield* until(
          a.orchestrator,
          threadId,
          (projection) => projection.thread.handoff === undefined,
        );
        yield* idle(a.orchestrator, threadId);
        expect(yield* handoffState).toBe(null);

        // A message queued behind the turn calls the move off too, and then gets its turn.
        yield* runTurn("turn-queued", "Ask once more.");
        yield* askToMove;
        expect((yield* accept).state).toBe("pending");
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:send:queued"),
          threadId,
          messageId: MessageId.make("message:queued"),
          text: "Do this here instead.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
        yield* releaseTurn;
        yield* until(
          a.orchestrator,
          threadId,
          (projection) =>
            projection.thread.handoff === undefined &&
            projection.runs.some(
              (run) => run.userMessageId === "message:queued" && run.status === "running",
            ),
        );
        yield* releaseTurn;
        yield* idle(a.orchestrator, threadId);

        // Declined, the thread stays and the card cannot be answered again. A newer ask
        // replaces one still open.
        yield* runTurn("turn-2", "Ask again.");
        yield* askToMove;
        const declined = yield* openCard;
        yield* a.handoff.cancel({ threadId, turnItemId: declined });
        const rejectedMove = yield* Effect.flip(
          a.orchestrator.dispatch({
            type: "thread.handoff.update",
            commandId: CommandId.make("command:handoff:declined"),
            threadId,
            expected: null,
            handoff: {
              state: "pending",
              handoffId: "declined-move",
              environmentId: box.environmentId,
              label: "Box",
              projectId: ProjectId.make("project:box"),
              acceptedAt: "2026-01-01T00:00:00.000Z",
            },
            acceptRequestId: declined,
          }),
        );
        expect(rejectedMove).toMatchObject({
          cause: "This request to move the thread was already answered.",
        });
        expect(yield* handoffState).toBe(null);
        expect(
          yield* Effect.flip(a.handoff.cancel({ threadId, turnItemId: declined })),
        ).toMatchObject({ reason: "refused" });
        yield* askToMove;
        yield* askToMove;
        expect((yield* cards).map((card) => card.status)).toEqual([
          "accepted",
          "accepted",
          "declined",
          "cancelled",
          "pending",
        ]);
        // An unanswered ask moves nothing and holds nothing up: the thread still takes turns.
        yield* releaseTurn;
        yield* idle(a.orchestrator, threadId);
        expect(yield* handoffState).toBe(null);
        yield* runTurn("turn-3", "Now move it.");
        // Accepted with nothing after it: it moves once the turn ends.
        expect((yield* accept).state).toBe("pending");
        // Settling it while the turn still runs, as a restart's sweep does, leaves it waiting.
        yield* a.handoff.settle(threadId);
        expect(yield* handoffState).toBe("pending");
        yield* releaseTurn;
        yield* until(
          a.orchestrator,
          threadId,
          (projection) => projection.thread.handoff?.state === "departed",
        );
        const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
        if (moved?.state !== "departed") return yield* Effect.die("not departed");
        yield* idle(b.orchestrator, moved.threadId);
        // The box's first turn is the agent's own continuation.
        expect((yield* Ref.get(turns)).at(-1)?.text).toContain("SELF_HANDOFF_CONTINUE");
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("handoffAutoAccept starts an agent-proposed move server-side, no client answering", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const turnEnds = yield* Deferred.make<void>();
      const a = yield* makeLaptop(
        laptopRepo,
        turns,
        Deferred.await(turnEnds),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { handoffAutoAccept: true },
      );
      yield* linkTo(a.links, b, "full-access");
      yield* createThread(a, laptopRepo);
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:autoaccept"),
        threadId,
        messageId: MessageId.make("message:autoaccept"),
        text: "Move this to the box.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some((run) => run.status === "running"),
      );
      const proposed = yield* a.handoff.propose(
        {
          environmentId: laptop.environmentId,
          requestNamespace: "test",
          thread: {
            threadId,
            providerSessionId: "session",
            providerInstanceId: modelSelection.instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 0,
        },
        { environmentId: box.environmentId, continuationPrompt: "SELF_HANDOFF_CONTINUE" },
      );
      expect(proposed.autoAccepted).toBe(true);
      // No start() call: the move started server-side and waits for the turn to end.
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff?.state).toBe(
        "pending",
      );
      // And no card was ever shown for it.
      expect(
        (yield* a.orchestrator.getThreadProjection(threadId)).turnItems.filter(
          (item) => item.type === "handoff_request",
        ),
      ).toHaveLength(0);
      yield* Deferred.succeed(turnEnds, undefined);
      // In production the turn-end watcher settles pending moves; here the
      // test settles once the run has actually ended, as it would.
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.every(
          (run) => !["queued", "starting", "running", "waiting", "preparing"].includes(run.status),
        ),
      );
      yield* a.handoff.settle(threadId);
      yield* until(
        a.orchestrator,
        threadId,
        (projection) => projection.thread.handoff?.state === "departed",
      );
      const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      if (moved?.state !== "departed") return yield* Effect.die("not departed");
      yield* idle(b.orchestrator, moved.threadId);
      expect((yield* Ref.get(turns)).at(-1)?.text).toContain("SELF_HANDOFF_CONTINUE");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("handoffAutoAccept refusal reaches the agent and records no card", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      // Two box projects name this repository, so registration cannot pick
      // one for the move: it refuses instead of guessing.
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns, [
        projectAt("project:box-a", boxRepo),
        projectAt("project:box-b", boxRepo),
      ]);
      const turnEnds = yield* Deferred.make<void>();
      const a = yield* makeLaptop(
        laptopRepo,
        turns,
        Deferred.await(turnEnds),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { handoffAutoAccept: true },
      );
      yield* linkTo(a.links, b, "full-access");
      yield* createThread(a, laptopRepo);
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:autoaccept-refused"),
        threadId,
        messageId: MessageId.make("message:autoaccept-refused"),
        text: "Move this to the box.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some((run) => run.status === "running"),
      );
      const result = yield* Effect.result(
        a.handoff.propose(
          {
            environmentId: laptop.environmentId,
            requestNamespace: "test",
            thread: {
              threadId,
              providerSessionId: "session",
              providerInstanceId: modelSelection.instanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 0,
          },
          { environmentId: box.environmentId, continuationPrompt: "SELF_HANDOFF_CONTINUE" },
        ),
      );
      if (result._tag !== "Failure") return yield* Effect.die("propose should have failed");
      expect(result.failure.reason).toBe("project_required");
      const projection = yield* a.orchestrator.getThreadProjection(threadId);
      // Nothing for the user to answer: no card, no pending move.
      expect(projection.turnItems.filter((item) => item.type === "handoff_request")).toHaveLength(
        0,
      );
      expect(projection.thread.handoff).toBeUndefined();
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("handoffAutoAccept registers the target project when none there has this repository", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      // The box starts with no project at all, so none there has this repository.
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns, []);
      const turnEnds = yield* Deferred.make<void>();
      const a = yield* makeLaptop(
        laptopRepo,
        turns,
        Deferred.await(turnEnds),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { handoffAutoAccept: true },
      );
      yield* linkTo(a.links, b, "full-access");
      yield* createThread(a, laptopRepo);
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:autoaccept-register"),
        threadId,
        messageId: MessageId.make("message:autoaccept-register"),
        text: "Move this to the box.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some((run) => run.status === "running"),
      );
      // The move starts server-side (the project is registered on the box as
      // part of it) instead of surfacing a card the user must rescue.
      const proposed = yield* a.handoff.propose(
        {
          environmentId: laptop.environmentId,
          requestNamespace: "test",
          thread: {
            threadId,
            providerSessionId: "session",
            providerInstanceId: modelSelection.instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 0,
        },
        { environmentId: box.environmentId, continuationPrompt: "SELF_HANDOFF_CONTINUE" },
      );
      expect(proposed.autoAccepted).toBe(true);
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff?.state).toBe(
        "pending",
      );
      yield* Deferred.succeed(turnEnds, undefined);
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.every(
          (run) => !["queued", "starting", "running", "waiting", "preparing"].includes(run.status),
        ),
      );
      yield* a.handoff.settle(threadId);
      yield* until(
        a.orchestrator,
        threadId,
        (projection) => projection.thread.handoff?.state === "departed",
      );
      const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      if (moved?.state !== "departed") return yield* Effect.die("not departed");
      yield* idle(b.orchestrator, moved.threadId);
      expect((yield* Ref.get(turns)).at(-1)?.text).toContain("SELF_HANDOFF_CONTINUE");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("handoffAutoAccept: a project id from this machine is refused, a failed move wakes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns, [
        projectAt("project:box", boxRepo),
        projectAt("project:box-two", boxRepo),
      ]);
      const turnEnds = yield* Deferred.make<void>();
      const a = yield* makeLaptop(
        laptopRepo,
        turns,
        Deferred.await(turnEnds),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { handoffAutoAccept: true },
      );
      yield* linkTo(a.links, b, "full-access");
      yield* createThread(a, laptopRepo);
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:autoaccept-own-id"),
        threadId,
        messageId: MessageId.make("message:autoaccept-own-id"),
        text: "Move this to the box.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some((run) => run.status === "running"),
      );
      const propose = (projectId: string) =>
        a.handoff.propose(
          {
            environmentId: laptop.environmentId,
            requestNamespace: "test",
            thread: {
              threadId,
              providerSessionId: "session",
              providerInstanceId: modelSelection.instanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 0,
          },
          { environmentId: box.environmentId, projectId: ProjectId.make(projectId) },
        );

      const refused = yield* Effect.flip(propose("project:laptop"));
      expect(refused.message).toContain("project:box for ");
      expect(refused.message).toContain("project:box-two for ");
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toBeUndefined();

      yield* propose("project:box-two");
      // Hide Git metadata atomically while checkpoint preparation can still write objects.
      yield* fs.rename(path.join(laptopRepo, ".git"), path.join(root, "hidden-laptop-git"));
      yield* Deferred.succeed(turnEnds, undefined);
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.every(
          (run) => !["queued", "starting", "running", "waiting", "preparing"].includes(run.status),
        ),
      );
      yield* a.handoff.settle(threadId);
      const woken = yield* until(a.orchestrator, threadId, (projection) =>
        projection.messages.some((message) => message.notification?.outcome === "failed"),
      );
      expect(woken.thread.handoff).toBeUndefined();
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("handoffAutoAccept: coordination an agent sends mid-turn does not call the move off", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const turnEnds = yield* Deferred.make<void>();
      const a = yield* makeLaptop(
        laptopRepo,
        turns,
        Deferred.await(turnEnds),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { handoffAutoAccept: true },
      );
      yield* linkTo(a.links, b, "full-access");
      yield* createThread(a, laptopRepo);
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:autoaccept-coord"),
        threadId,
        messageId: MessageId.make("message:autoaccept-coord"),
        text: "Move this to the box.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some((run) => run.status === "running"),
      );
      const proposed = yield* a.handoff.propose(
        {
          environmentId: laptop.environmentId,
          requestNamespace: "test",
          thread: {
            threadId,
            providerSessionId: "session",
            providerInstanceId: modelSelection.instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 0,
        },
        { environmentId: box.environmentId, continuationPrompt: "SELF_HANDOFF_CONTINUE" },
      );
      expect(proposed.autoAccepted).toBe(true);
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff?.state).toBe(
        "pending",
      );
      // An orchestrating agent steers this same turn after the machine accepted: on a
      // client-accepted move that would call the move off (new instructions win), but
      // coordination mid-asking is part of the asking, so the auto-accepted move departs.
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.providerTurns.some((turn) => turn.status === "running"),
      );
      const running = (yield* a.orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.status === "running",
      );
      if (running === undefined) return yield* Effect.die("no running turn");
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: ThreadId.make("thread:orchestrator"),
        commandId: CommandId.make("command:send:coordination"),
        threadId,
        messageId: MessageId.make("message:coordination"),
        text: "Carry on as planned.",
        attachments: [],
        dispatchMode: { type: "steer_active", targetRunId: running.id },
      });
      yield* Deferred.succeed(turnEnds, undefined);
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.every(
          (run) => !["queued", "starting", "running", "waiting", "preparing"].includes(run.status),
        ),
      );
      yield* a.handoff.settle(threadId);
      yield* until(
        a.orchestrator,
        threadId,
        (projection) => projection.thread.handoff?.state === "departed",
      );
      const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      if (moved?.state !== "departed") return yield* Effect.die("not departed");
      yield* idle(b.orchestrator, moved.threadId);
      expect((yield* Ref.get(turns)).at(-1)?.text).toContain("SELF_HANDOFF_CONTINUE");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("handoffAutoAccept: a message the user wrote still calls the move off", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const turnEnds = yield* Deferred.make<void>();
      const a = yield* makeLaptop(
        laptopRepo,
        turns,
        Deferred.await(turnEnds),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { handoffAutoAccept: true },
      );
      yield* linkTo(a.links, b, "full-access");
      yield* createThread(a, laptopRepo);
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:autoaccept-human"),
        threadId,
        messageId: MessageId.make("message:autoaccept-human"),
        text: "Move this to the box.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some((run) => run.status === "running"),
      );
      const proposed = yield* a.handoff.propose(
        {
          environmentId: laptop.environmentId,
          requestNamespace: "test",
          thread: {
            threadId,
            providerSessionId: "session",
            providerInstanceId: modelSelection.instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 0,
        },
        { environmentId: box.environmentId, continuationPrompt: "SELF_HANDOFF_CONTINUE" },
      );
      expect(proposed.autoAccepted).toBe(true);
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff?.state).toBe(
        "pending",
      );
      // The user themself steers the turn after the machine accepted: new instructions
      // win over an auto-accepted move exactly as over a client-accepted one.
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.providerTurns.some((turn) => turn.status === "running"),
      );
      const running = (yield* a.orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.status === "running",
      );
      if (running === undefined) return yield* Effect.die("no running turn");
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:human-steer"),
        threadId,
        messageId: MessageId.make("message:human-steer"),
        text: "Actually, stay here.",
        attachments: [],
        dispatchMode: { type: "steer_active", targetRunId: running.id },
      });
      yield* Deferred.succeed(turnEnds, undefined);
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.every(
          (run) => !["queued", "starting", "running", "waiting", "preparing"].includes(run.status),
        ),
      );
      yield* a.handoff.settle(threadId);
      yield* until(
        a.orchestrator,
        threadId,
        (projection) => projection.thread.handoff === undefined,
      );
      yield* idle(a.orchestrator, threadId);
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toBeUndefined();
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live.each([
  { turn: "new", queued: false, ignored: false },
  { turn: "completed command", queued: true, ignored: false },
  { turn: "lagging replica", queued: true, ignored: false },
  { turn: "provider buffer", queued: false, ignored: false },
  { turn: "checkout file", queued: true, ignored: false },
  { turn: "escaping checkout", queued: false, ignored: false },
  { turn: "symlink", queued: false, ignored: false },
  { turn: "lost reply", queued: false, ignored: false },
  { turn: "host file", queued: false, ignored: false },
  { turn: "refused import", queued: false, ignored: false },
  { turn: "queued", queued: true, ignored: false },
  { turn: "workspace with ignored data", queued: false, ignored: true },
])(
  "places a $turn turn before provider start at load 33 on 12 cores",
  ({ turn, queued, ignored }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        if (turn === "lagging replica") {
          yield* fs.writeFileString(path.join(laptopRepo, "app.ts"), "export const version = 2;\n");
          yield* git(laptopRepo, ["commit", "--quiet", "-am", "published update"]);
          yield* git(laptopRepo, ["push", "--quiet", "origin", "main"]);
          // The receiver's upstream mirror stays at the previous commit.
          yield* git(boxRepo, ["config", "remote.origin.uploadpack", "false"]);
        }
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(
          boxRepo,
          path.join(root, "box-state"),
          turns,
          undefined,
          undefined,
          idleProbes,
        );
        const release = yield* Deferred.make<void>();
        const a = yield* makeLaptop(
          laptopRepo,
          turns,
          queued ? Deferred.await(release) : undefined,
          turn === "lost reply" ? yield* Ref.make(1) : undefined,
          turn === "refused import"
            ? fs
                .writeFileString(path.join(laptopRepo, ".gitignore"), "unsaved.txt\n")
                .pipe(Effect.orDie)
            : undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          {
            handoffAutoAccept: true,
            providerInstances: {
              [modelSelection.instanceId]: {
                driver: ProviderDriverKind.make("codex"),
                seatGroup: "personal",
              },
            },
          },
          overloadedProbes,
        );
        yield* createThread(a, laptopRepo);
        if (queued) {
          yield* a.orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:send:first"),
            threadId,
            messageId: MessageId.make("message:first"),
            text:
              turn === "checkout file"
                ? `See [app](${laptopRepo}/app.ts:1).`
                : "Finish the first request.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
          yield* until(a.orchestrator, threadId, (p) =>
            p.runs.some((run) => run.status === "running"),
          );
        }
        yield* linkTo(a.links, b, "full-access");
        if (ignored)
          yield* fs.writeFileString(path.join(laptopRepo, ".gitignore"), "unsaved.txt\n");
        yield* fs.writeFileString(path.join(laptopRepo, "unsaved.txt"), "local data");
        if (turn === "symlink")
          yield* fs.symlink("../seed/app.ts", path.join(laptopRepo, "alias.ts"));
        const prompt =
          turn === "host file"
            ? "Read the 3,963 records in /var/lib/local/sessions."
            : turn === "checkout file"
              ? `Check ${laptopRepo}/unsaved.txt`
              : turn === "escaping checkout"
                ? `Check ${laptopRepo}/../seed/app.ts`
                : turn === "symlink"
                  ? `Check ${laptopRepo}/alias.ts`
                  : "Check the uncommitted file.";
        const completed = turn === "completed command" || turn === "provider buffer";
        const notification = {
          source: { kind: "command" as const },
          outcome: "completed" as const,
          summary: "Build ended",
          detail: prompt,
        };
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: completed ? "agent" : "user",
          creationSource: turn === "provider buffer" ? "provider" : completed ? "server" : "web",
          ...(completed ? { notification } : {}),
          commandId: CommandId.make("command:send:balance"),
          threadId,
          messageId: MessageId.make("message:balance"),
          text: prompt,
          attachments: [],
          dispatchMode: { type: queued || completed ? "queue_after_active" : "start_immediately" },
        });
        if (queued) {
          expect((yield* a.orchestrator.getThreadProjection(threadId)).runs.at(-1)?.status).toBe(
            "queued",
          );
          yield* Deferred.succeed(release, undefined);
        }
        const source = yield* idle(a.orchestrator, threadId);
        const moved = source.thread.handoff;
        if (
          ignored ||
          turn === "provider buffer" ||
          turn === "host file" ||
          turn === "escaping checkout" ||
          turn === "symlink" ||
          turn === "refused import"
        ) {
          if (turn === "refused import" || turn === "symlink") expect(moved?.state).toBe("failed");
          else expect(moved).toBeUndefined();
          expect((yield* Ref.get(turns)).map((turn) => turn.threadId)).toEqual([threadId]);
          return;
        }
        expect(moved?.state).toBe("departed");
        if (moved?.state !== "departed") return yield* Effect.die("not departed");
        const target = yield* idle(b.orchestrator, moved.threadId);
        expect(
          yield* fs.readFileString(path.join(target.thread.worktreePath!, "unsaved.txt")),
        ).toBe("local data");
        expect((yield* Ref.get(turns)).map((turn) => turn.threadId)).toEqual(
          queued ? [threadId, moved.threadId] : [moved.threadId],
        );
        if (turn === "lagging replica") {
          expect(
            yield* fs.readFileString(path.join(target.thread.worktreePath!, "app.ts")),
          ).toContain("version = 2");
          expect(yield* fs.readFileString(path.join(boxRepo, "app.ts"))).toContain("version = 1");
        }
        if (turn === "checkout file") {
          expect(target.messages.map((m) => m.text)).toContain("See [app](./app.ts:1).");
        }
        const expected = turn === "checkout file" ? "Check ./unsaved.txt" : prompt;
        const received = target.messages.filter((m) => m.text === expected);
        expect(received).toHaveLength(1);
        if (completed) expect(received[0]?.notification).toEqual(notification);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("moves a dispatched first delegate and delivers one result to its parent", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(
        boxRepo,
        path.join(root, "box-state"),
        turns,
        undefined,
        undefined,
        idleProbes,
      );
      const releaseParent = yield* Deferred.make<void>();
      const a = yield* makeLaptop(
        laptopRepo,
        turns,
        Deferred.await(releaseParent),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          handoffAutoAccept: true,
          providerInstances: {
            [modelSelection.instanceId]: {
              driver: ProviderDriverKind.make("codex"),
              seatGroup: "personal",
            },
          },
        },
        overloadedProbes,
        undefined,
        true,
      );
      yield* createThread(a, laptopRepo);
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:delegate-parent"),
        threadId,
        messageId: MessageId.make("message:delegate-parent"),
        text: "Delegate a checkout review.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      const parent = yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some((run) => run.status === "running"),
      );
      const parentRun = parent.runs[0]!;
      yield* linkTo(a.links, b, "full-access");
      yield* a.orchestrator.dispatch({
        type: "delegated_task.request",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make("command:delegate:placement"),
        parentThreadId: threadId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        task: "Review the checkout.",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
      });
      const delegated = (yield* a.orchestrator.getThreadProjection(threadId)).subagents[0]!;
      const childId = delegated.childThreadId!;
      expect(childId).toBeTruthy();
      const allocated = yield* a.orchestrator.getThreadProjection(childId);
      expect(allocated.runs[0]?.providerThreadId).toBeTruthy();
      const source = yield* until(
        a.orchestrator,
        childId,
        (projection) =>
          projection.thread.handoff?.state === "departed" ||
          projection.runs.some((run) => run.startedAt !== null),
      );
      const moved = source.thread.handoff;
      expect(moved?.state).toBe("departed");
      if (moved?.state !== "departed") return yield* Effect.die("delegate did not move");
      const target = yield* idle(b.orchestrator, moved.threadId).pipe(
        Effect.timeout("20 seconds"),
        Effect.tapError((cause) => Effect.logError("Moved delegate did not finish", { cause })),
      );
      expect(target.runs.at(-1)?.status).toBe("completed");
      yield* Deferred.succeed(releaseParent, undefined);
      const completed = yield* until(a.orchestrator, threadId, (projection) =>
        projection.messages.some((message) =>
          message.delegatedCompletion?.taskIds.includes(delegated.id),
        ),
      ).pipe(
        Effect.timeout("20 seconds"),
        Effect.tapError((cause) =>
          Effect.logError("Moved delegate did not deliver a parent result", { cause }),
        ),
      );
      expect(
        completed.messages.filter((message) =>
          message.delegatedCompletion?.taskIds.includes(delegated.id),
        ),
      ).toHaveLength(1);
      const task = completed.subagents.find((entry) => entry.id === delegated.id);
      expect(task?.status).toBe("completed");
      expect(task?.result).toContain("box replied.");
      expect((yield* Ref.get(turns)).filter((turn) => turn.threadId === childId)).toHaveLength(0);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

// state:svc.concurrency=settled-predecessor,active-predecessor
it.live("ready queued-head placement: pending messages retained in order, exactly once", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(
        boxRepo,
        path.join(root, "box-state"),
        turns,
        undefined,
        undefined,
        idleProbes,
      );
      const release = yield* Deferred.make<void>();
      const a = yield* makeLaptop(
        laptopRepo,
        turns,
        Deferred.await(release),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          handoffAutoAccept: true,
          providerInstances: {
            [modelSelection.instanceId]: {
              driver: ProviderDriverKind.make("codex"),
              seatGroup: "personal",
            },
          },
        },
        overloadedProbes,
        undefined,
        true,
      );
      yield* createThread(a, laptopRepo);
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:ready-head-first"),
        threadId,
        messageId: MessageId.make("message:ready-head-first"),
        text: "First request.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some((run) => run.status === "running"),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:ready-head-second"),
        threadId,
        messageId: MessageId.make("message:ready-head-second"),
        text: "Second request.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
      });
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:ready-head-third"),
        threadId,
        messageId: MessageId.make("message:ready-head-third"),
        text: "Third request.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
      });
      // Settle the predecessor; the ready queued head then places, with
      // every message retained across the handoff.
      yield* Deferred.succeed(release, undefined);
      const source = yield* until(
        a.orchestrator,
        threadId,
        (projection) => projection.thread.handoff?.state === "departed",
      ).pipe(
        Effect.timeout("20 seconds"),
        Effect.tapError((cause) => Effect.logError("Ready queued head did not move", { cause })),
      );
      const moved = source.thread.handoff;
      if (moved?.state !== "departed") return yield* Effect.die("queued head did not move");
      const target = yield* idle(b.orchestrator, moved.threadId).pipe(
        Effect.timeout("20 seconds"),
        Effect.tapError((cause) => Effect.logError("Moved queued head did not finish", { cause })),
      );
      // Every pending message retained in order, exactly once. The import
      // remaps IDs by ordinal, so retention is checked on text and count.
      expect(
        target.messages.filter((message) => message.role === "user").map((message) => message.text),
      ).toEqual(["First request.", "Second request.", "Third request."]);
      // First two turns ran locally (placement hysteresis stays for the
      // second), the ready queued head placed and ran on the destination.
      expect((yield* Ref.get(turns)).map((turn) => turn.threadId)).toEqual([
        threadId,
        threadId,
        moved.threadId,
      ]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("ready queued-head placement: an active predecessor keeps the thread immovable", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(
        boxRepo,
        path.join(root, "box-state"),
        turns,
        undefined,
        undefined,
        idleProbes,
      );
      const release = yield* Deferred.make<void>();
      const a = yield* makeLaptop(
        laptopRepo,
        turns,
        Deferred.await(release),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          handoffAutoAccept: true,
          providerInstances: {
            [modelSelection.instanceId]: {
              driver: ProviderDriverKind.make("codex"),
              seatGroup: "personal",
            },
          },
        },
        overloadedProbes,
        undefined,
        true,
      );
      yield* createThread(a, laptopRepo);
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:active-first"),
        threadId,
        messageId: MessageId.make("message:active-first"),
        text: "First request.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some((run) => run.status === "running"),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:active-second"),
        threadId,
        messageId: MessageId.make("message:active-second"),
        text: "Second request.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
      });
      yield* a.handoff.balance();
      yield* a.handoff.balance();
      const held = yield* a.orchestrator.getThreadProjection(threadId);
      expect(held.thread.handoff).toBeUndefined();
      expect(held.runs.at(-1)?.status).toBe("queued");
      yield* Deferred.succeed(release, undefined);
      yield* idle(a.orchestrator, threadId);
      // The first turn ran locally; what runs after the predecessor settles is
      // the positive case, not this control.
      expect((yield* Ref.get(turns))[0]?.threadId).toBe(threadId);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("ready queued-head placement: an external-path prompt stays local", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(
        boxRepo,
        path.join(root, "box-state"),
        turns,
        undefined,
        undefined,
        idleProbes,
      );
      const a = yield* makeLaptop(
        laptopRepo,
        turns,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          handoffAutoAccept: true,
          providerInstances: {
            [modelSelection.instanceId]: {
              driver: ProviderDriverKind.make("codex"),
              seatGroup: "personal",
            },
          },
        },
        overloadedProbes,
        undefined,
        true,
      );
      yield* createThread(a, laptopRepo);
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:external-first"),
        threadId,
        messageId: MessageId.make("message:external-first"),
        text: "First request.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      yield* idle(a.orchestrator, threadId);
      yield* linkTo(a.links, b, "full-access");
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:external-second"),
        threadId,
        messageId: MessageId.make("message:external-second"),
        text: "Read the records in /var/lib/local/sessions.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      const done = yield* idle(a.orchestrator, threadId);
      expect(done.thread.handoff).toBeUndefined();
      expect((yield* Ref.get(turns)).map((turn) => turn.threadId)).toEqual([threadId, threadId]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("human priority: a ready human head preempts an automatic turn-end check", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { laptopRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const gate = yield* Deferred.make<void>();
      const turnCount = yield* Ref.make(0);
      const holdSecondTurn = Ref.updateAndGet(turnCount, (n) => n + 1).pipe(
        Effect.flatMap((n) => (n === 2 ? Deferred.await(gate) : Effect.void)),
      );
      const a = yield* makeLaptop(laptopRepo, turns, holdSecondTurn);
      yield* createThread(a, laptopRepo);
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:priority-first"),
        threadId,
        messageId: MessageId.make("message:priority-first"),
        text: "First request.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      yield* idle(a.orchestrator, threadId);
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "agent",
        creationSource: "server",
        commandId: CommandId.make("server:turn-end-check:priority"),
        threadId,
        messageId: MessageId.make("message:turn-end-check:1:c=codeguard"),
        text: "[T3 Code turn check, not the user]\n\nCheck it.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
      });
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some((run) => run.status === "running" && run.ordinal === 2),
      );
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:priority-human"),
        threadId,
        messageId: MessageId.make("message:priority-human"),
        text: "Human follow-up.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
      });
      const queued = yield* a.orchestrator.getThreadProjection(threadId);
      const humanRequestedAt = queued.runs[2]!.requestedAt;
      yield* a.handoff.balance();
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some((run) => run.status === "interrupted"),
      );
      yield* Deferred.succeed(gate, undefined);
      const done = yield* idle(a.orchestrator, threadId).pipe(Effect.timeout("20 seconds"));
      const check = done.runs[1]!;
      const human = done.runs[2]!;
      expect(check.status).not.toBe("completed");
      expect(human.status).toBe("completed");
      expect(human.startedAt).not.toBeNull();
      expect(
        DateTime.toEpochMillis(human.startedAt!) - DateTime.toEpochMillis(humanRequestedAt),
      ).toBeLessThan(60_000);
      const captured = yield* Ref.get(turns);
      expect(captured.length).toBeGreaterThanOrEqual(2);
      expect(captured.every((turn) => turn.threadId === threadId)).toBe(true);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("human priority: an active human turn is never preempted", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { laptopRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const gate = yield* Deferred.make<void>();
      const a = yield* makeLaptop(laptopRepo, turns, Deferred.await(gate));
      yield* createThread(a, laptopRepo);
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:priority-active-first"),
        threadId,
        messageId: MessageId.make("message:priority-active-first"),
        text: "First request.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some((run) => run.status === "running"),
      );
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:priority-active-second"),
        threadId,
        messageId: MessageId.make("message:priority-active-second"),
        text: "Second request.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
      });
      yield* a.handoff.balance();
      const held = yield* a.orchestrator.getThreadProjection(threadId);
      expect(held.turnItems.some((item) => item.type === "run_interrupt_request")).toBe(false);
      expect(held.runs[0]?.status).toBe("running");
      expect(held.runs[1]?.status).toBe("queued");
      yield* Deferred.succeed(gate, undefined);
      yield* idle(a.orchestrator, threadId);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

// state:svc.concurrency=alone,writer-holds-lock
it.live("human priority: balance does not read full thread messages on active non-check runs", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { laptopRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const gate = yield* Deferred.make<void>();
      let fullMessageReads = 0;
      const a = yield* makeLaptop(
        laptopRepo,
        turns,
        Deferred.await(gate),
        undefined,
        undefined,
        undefined,
        undefined,
        Effect.sync(() => {
          fullMessageReads += 1;
        }),
      );
      yield* createThread(a, laptopRepo);
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:no-message-scan"),
        threadId,
        messageId: MessageId.make("message:no-message-scan"),
        text: "Active human turn.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some((run) => run.status === "running"),
      );
      fullMessageReads = 0;
      yield* a.handoff.balance();
      expect(fullMessageReads).toBe(0);
      yield* Deferred.succeed(gate, undefined);
      yield* idle(a.orchestrator, threadId);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("human priority: an automatic head does not preempt an automatic check", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { laptopRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const gate = yield* Deferred.make<void>();
      const turnCount = yield* Ref.make(0);
      const holdSecondTurn = Ref.updateAndGet(turnCount, (n) => n + 1).pipe(
        Effect.flatMap((n) => (n === 2 ? Deferred.await(gate) : Effect.void)),
      );
      const a = yield* makeLaptop(laptopRepo, turns, holdSecondTurn);
      yield* createThread(a, laptopRepo);
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:priority-auto-first"),
        threadId,
        messageId: MessageId.make("message:priority-auto-first"),
        text: "First request.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      yield* idle(a.orchestrator, threadId);
      for (const depth of [1, 2]) {
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "server",
          commandId: CommandId.make(`server:turn-end-check:auto-${depth}`),
          threadId,
          messageId: MessageId.make(`message:turn-end-check:${depth}:c=codeguard`),
          text: "[T3 Code turn check, not the user]\n\nCheck it.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
      }
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some((run) => run.status === "running" && run.ordinal === 2),
      );
      yield* a.handoff.balance();
      const held = yield* a.orchestrator.getThreadProjection(threadId);
      expect(held.turnItems.some((item) => item.type === "run_interrupt_request")).toBe(false);
      expect(held.runs[1]?.status).toBe("running");
      yield* Deferred.succeed(gate, undefined);
      yield* idle(a.orchestrator, threadId);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a pending move settled too early departs on the watcher tick, no later turn needed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const turnEnds = yield* Deferred.make<void>();
      const a = yield* makeLaptop(
        laptopRepo,
        turns,
        Deferred.await(turnEnds),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { handoffAutoAccept: true },
      );
      yield* linkTo(a.links, b, "full-access");
      yield* createThread(a, laptopRepo);
      yield* a.handoff.start_();
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:pendingretry"),
        threadId,
        messageId: MessageId.make("message:pendingretry"),
        text: "Move this to the box.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some((run) => run.status === "running"),
      );
      const proposed = yield* a.handoff.propose(
        {
          environmentId: laptop.environmentId,
          requestNamespace: "test",
          thread: {
            threadId,
            providerSessionId: "session",
            providerInstanceId: modelSelection.instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 0,
        },
        { environmentId: box.environmentId, continuationPrompt: "SELF_HANDOFF_CONTINUE" },
      );
      expect(proposed.autoAccepted).toBe(true);
      // Settle while the turn is still live, as the turn-end event can: the
      // move stays pending, and no further turn ends on this thread.
      yield* a.handoff.settle(threadId);
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff?.state).toBe(
        "pending",
      );
      yield* Deferred.succeed(turnEnds, undefined);
      yield* until(
        a.orchestrator,
        threadId,
        (projection) => projection.thread.handoff?.state === "departed",
      );
      const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      if (moved?.state !== "departed") return yield* Effect.die("not departed");
      yield* idle(b.orchestrator, moved.threadId);
      expect((yield* Ref.get(turns)).at(-1)?.text).toContain("SELF_HANDOFF_CONTINUE");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move accepted while startup recovery runs departs when its turn ends", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      yield* git(boxRepo, ["remote", "remove", "origin"]);
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const turnEnds = yield* Deferred.make<void>();
      // The startup sweep stops once it has seen the turn still running.
      const sweepSawTurn = yield* Deferred.make<void>();
      const sweepResumes = yield* Deferred.make<void>();
      const pauseSweep = yield* Ref.make(false);
      const a = yield* makeLaptop(
        laptopRepo,
        turns,
        Deferred.await(turnEnds),
        undefined,
        undefined,
        undefined,
        undefined,
        Ref.getAndSet(pauseSweep, false).pipe(
          Effect.flatMap((pause) =>
            pause
              ? Deferred.succeed(sweepSawTurn, undefined).pipe(
                  Effect.andThen(Deferred.await(sweepResumes)),
                )
              : Effect.void,
          ),
        ),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* createThread(a, laptopRepo);
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:startup"),
        threadId,
        messageId: MessageId.make("message:startup"),
        text: "Move this to the box.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some((run) => run.status === "running"),
      );
      yield* a.handoff.propose(
        {
          environmentId: laptop.environmentId,
          requestNamespace: "test",
          thread: {
            threadId,
            providerSessionId: "session",
            providerInstanceId: modelSelection.instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 0,
        },
        { environmentId: box.environmentId, continuationPrompt: "SELF_HANDOFF_CONTINUE" },
      );
      const card = (yield* a.orchestrator.getThreadProjection(threadId)).turnItems.find(
        (item) => item.type === "handoff_request",
      );
      if (card === undefined) return yield* Effect.die("no card");
      const accepted = yield* a.handoff.start({
        threadId,
        environmentId: box.environmentId,
        projectId: ProjectId.make("project:box"),
        turnItemId: card.id,
      });
      expect(accepted.state).toBe("pending");

      yield* Ref.set(pauseSweep, true);
      // The turn ends after the sweep looked and before the server watches turns end.
      yield* a.handoff.start_();
      yield* Deferred.await(sweepSawTurn);
      yield* Deferred.succeed(turnEnds, undefined);
      // Its checkpoint lands too: that settles the run once more, and a watcher would see it.
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.every((run) => run.checkpointId != null),
      );
      yield* Deferred.succeed(sweepResumes, undefined);
      yield* until(
        a.orchestrator,
        threadId,
        (projection) => projection.thread.handoff?.state === "departed",
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

const encodeTurnItem = Schema.encodeUnknownEffect(OrchestrationV2TurnItem);
/** A move card as clients built before `failure` decode it. */
const decodeBeforeFailure = Schema.decodeUnknownEffect(
  Schema.Struct({
    type: Schema.Literal("handoff_request"),
    handoffStatus: Schema.Literals(["pending", "accepted", "declined", "cancelled"]),
  }),
);

it.live("an agent's accepted move that then fails does not read as accepted", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-thread-handoff-" });
      // A folder with no commit: the move is refused only once it departs.
      const laptopFolder = path.join(root, "laptop-scratch");
      const boxFolder = path.join(root, "box-scratch");
      yield* fileSystem.makeDirectory(laptopFolder);
      yield* fileSystem.makeDirectory(boxFolder);
      yield* git(laptopFolder, ["init", "--quiet", "--initial-branch=main"]);
      yield* fileSystem.writeFileString(path.join(laptopFolder, "notes.md"), "# findings\n");
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxFolder, path.join(root, "box-state"), turns);
      const releases = yield* Queue.unbounded<void>();
      const a = yield* makeLaptop(laptopFolder, turns, Queue.take(releases));
      yield* linkTo(a.links, b, "full-access");
      yield* a.handoff.start_();
      yield* createThread(a, laptopFolder);
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:move-fails"),
        threadId,
        messageId: MessageId.make("message:move-fails"),
        text: "Move this to the box.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some((run) => run.status === "running"),
      );
      yield* a.handoff.propose(
        {
          environmentId: laptop.environmentId,
          requestNamespace: "test",
          thread: {
            threadId,
            providerSessionId: "session",
            providerInstanceId: modelSelection.instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 0,
        },
        { environmentId: box.environmentId },
      );
      const card = a.orchestrator.getThreadProjection(threadId).pipe(
        Effect.map((projection) =>
          projection.turnItems.find((item) => item.type === "handoff_request"),
        ),
        Effect.filterOrElse(
          (item) => item !== undefined,
          () => Effect.die("no card"),
        ),
      );
      expect(
        (yield* a.handoff.start({
          threadId,
          environmentId: box.environmentId,
          projectId: ProjectId.make("project:box"),
          turnItemId: (yield* card).id,
        })).state,
      ).toBe("pending");
      yield* Queue.offer(releases, undefined);
      const failed = yield* until(
        a.orchestrator,
        threadId,
        (projection) => projection.thread.handoff?.state === "failed",
      );
      expect(failed.thread.handoff).toMatchObject({ state: "failed" });
      // The agent that asked reads the card, not the thread's move: it must carry the failure.
      const lastError =
        failed.thread.handoff?.state === "failed" ? failed.thread.handoff.lastError : "";
      expect(yield* card).toMatchObject({ handoffStatus: "accepted", failure: lastError });
      // Clients built before `failure` existed still decode the card: they knew only these statuses.
      const encoded = yield* encodeTurnItem(yield* card);
      expect(yield* decodeBeforeFailure(encoded)).toEqual({
        type: "handoff_request",
        handoffStatus: "accepted",
      });
      // The agent ended its turn waiting for the move, so the failure wakes it.
      const woken = yield* until(a.orchestrator, threadId, (projection) =>
        projection.messages.some((message) => message.notification?.outcome === "failed"),
      );
      expect(
        woken.messages.find((message) => message.notification?.outcome === "failed")?.text,
      ).toContain(lastError);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("pulls an approved proposal over the destination's only link and replays its receipt", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const finish = yield* Deferred.make<void>();
      const source = yield* makeLaptop(laptopRepo, turns, Deferred.await(finish));
      const loseReceipt = yield* Ref.make(true);
      const peer = yield* servePeer(
        { ...laptop, capabilities: { ...laptop.capabilities, threadHandoffPull: true } },
        Layer.empty,
        PullHttp.layer.pipe(
          Layer.provide(
            Layer.succeed(ThreadHandoff.ThreadHandoff, {
              ...source.handoff,
              answerPull: (caller, request) =>
                Effect.gen(function* () {
                  const bytes = yield* source.handoff.answerPull(caller, request);
                  return request.step === "complete" && (yield* Ref.getAndSet(loseReceipt, false))
                    ? bytes.subarray(0, 4)
                    : bytes;
                }),
            }),
          ),
        ),
      );
      const project = projectAt("project:box", boxRepo);
      const target = yield* makeLaptop(
        boxRepo,
        turns,
        undefined,
        undefined,
        undefined,
        [project],
        undefined,
        undefined,
        box,
      );
      yield* linkTo(target.links, peer, "full-access");
      yield* createThread(source, laptopRepo);
      const attachment = {
        type: "file" as const,
        id: createAttachmentId(threadId, "txt")!,
        name: "context.txt",
        mimeType: "text/plain",
        sizeBytes: 5,
      };
      yield* fs.writeFileString(
        resolveAttachmentPath({ attachmentsDir: source.attachmentsDir, attachment })!,
        "hello",
      );
      yield* source.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:pull"),
        threadId,
        messageId: MessageId.make("message:pull"),
        text: "Bring my changes home",
        attachments: [attachment],
        dispatchMode: { type: "start_immediately" },
      });
      yield* until(source.orchestrator, threadId, (p) =>
        p.runs.some((run) => run.status === "running"),
      );
      yield* source.handoff.propose(
        {
          environmentId: laptop.environmentId,
          requestNamespace: "test",
          thread: {
            threadId,
            providerSessionId: "session",
            providerInstanceId: modelSelection.instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 0,
        },
        {
          environmentId: box.environmentId,
          projectId: project.id,
          continuationPrompt: "Pick up here.",
        },
      );
      const read = source.orchestrator.getThreadProjection(threadId);
      const card = (yield* read).turnItems.find((item) => item.type === "handoff_request")!;
      const selected = {
        ...modelSelection,
        model: "gpt-6.3-astra",
        options: [{ id: "reasoningEffort", value: "medium" }],
      };
      const input = {
        modelSelection: selected,
        sourceEnvironmentId: laptop.environmentId,
        threadId,
        turnItemId: card.id,
        projectId: project.id,
      };
      expect((yield* read).thread.handoff).toBeUndefined();
      expect((yield* Effect.flip(target.pull.pull(input))).message).toContain("current turn");
      yield* Deferred.succeed(finish, undefined);
      yield* idle(source.orchestrator, threadId);
      yield* fs.writeFileString(path.join(laptopRepo, "notes.md"), "work");
      const supported = yield* Ref.getAndSet(peer.descriptor, laptop);
      expect((yield* Effect.flip(target.pull.pull(input))).message).toContain("Update");
      yield* Ref.set(peer.descriptor, supported);
      const [session] = yield* peer.linkedSessions;
      const access = (level: "read-only" | "full-access") =>
        peer.auth.setClientAccess(AuthEnvironmentScope.literals, session!.sessionId, level);
      expect(yield* access("read-only")).toBe(true);
      expect((yield* Effect.flip(target.pull.pull(input))).reason).toBe("refused");
      expect(yield* access("full-access")).toBe(true);
      const other = yield* layerLinkingEnvironment(descriptorOf("environment-other", "Other")).pipe(
        Layer.build,
      );
      const otherLinks = Context.get(other, PeerLinks.PeerLinks);
      yield* linkTo(otherLinks, peer, "full-access");
      const wrong = yield* otherLinks.resolve(laptop.environmentId);
      const denied = yield* PullProtocol.exchange(wrong, { ...input, step: "prepare" }).pipe(
        Effect.provide(FetchHttpClient.layer),
        Effect.flip,
      );
      expect(denied.reason).toBe("refused");
      expect((yield* read).thread.handoff).toBeUndefined();
      expect(
        (yield* Effect.flip(target.pull.pull({ ...input, modelSelection }))).message,
      ).toContain("unavailable");
      expect((yield* read).thread.handoff).toBeUndefined();
      const lost = yield* Effect.flip(target.pull.pull(input));
      expect(lost.reason, lost.message).toBe("failed");
      expect((yield* read).thread.handoff?.state).toBe("departed");
      const moved = yield* target.pull.pull(input);
      expect(moved.state).toBe("departed");
      if (moved.state !== "departed") return;
      expect((yield* read).thread.handoff).toEqual(moved);
      const there = yield* idle(target.orchestrator, moved.threadId);
      expect(there.thread.projectId).toBe(project.id);
      expect(there.thread.modelSelection).toEqual(selected);
      expect(there.runs[0]?.modelSelection).toEqual(selected);
      expect(yield* fs.readFileString(path.join(there.thread.worktreePath!, "notes.md"))).toBe(
        "work",
      );
      const message = there.messages.find((m) => m.text === "Bring my changes home")!;
      expect(
        yield* fs.readFileString(
          resolveAttachmentPath({
            attachmentsDir: target.attachmentsDir,
            attachment: message.attachments[0]!,
          })!,
        ),
      ).toBe("hello");
      const first = (yield* Ref.get(turns)).at(-1)?.text;
      expect(first).toContain("Pick up here.");
      expect(first).toContain("Bring my changes home");
      expect(yield* target.pull.pull(input)).toEqual(moved);
      expect((yield* target.orchestrator.getThreadProjection(moved.threadId)).runs).toHaveLength(1);
      expect(yield* source.links.list).toEqual([]);
      // A replacement session naming the same environment cannot collect the receipt or files.
      const replacement = yield* layerLinkingEnvironment(box).pipe(Layer.build);
      const replacementLinks = Context.get(replacement, PeerLinks.PeerLinks);
      yield* linkTo(replacementLinks, peer, "full-access");
      const second = yield* replacementLinks.resolve(laptop.environmentId);
      for (const step of ["prepare", "export"] as const) {
        const error = yield* PullProtocol.exchange(second, { ...input, step }).pipe(
          Effect.provide(FetchHttpClient.layer),
          Effect.flip,
        );
        expect(error.reason).toBe("refused");
      }
    }),
  ).pipe(Effect.provide(layerTestHost)),
);
