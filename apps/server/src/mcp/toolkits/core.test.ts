import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  GitRefName,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ChatImageAttachment } from "@t3tools/contracts/chatAttachment";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2Run,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpQueueEntry,
  OrchestratorMcpQueueList,
  OrchestratorMcpThreadReadResult,
} from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { formatAssistantCitationHref } from "@t3tools/shared/assistantCitations";
import { htmlRenderFromToolItem } from "@t3tools/shared/toolOutput";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import { makeTestAnalytics } from "../../../testkit/AnalyticsFixtures.ts";
import * as McpToolkitSupport from "../../../testkit/McpToolkitSupport.ts";
import {
  makeRun,
  makeTurnItem,
  runEvent,
  threadCreatedEvent,
} from "../../../testkit/PersistenceFixtures.ts";
import * as AssetSigner from "../../assets/AssetSigner.ts";
import * as ServerConfig from "../../config.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectWorker from "../../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as PeerForwarding from "../../peer/PeerForwarding.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderRegistryMock from "../../provider/testUtils/providerRegistryMock.ts";
import {
  OrchestratorCommandRejectedError,
  OrchestratorDispatchError,
  OrchestratorProjectionError,
  OrchestratorProviderSelectionBusyError,
  OrchestratorThreadMovedError,
} from "../../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadViewers from "../../orchestration-v2/ThreadViewers.ts";
import * as PreviewBrowser from "../../preview/PreviewBrowser.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as AnalyticsService from "../../telemetry/AnalyticsService.ts";
import * as McpHttpServer from "../McpHttpServer.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../McpToolAccess.testkit.ts";
import { dispatchFailure } from "../threadAccess.ts";
import * as ToolFailures from "../ToolFailures.ts";
import * as AttachmentHandlers from "./attachment/handlers.ts";
import { McpAttachmentInput } from "./attachment/input.ts";
import * as EnvironmentHandlers from "./environment/handlers.ts";

const environmentId = EnvironmentId.make("mcp-core-environment");
const threadId = ThreadId.make("mcp-core-thread");
const fullAccessThreadId = ThreadId.make("mcp-core-full-access-thread");

const declaredFailure = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text" ? JSON.parse(text.text) : undefined;
};

const decodeMcpAttachmentInput = Schema.decodeUnknownEffect(McpAttachmentInput);
const decodeThreadReadResult = Schema.decodeUnknownEffect(OrchestratorMcpThreadReadResult);
const decodeQueueList = Schema.decodeUnknownEffect(OrchestratorMcpQueueList);
const decodeQueueEntry = Schema.decodeUnknownEffect(OrchestratorMcpQueueEntry);

const scope: McpInvocationContext.McpInvocationScope = {
  environmentId,
  requestNamespace: "mcp-core-session",
  thread: {
    threadId,
    providerSessionId: "mcp-core-session",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
};

const clientScope = (
  access: McpInvocationContext.McpClientCaller["access"],
  sessionId = "session-1",
): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: `client:${sessionId}`,
  thread: undefined,
  client: { sessionId, label: "Claude Code", access },
  issuedAt: 0,
  capabilities: new Set(["orchestration", "worktree", "pull-requests", "issues"]),
});

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "mcp-core", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-core", version: "1" },
  },
  getClient: Effect.die("unused"),
});

interface CoreSupportOptions {
  readonly adapterRegistry?: Layer.Layer<ProviderAdapterRegistry.ProviderAdapterRegistryV2>;
  readonly prefix?: string;
  readonly seedThreads?: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly wrapThreads?: (
    real: ThreadManagement.ThreadManagementService["Service"],
  ) => Partial<ThreadManagement.ThreadManagementService["Service"]>;
  readonly wrapScheduledTasks?: (
    real: ScheduledTaskService.ScheduledTaskService["Service"],
  ) => Partial<ScheduledTaskService.ScheduledTaskService["Service"]>;
}

const seedThreadsLayer = (shells: ReadonlyArray<OrchestrationV2ThreadShell>) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      if (shells.length === 0) return;
      const eventSink = yield* EventSink.EventSinkV2;
      const events: ReadonlyArray<OrchestrationV2DomainEvent> = shells.flatMap((shell, index) => {
        const threadEvent = threadCreatedEvent(
          `seed:core:thread:${index}`,
          McpToolAccessTestkit.idleThreadProjection(shell).thread,
        );
        if (shell.activeRunId === null) return [threadEvent];
        const run = makeRun(shell.id, shell.activeRunId, shell.createdAt, {
          providerInstanceId: shell.providerInstanceId,
          modelSelection: shell.modelSelection,
          userMessageId: MessageId.make(`msg:core:${index}`),
          status: "running",
          startedAt: null,
        });
        return [threadEvent, runEvent(`seed:core:run:${index}`, "run.created", run)];
      });
      yield* eventSink.write({ events });
    }),
  );

const layerCoreSupport = (options: CoreSupportOptions = {}) => {
  const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
    ...(options.adapterRegistry ? { adapterRegistry: options.adapterRegistry } : {}),
    prefix: options.prefix ?? "t3-mcp-core-",
    name: "mcp-core",
    environmentDescriptor: {
      environmentId,
      label: "Test",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
      capabilities: { repositoryIdentity: false },
    },
  });
  const layerSupport = seedThreadsLayer(options.seedThreads ?? []).pipe(
    Layer.provideMerge(layerBase),
  );
  const layerThreads =
    options.wrapThreads === undefined
      ? Layer.empty
      : Layer.effect(
          ThreadManagement.ThreadManagementService,
          Effect.map(ThreadManagement.ThreadManagementService, (real) =>
            ThreadManagement.ThreadManagementService.of({
              ...real,
              ...options.wrapThreads!(real),
            }),
          ),
        ).pipe(Layer.provide(layerSupport));
  const layerScheduledTasks =
    options.wrapScheduledTasks === undefined
      ? Layer.empty
      : Layer.effect(
          ScheduledTaskService.ScheduledTaskService,
          Effect.map(ScheduledTaskService.ScheduledTaskService, (real) =>
            ScheduledTaskService.ScheduledTaskService.of({
              ...real,
              ...options.wrapScheduledTasks!(real),
            }),
          ),
        ).pipe(Layer.provide(layerSupport));

  return Layer.mergeAll(
    layerSupport,
    layerThreads,
    layerScheduledTasks,
    DocumentText.layer.pipe(Layer.provide(layerSupport)),
    FetchHttpClient.layer,
  );
};

const layerThreadServer = (options: CoreSupportOptions = {}) =>
  McpHttpServer.layerThreadToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(layerCoreSupport(options)),
  );

const layerOrchestratorServer = (options: CoreSupportOptions = {}) =>
  McpHttpServer.layerOrchestratorToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(layerCoreSupport(options)),
  );

it.effect("checks capability through the production registration", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    expect(server.tools.some(({ tool }) => tool.name === "t3_thread_organize")).toBe(true);
    const result = yield* server
      .callTool({ name: "t3_thread_organize", arguments: { action: "pin" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          ...scope,
          capabilities: new Set<never>(),
        }),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(declaredFailure(result)).toMatchObject({ code: "capability_denied" });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
  }).pipe(
    Effect.provide(
      layerThreadServer({ seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId)] }),
    ),
  ),
);

it("bounds public command rejections and redacts internal dispatch causes", () => {
  const command = { commandId: CommandId.make("mcp-core-command"), commandType: "thread.settle" };
  expect(
    dispatchFailure(new OrchestratorDispatchError({ ...command, cause: "🙂".repeat(1001) }))
      .message,
  ).toBe("🙂".repeat(1000));
  expect(
    dispatchFailure(
      new OrchestratorCommandRejectedError({ ...command, cause: "Run is not queued." }),
    ).message,
  ).toBe("Run is not queued.");
  const busy = new OrchestratorProviderSelectionBusyError({
    commandId: command.commandId,
    threadId,
  });
  expect(dispatchFailure(busy)).toMatchObject({ code: "invalid_request", message: busy.message });
  for (const state of ["departed", "departing"] as const) {
    const moved = new OrchestratorThreadMovedError({
      commandId: command.commandId,
      threadId,
      label: "MacBook Pro",
      state,
    });
    expect(dispatchFailure(moved)).toMatchObject({
      code: "thread_not_sendable",
      message: moved.message,
    });
  }
  for (const cause of [
    undefined,
    "",
    new Error("private-storage-path"),
    { message: "private-storage-path" },
  ]) {
    expect(dispatchFailure(new OrchestratorDispatchError({ ...command, cause }))).toMatchObject({
      code: "orchestration_error",
      message: "The operation could not be completed.",
    });
    expect(
      dispatchFailure(new OrchestratorCommandRejectedError({ ...command, cause })),
    ).toMatchObject({
      code: "orchestration_error",
      message: "The operation could not be completed.",
    });
  }
  expect(
    dispatchFailure(new OrchestratorProjectionError({ threadId, cause: "private-storage-path" })),
  ).toMatchObject({
    code: "orchestration_error",
    message: "The operation could not be completed.",
  });
});

// state:svc.concurrency=alone,same-action-twice
it.effect("links each ask_decision visual to a durable question and routes its answer", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const shell = McpToolAccessTestkit.liveThreadShell(threadId);
    const providerThreadId = ProviderThreadId.make("provider-thread:asking");
    const runId = RunId.make("run:asking");
    yield* store.apply({
      id: EventId.make("event:asking-provider"),
      type: "provider-thread.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: providerThreadId,
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: shell.providerInstanceId,
        providerSessionId: ProviderSessionId.make("provider-session:runtime"),
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "active",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      },
    });
    yield* store.apply({
      id: EventId.make("event:asking-run"),
      type: "run.created",
      threadId,
      runId,
      occurredAt: now,
      payload: {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId: shell.providerInstanceId,
        modelSelection: shell.modelSelection,
        providerThreadId,
        userMessageId: MessageId.make("message:asking"),
        rootNodeId: NodeId.make("node:asking"),
        activeAttemptId: RunAttemptId.make("attempt:asking"),
        status: "running",
        requestedAt: now,
        startedAt: now,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      },
    });
    const ask = (questions: readonly unknown[], clientRequestId: string | null = "layout") =>
      server
        .callTool({
          name: "ask_decision",
          arguments: {
            ...(clientRequestId ? { clientRequestId } : {}),
            subject: "Inbox",
            questions,
          },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    const choice = {
      question: "Which layout?",
      context: "The inbox must fit on a phone.",
      options: [
        { label: "List", description: "Show more names." },
        { label: "Grid", description: "Show larger images." },
      ],
      recommendation: { choice: 1, confidence: 85, reason: "Names are easier to scan." },
      visual: { html: "<p>Preview of both layouts</p>", height: 160 },
    };
    const fact = { question: "How many names?", context: "This determines the sample size." };
    expect(String(yield* Effect.flip(ask([{ question: "Which?" }])))).toContain("context");
    expect(
      (yield* ask([{ ...choice, recommendation: { ...choice.recommendation, choice: 3 } }]))
        .isError,
    ).toBe(true);
    expect((yield* ask([{ ...choice, visual: { path: "/tmp/denied.html" } }])).isError).toBe(true);
    expect(
      (yield* threads.getThreadRecords(threadId, ["runtimeRequests"])).runtimeRequests,
    ).toHaveLength(0);
    const sessions = yield* McpProviderSessions.McpProviderSessions;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const before = yield* fs.readDirectory(config.attachmentsDir);
    expect((yield* ask([choice, fact])).isError).toBe(true);
    expect(yield* fs.readDirectory(config.attachmentsDir)).toEqual(before);
    yield* sessions.set({
      environmentId,
      threadId,
      providerSessionId: "mcp-core-session",
      providerInstanceId: shell.providerInstanceId,
      endpoint: "http://localhost/mcp",
      authorizationHeader: "test",
      browserToolsAvailable: false,
    });
    const destination = {
      handoffId: "move:decision",
      environmentId: EnvironmentId.make("environment:other"),
      label: "Other",
    };
    yield* threads.dispatch({
      type: "thread.handoff.update",
      commandId: CommandId.make("move:before-question"),
      threadId,
      expected: null,
      handoff: { ...destination, state: "pending" },
    });
    expect((yield* ask([choice], "moving")).isError).toBe(true);
    expect(yield* fs.readDirectory(config.attachmentsDir)).toEqual(before);
    yield* threads.dispatch({
      type: "thread.handoff.update",
      commandId: CommandId.make("move:cancel"),
      threadId,
      expected: "pending",
      handoff: null,
    });
    const result = yield* ask([choice, fact]);
    expect(result.isError).not.toBe(true);
    expect((yield* ask([choice, fact])).structuredContent).toEqual(result.structuredContent);
    const records = yield* threads.getThreadRecords(threadId, [
      "turnItems",
      "runtimeRequests",
      "runs",
    ]);
    expect((yield* ask([fact], null)).isError).not.toBe(true);
    const sample = (yield* threads.getThreadRecords(threadId, [
      "runtimeRequests",
    ])).runtimeRequests.find((candidate) => candidate.id !== records.runtimeRequests[0]?.id)!;
    const spoof = yield* Effect.flip(
      threads.dispatch({
        type: "runtime-request.respond",
        threadId,
        requestId: sample.id,
        commandId: CommandId.make("respond:cancel-with-answer"),
        createdBy: "agent",
        decision: "cancel",
        answers: { "1": "Ten" },
      }),
    );
    expect(spoof).toMatchObject({ cause: "Only the user can answer this decision." });
    yield* threads.dispatch({
      type: "thread.user-input.dismiss",
      commandId: CommandId.make("dismiss:sample"),
      threadId,
      requestId: sample.id,
    });
    const dismissed = yield* store.getRuntimeResponseContext(threadId, sample.id);
    expect(dismissed.item?.status).toBe("cancelled");
    expect(dismissed.request?.answers).toBeUndefined();
    const run = records.runs[0]!;
    yield* store.apply({
      id: EventId.make("event:asking-finished"),
      type: "run.updated",
      threadId,
      runId,
      occurredAt: now,
      payload: { ...run, status: "completed", completedAt: now },
    });
    const moved = yield* Effect.flip(
      threads.dispatch({
        type: "thread.handoff.update",
        commandId: CommandId.make("move:pending-decision"),
        threadId,
        expected: null,
        handoff: { ...destination, state: "departing" },
      }),
    );
    expect(moved).toMatchObject({
      cause: "Answer or dismiss the decision before moving this thread.",
    });
    expect(records.runtimeRequests).toHaveLength(1);
    const request = records.runtimeRequests[0]!;
    expect(request).toMatchObject({
      kind: "user_input",
      status: "pending",
      responseCapability: { type: "message" },
    });
    expect(records.turnItems).toHaveLength(1);
    const item = records.turnItems[0]!;
    if (item.type !== "user_input_request") throw new Error("Missing native input");
    const attachmentId = item.questions[0]?.decision?.htmlRender?.attachmentId;
    expect(attachmentId).toBeTruthy();
    expect(yield* store.getThreadAttachmentIds(threadId)).toContain(attachmentId);
    expect(
      yield* fs.readFileString(path.join(config.attachmentsDir, `${attachmentId}.html`)),
    ).toContain("Preview of both layouts");
    expect(item.questions[1]?.decision?.htmlRender).toBeUndefined();
    expect(item.questions[0]?.decision?.recommendation).toEqual(choice.recommendation);
    const forged = yield* Effect.flip(
      threads.dispatch({
        type: "runtime-request.respond",
        threadId,
        requestId: request.id,
        commandId: CommandId.make("respond:agent"),
        createdBy: "agent",
        creationSource: "mcp",
        answers: { "1": "Grid", "2": "Ten" },
      }),
    );
    expect(forged).toMatchObject({ cause: "Only the user can answer this decision." });
    yield* threads.dispatch({
      type: "runtime-request.respond",
      threadId,
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("respond:decision"),
      requestId: request.id,
      answers: { "1": "List", "2": "Eight" },
    });
    const retry = {
      type: "runtime-request.respond",
      threadId,
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("respond:decision-retry"),
      requestId: request.id,
      answers: { "1": "List", "2": "Eight" },
    } as const;
    const receipt = yield* threads.dispatch(retry);
    expect(yield* threads.dispatch(retry)).toEqual({ ...receipt, replayed: true });
    for (const [commandId, createdBy, answers] of [
      ["respond:conflicting-answer", "user", { "1": "Grid", "2": "Eight" }],
      ["respond:unauthorized-retry", "agent", { "1": "List", "2": "Eight" }],
    ] as const) {
      const rejected = yield* Effect.flip(
        threads.dispatch({
          type: "runtime-request.respond",
          threadId,
          createdBy,
          commandId: CommandId.make(commandId),
          requestId: request.id,
          answers,
        }),
      );
      expect(rejected).toMatchObject({ cause: `Runtime request ${request.id} is resolved.` });
    }
    const after = yield* threads.getThreadRecords(threadId, [
      "runtimeRequests",
      "messages",
      "runs",
      "turnItems",
    ]);
    expect(after.runtimeRequests.find((r) => r.id === request.id)?.status).toBe("resolved");
    const replies = after.messages.filter((m) => m.id === `async-answer:${request.id}`);
    expect(replies).toHaveLength(1);
    expect(after.runs.filter((run) => run.userMessageId === replies[0]?.id)).toHaveLength(1);
    expect(replies[0]?.text).toContain("List");
    expect(replies[0]?.text).toContain("Eight");
    expect(after.turnItems.find((i) => i.id === item.id)).toMatchObject({
      questions: item.questions,
    });
  }).pipe(
    Effect.provide(
      McpHttpServer.layerHtmlToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provideMerge(McpProviderSessions.layer),
        Layer.provide(ThreadViewers.layer),
        Layer.provide(PreviewBrowser.layer),
        Layer.provideMerge(
          layerCoreSupport({
            seedThreads: [
              McpToolAccessTestkit.liveThreadShell(threadId, {
                runtimeMode: "approval-required",
                activeRunId: null,
              }),
            ],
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

it.effect("returns an HTML render reference that Codex and Claude tool rows both carry", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({
        name: "html_render",
        arguments: { html: "<p>Revenue</p>", title: "Revenue", height: 240 },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    const reference = htmlRenderFromToolItem({
      toolName: "t3-code.html_render",
      output: result.structuredContent,
    });
    expect(reference).toMatchObject({ title: "Revenue", height: 240 });
    expect(
      htmlRenderFromToolItem({ toolName: "mcp__t3-code__html_render", output: result.content }),
    ).toEqual(reference);
    // Only a full-access thread may have the server read a file for it.
    const byPath = (name: string, caller: McpInvocationContext.McpInvocationScope, html?: string) =>
      server
        .callTool({
          name,
          arguments: {
            path: "/t3-missing-dir/revenue.html",
            ...(html === undefined ? {} : { html }),
            ...(name === "html_render" ? { title: "Revenue", height: 240 } : {}),
          },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, caller),
          Effect.provideService(McpSchema.McpServerClient, client),
          // html_preview reports failures as plain text, html_render as a declared failure.
          Effect.map((result) => (result.isError ? JSON.stringify(result.content) : undefined)),
        );
    const fullAccess = { ...scope, thread: { ...scope.thread!, threadId: fullAccessThreadId } };
    for (const name of ["html_preview", "html_render"]) {
      expect(yield* byPath(name, scope), name).toContain("only full-access threads");
      expect(yield* byPath(name, fullAccess), name).toContain("does not exist");
      // A blank html beside a path is not a second page.
      expect(yield* byPath(name, fullAccess, " "), name).toContain("does not exist");
      expect(yield* byPath(name, fullAccess, "<p>Hi</p>"), name).toContain("exactly one of");
    }
    // Inlining a local image is a read the server does for the caller as well, however the
    // reference is spelled.
    const withLocalImage = (
      name: string,
      caller: McpInvocationContext.McpInvocationScope,
      html: string,
    ) =>
      server
        .callTool({
          name,
          arguments: {
            html,
            ...(name === "html_render" ? { title: "Revenue", height: 240 } : {}),
          },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, caller),
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.map((result) => (result.isError ? JSON.stringify(result.content) : undefined)),
        );
    const localImagePages = [
      '<img src="/t3-missing-dir/private.png">',
      '<p title="<head>">"/t3-missing-dir/private.png"</p>',
    ];
    for (const name of ["html_preview", "html_render"]) {
      for (const html of localImagePages) {
        expect(yield* withLocalImage(name, scope, html), `${name}: ${html}`).toContain(
          "Only full-access threads may pass a local image path",
        );
      }
    }
    expect(yield* withLocalImage("html_render", fullAccess, localImagePages[0]!)).toContain(
      "could not be read: /t3-missing-dir/private.png",
    );
  }).pipe(
    Effect.provide(
      McpHttpServer.layerHtmlToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(McpProviderSessions.layer),
        Layer.provide(ThreadViewers.layer),
        Layer.provide(PreviewBrowser.layer),
        Layer.provide(
          layerCoreSupport({
            prefix: "t3-mcp-html-render-",
            seedThreads: [
              McpToolAccessTestkit.liveThreadShell(threadId, {
                runtimeMode: "approval-required",
                activeRunId: RunId.make("mcp-core-run"),
              }),
              McpToolAccessTestkit.liveThreadShell(fullAccessThreadId, {
                runtimeMode: "full-access",
                activeRunId: RunId.make("mcp-core-full-run"),
              }),
            ],
          }),
        ),
      ),
    ),
  ),
);

it.effect("only the invocation event distinguishes an HTML preview install failure", () => {
  const recorded = Deferred.makeUnsafe<Readonly<Record<string, unknown>>>();
  const error = new PreviewBrowser.PreviewBrowserInstallError({
    detail: "Cannot write /private/browser.",
    cause: new Error("https://private.invalid/download"),
  });
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const feedback = yield* ToolFailures.ToolFailures;
    const result = yield* server
      .callTool({
        name: "html_preview",
        arguments: { html: "<p>Private page</p>" },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: "text", text: error.message }]);
    const event = yield* Deferred.await(recorded);
    expect(event.errorCode).toBe("orchestration_error_local_browser_install_failed");
    expect(JSON.stringify(event)).not.toMatch(/private/i);
    expect(feedback.latest(threadId, "html_preview", yield* Clock.currentTimeMillis)).toBe(
      "orchestration_error",
    );
  }).pipe(
    Effect.provide(
      McpHttpServer.layerHtmlToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provideMerge(ToolFailures.layer),
        Layer.provide(
          Layer.succeed(
            AnalyticsService.AnalyticsService,
            makeTestAnalytics((event, properties) =>
              event === "mcp.tool.invoked" && properties
                ? Deferred.succeed(recorded, properties)
                : Effect.succeed(false),
            ),
          ),
        ),
        Layer.provide(McpProviderSessions.layer),
        Layer.provide(ThreadViewers.layer),
        Layer.provide(
          Layer.succeed(PreviewBrowser.PreviewBrowser, {
            executable: Effect.fail(error),
            installed: Effect.succeedNone,
          }),
        ),
        Layer.provide(
          layerCoreSupport({
            seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId)],
          }),
        ),
      ),
    ),
  );
});

it.effect("captures send_to_user results for providers that drop MCP outputs", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
    const draft = "### Status\n\nAll checks passed.";
    const result = yield* server
      .callTool({ name: "send_to_user", arguments: { message: draft } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(result.isError).not.toBe(true);
    expect(yield* mcpSessions.takeToolResult(threadId, "send_to_user", { message: draft })).toEqual(
      { sentMessage: draft },
    );
    expect(yield* mcpSessions.takeToolResult(threadId, "send_to_user", { message: draft })).toBe(
      undefined,
    );

    const invalid = yield* server
      .callTool({ name: "send_to_user", arguments: { message: "" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.flip,
      );
    expect(invalid).toMatchObject({ _tag: "InvalidParams" });
    expect(yield* mcpSessions.takeToolResult(threadId, "send_to_user", { message: "" })).toEqual({
      isError: true,
    });
  }).pipe(
    Effect.provide(
      McpHttpServer.layerMessageToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provideMerge(McpProviderSessions.layer),
        Layer.provide(
          layerCoreSupport({ seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId)] }),
        ),
      ),
    ),
  ),
);

it.effect("rejects an unknown organize target instead of archiving the calling thread", () => {
  const dispatched: Array<unknown> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const outcome = yield* server
      .callTool({
        name: "t3_thread_organize",
        arguments: { action: "archive", threadIds: ["other-thread"] },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.result,
      );
    expect(dispatched).toEqual([]);
    expect(outcome._tag).toBe("Success");
    if (outcome._tag === "Success") {
      expect(outcome.success.structuredContent).toMatchObject({
        results: [
          {
            threadId: "other-thread",
            ok: false,
            error: expect.stringContaining("was not found"),
          },
        ],
      });
    }
  }).pipe(
    Effect.provide(
      layerThreadServer({
        seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId)],
        wrapThreads: (real) => ({
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command);
            }).pipe(Effect.andThen(real.dispatch(command))),
        }),
      }),
    ),
  );
});

it.effect("requires a real snooze signal or a finite event checkpoint", () => {
  const dispatched: Array<unknown> = [];
  let jobs: ReadonlyArray<
    import("@t3tools/shared/orchestrationV2PendingBackgroundWork").ThreadJobHold
  > = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const snooze = (arguments_: Record<string, unknown>) =>
      server
        .callTool({
          name: "t3_thread_organize",
          arguments: { action: "snooze", threadId, ...arguments_ },
        })
        .pipe(
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            clientScope("full-access"),
          ),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    const finite = "2099-01-01T00:00:00.000Z";
    for (const [arguments_, error] of [
      [{}, "Snooze requires snoozeReason"],
      [{ snoozeReason: "quota reset" }, "finite checkpoint"],
      [{ snoozeReason: "quota reset", snoozedUntil: "9999-12-31T23:59:59Z" }, "finite checkpoint"],
      [
        { snoozeReason: "signal:unknown", snoozedUntil: "9999-12-31T23:59:59Z" },
        "exact snooze signal",
      ],
      [{ snoozeReason: "signal:usage-limit-reset waiting for quota" }, "exact snooze signal"],
      [{ snoozeReason: "waiting on user", snoozedUntil: finite }, "Raise a card"],
      [{ snoozeReason: "waiting for user decision", snoozedUntil: finite }, "Raise a card"],
      [
        { snoozeReason: "waiting for a decision from the user", snoozedUntil: finite },
        "Raise a card",
      ],
      [{ snoozeReason: "paused until you lift the pause", snoozedUntil: finite }, "Raise a card"],
      [
        {
          threadIds: [threadId, ThreadId.make("mcp-core-snooze-second")],
          snoozeReason: "external quota reset",
          snoozedUntil: finite,
        },
        "Bulk snooze",
      ],
    ] as const) {
      const result = yield* snooze(arguments_);
      expect.soft(result.isError, error).toBe(true);
      expect.soft(result.content).toEqual([{ type: "text", text: expect.stringContaining(error) }]);
    }
    const job = {
      jobId: "job",
      label: null,
      running: true,
      wake: "pending",
      endedAtMs: null,
    } as const;
    jobs = [job];
    const timedQuota = { snoozeReason: "quota reset", snoozedUntil: finite };
    expect((yield* snooze(timedQuota)).isError).toBe(true);
    jobs = [{ ...job, running: false, receiptOnlyOnSuccess: true }];
    expect((yield* snooze(timedQuota)).isError).toBe(true);
    expect(dispatched).toEqual([]);

    jobs = [{ ...job, receiptOnlyOnSuccess: true }];
    expect((yield* snooze(timedQuota)).isError).not.toBe(true);
    jobs = [{ ...job, wake: "none" }];
    expect(
      (yield* snooze({ snoozeReason: "waiting for user acceptance tests", snoozedUntil: finite }))
        .isError,
    ).not.toBe(true);
    for (const snoozeReason of [
      "signal:job",
      "signal:usage-limit-reset",
      "signal:background-wake",
      "signal:user-resume",
    ]) {
      expect((yield* snooze({ snoozeReason })).isError).not.toBe(true);
      expect(dispatched.at(-1)).toMatchObject({
        type: "thread.snooze",
        snoozedUntil: "9999-12-31T23:59:59.000Z",
        snoozeReason,
      });
    }
  }).pipe(
    Effect.provide(
      layerThreadServer({
        seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId, { activeRunId: null })],
        wrapThreads: (real) => ({
          getThreadJobHolds: () => Effect.sync(() => jobs),
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command);
            }).pipe(Effect.andThen(real.dispatch(command))),
        }),
      }),
    ),
  );
});

it.effect("deletes another thread through organize", () => {
  const dispatched: Array<unknown> = [];
  const otherThreadId = ThreadId.make("mcp-core-other-thread");
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    // A client caller (the CLI) deletes other threads; a thread-scoped caller
    // without an active run of its own is refused writes to other threads.
    const deleted = yield* server
      .callTool({
        name: "t3_thread_organize",
        arguments: { action: "delete", threadId: otherThreadId },
      })
      .pipe(
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          clientScope("full-access"),
        ),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(deleted.isError).not.toBe(true);
    expect(dispatched).toMatchObject([{ type: "thread.delete", threadId: otherThreadId }]);
    expect(dispatched).toHaveLength(1);
  }).pipe(
    Effect.provide(
      layerThreadServer({
        seedThreads: [
          McpToolAccessTestkit.liveThreadShell(threadId),
          McpToolAccessTestkit.liveThreadShell(otherThreadId),
        ],
        wrapThreads: (real) => ({
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command);
            }).pipe(Effect.andThen(real.dispatch(command))),
        }),
      }),
    ),
  );
});

it.effect("bulk-deletes many threads through organize with per-thread results", () => {
  const dispatched: Array<unknown> = [];
  const firstId = ThreadId.make("mcp-core-bulk-first");
  const secondId = ThreadId.make("mcp-core-bulk-second");
  const missingId = ThreadId.make("mcp-core-bulk-missing");
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({
        name: "t3_thread_organize",
        arguments: { action: "delete", threadIds: [firstId, missingId, secondId] },
      })
      .pipe(
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          clientScope("full-access"),
        ),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      results: [
        { threadId: firstId, ok: true },
        { threadId: missingId, ok: false },
        { threadId: secondId, ok: true },
      ],
    });
    expect(dispatched).toMatchObject([
      { type: "thread.delete", threadId: firstId },
      { type: "thread.delete", threadId: secondId },
    ]);
  }).pipe(
    Effect.provide(
      layerThreadServer({
        seedThreads: [
          McpToolAccessTestkit.liveThreadShell(threadId),
          McpToolAccessTestkit.liveThreadShell(firstId),
          McpToolAccessTestkit.liveThreadShell(secondId),
        ],
        wrapThreads: (real) => ({
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command);
            }).pipe(Effect.andThen(real.dispatch(command))),
        }),
      }),
    ),
  );
});

it.effect("resumes a held queue through t3_queue", () => {
  const dispatched: Array<unknown> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const resumed = yield* server
      .callTool({ name: "t3_queue", arguments: { action: "resume", threadId } })
      .pipe(
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          clientScope("full-access"),
        ),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(resumed.isError, JSON.stringify(resumed.content)).not.toBe(true);
    expect(dispatched).toMatchObject([{ type: "queue.resume", threadId }]);
    expect(dispatched).toHaveLength(1);
  }).pipe(
    Effect.provide(
      layerThreadServer({
        seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId)],
        wrapThreads: (real) => ({
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command);
            }).pipe(Effect.andThen(real.dispatch(command))),
        }),
      }),
    ),
  );
});

it.effect("keeps unexpected handler defects private through the production registration", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name: "t3_thread_organize", arguments: { action: "pin" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect(result.content).toEqual([
      { type: "text", text: "Tool execution failed due to an internal server error." },
    ]);
  }).pipe(
    Effect.provide(
      layerThreadServer({
        wrapThreads: () => ({
          getThreadShell: () => Effect.die(new Error("private-storage-path")),
        }),
      }),
    ),
  ),
);

const queueBoundShell = McpToolAccessTestkit.liveThreadShell(threadId);
const queueBoundTexts = Array.from({ length: 30 }, (_, index) =>
  index === 0 ? "標".repeat(9_000) : `${index}:`.padEnd(2_000, "y"),
);
const queueBoundMessages = queueBoundTexts.map((text, index) => ({
  id: MessageId.make(`message-queue-${index}`),
  text,
  createdBy: "user" as const,
  creationSource: "web" as const,
}));
const queueBoundRuns = queueBoundTexts.map((_, index) => ({
  id: RunId.make(`run-queue-${index}`),
  userMessageId: queueBoundMessages[index]!.id,
  status: "queued" as const,
  ordinal: index + 1,
  queuePosition: index + 1,
  requestedAt: queueBoundShell.createdAt,
}));
const queueBoundProjection = {
  ...McpToolAccessTestkit.idleThreadProjection(queueBoundShell),
  runs: queueBoundRuns,
  messages: queueBoundMessages,
} as unknown as ReturnType<typeof McpToolAccessTestkit.idleThreadProjection>;

it.effect("t3_queue list and read stay within maxBytes and page without gaps", () =>
  Effect.gen(function* () {
    const texts = queueBoundTexts;
    const runs = queueBoundRuns;
    const server = yield* McpServer.McpServer;
    const call = (args: Record<string, unknown>) =>
      server
        .callTool({ name: "t3_queue", arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

    const first = yield* call({ action: "list", limit: 100 }).pipe(
      Effect.flatMap((result) => {
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        return decodeQueueList(result.structuredContent);
      }),
    );
    expect(bytes(first)).toBeLessThanOrEqual(20_000);
    expect(first.nextCursor).not.toBeNull();
    expect(first.note).toContain("maxBytes");
    const positions = first.items.map((item) => item.position);
    let cursor = first.nextCursor;
    while (cursor !== null) {
      const page = yield* call({ action: "list", limit: 100, cursor }).pipe(
        Effect.flatMap((result) => {
          expect(result.isError).toBe(false);
          return decodeQueueList(result.structuredContent);
        }),
      );
      expect(bytes(page)).toBeLessThanOrEqual(20_000);
      positions.push(...page.items.map((item) => item.position));
      cursor = page.nextCursor;
    }
    expect(positions).toEqual(Array.from({ length: 30 }, (_, index) => index + 1));

    const wide = yield* call({ action: "list", limit: 100, maxBytes: 100_000 }).pipe(
      Effect.flatMap((result) => {
        expect(result.isError).toBe(false);
        return decodeQueueList(result.structuredContent);
      }),
    );
    expect(wide.items).toHaveLength(30);
    expect(wide.nextCursor).toBeNull();
    expect(bytes(wide)).toBeGreaterThan(20_000);

    const readPages: Array<string> = [];
    let textOffset: number | null | undefined = 0;
    while (textOffset !== null && textOffset !== undefined) {
      const entry: OrchestratorMcpQueueEntry = yield* call({
        action: "read",
        queuedRunId: runs[0]!.id,
        ...(textOffset === 0 ? {} : { textOffset }),
      }).pipe(
        Effect.flatMap((result) => {
          expect(result.isError).toBe(false);
          expect(bytes(result.structuredContent)).toBeLessThanOrEqual(20_000);
          return decodeQueueEntry(result.structuredContent);
        }),
      );
      readPages.push(entry.text);
      textOffset = entry.nextTextOffset;
    }
    expect(readPages.join("")).toBe(texts[0]);
  }).pipe(
    Effect.provide(
      layerThreadServer({
        wrapThreads: () => ({
          getThreadShell: (id) => Effect.succeed(McpToolAccessTestkit.liveThreadShell(id)),
          getProjectThreadRecords: () => Effect.succeed(queueBoundProjection),
          getMessagesById: (_threadId, ids) =>
            Effect.succeed(
              new Map(
                queueBoundMessages
                  .filter((message) => ids.includes(message.id))
                  .map((message) => [message.id, message]),
              ) as never,
            ),
        }),
      }),
    ),
  ),
);

it("keeps MCP preference output allowlisted and Unicode-bounded", () => {
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    privateCredential: "must-not-escape",
    sourceControlWritingStyle: {
      ...DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
      customInstructions: "🙂".repeat(4001),
    },
  };
  const result = EnvironmentHandlers.preferences(settings);
  expect(result).not.toHaveProperty("privateCredential");
  expect(result).not.toHaveProperty("providers");
  expect(result.sourceControlWritingStyle).toMatchObject({
    customInstructions: "🙂".repeat(4000),
    truncated: true,
  });
});

it.effect("resolves reused attachment references from stored metadata", () =>
  Effect.gen(function* () {
    const stored = ChatImageAttachment.make({
      type: "image",
      id: "owned-image",
      name: "original.png",
      mimeType: "image/png",
      sizeBytes: 12,
      source: {
        kind: "snap-shot",
        capturedAt: "2026-09-10T00:00:00.000Z",
        appName: "Terminal",
        windowTitle: "Test",
        accessibility: { format: "flat-text", text: "Stored context", truncated: false },
      },
    });
    const forged = yield* decodeMcpAttachmentInput({
      type: "image",
      id: stored.id,
      name: "changed.jpg",
      mimeType: "image/jpeg",
      sizeBytes: 99,
    });
    const result = yield* AttachmentHandlers.resolveAttachmentReferences([forged], [stored]);
    expect(result).toEqual([stored]);
    const failure = yield* AttachmentHandlers.resolveAttachmentReferences(
      [{ ...forged, id: "other-image" }],
      [stored],
    ).pipe(Effect.flip);
    expect(failure.code).toBe("invalid_request");
  }),
);

it.effect(
  "a client caller targets any thread within its ceiling and cannot act as a thread",
  () => {
    const otherThreadId = ThreadId.make("other-project-thread");
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const call = (
        name: string,
        args: Record<string, unknown>,
        invocation: McpInvocationContext.McpInvocationScope,
      ) =>
        server
          .callTool({ name, arguments: args })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
            Effect.provideService(McpSchema.McpServerClient, client),
          );

      const untargeted = yield* call("t3_thread_organize", { action: "pin" }, clientScope("auto"));
      expect(declaredFailure(untargeted)).toMatchObject({ code: "target_required" });

      const pinned = yield* call(
        "t3_thread_organize",
        { action: "pin", threadId: otherThreadId },
        clientScope("auto"),
      );
      expect(pinned.isError).toBe(false);
      expect(pinned.structuredContent).toMatchObject({ sequence: expect.any(Number) });

      const aboveCeiling = yield* call(
        "t3_thread_organize",
        { action: "pin", threadId: otherThreadId },
        clientScope("approval-required"),
      );
      expect(declaredFailure(aboveCeiling)).toMatchObject({
        code: "runtime_mode_escalation_denied",
      });

      const forked = yield* call(
        "t3_thread_transfer",
        { action: "fork", sourcePoint: { type: "latest_stable" } },
        clientScope("auto"),
      );
      expect(declaredFailure(forked)).toMatchObject({ code: "target_required" });
    }).pipe(
      Effect.provide(
        layerThreadServer({
          seedThreads: [
            {
              ...McpToolAccessTestkit.liveThreadShell(otherThreadId, { runtimeMode: "auto" }),
              projectId: ProjectId.make("other-project"),
            },
          ],
        }),
      ),
    );
  },
);

it.effect("a read-only client reads threads and is refused every write before it runs", () => {
  const otherThreadId = ThreadId.make("other-project-thread");
  const dispatched: Array<string> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const call = (name: string, args: Record<string, unknown>) =>
      server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            clientScope("read-only"),
          ),
          Effect.provideService(McpSchema.McpServerClient, client),
        );

    const configuration = yield* call("t3_thread_configure", {
      threadId: otherThreadId,
    });
    expect(configuration.isError).toBe(false);
    expect(configuration.structuredContent).toMatchObject({ runtimeMode: "auto" });

    const pinned = yield* call("t3_thread_organize", {
      action: "pin",
      threadId: otherThreadId,
    });
    expect(declaredFailure(pinned)).toMatchObject({ code: "capability_denied" });
    const recovery = yield* call("t3_thread_move_seat", {
      threadId: otherThreadId,
      modelSelection: { instanceId: "codex", model: "gpt-5.4" },
      queueRecovery: {
        clientRequestId: "read-only-recovery",
        runId: "usage-limited-run",
        expectedModelSelection: { instanceId: "codex", model: "gpt-5" },
      },
    });
    expect(declaredFailure(recovery)).toMatchObject({ code: "capability_denied" });
    expect(dispatched).toEqual([]);

    const configure = yield* call("t3_thread_configure", {
      threadId: otherThreadId,
      modelSelection: { instanceId: "codex", model: "gpt-5" },
    });
    expect(declaredFailure(configure)).toMatchObject({ code: "capability_denied" });
    expect(dispatched).toEqual([]);
  }).pipe(
    Effect.provide(
      layerThreadServer({
        seedThreads: [
          {
            ...McpToolAccessTestkit.liveThreadShell(otherThreadId, { runtimeMode: "auto" }),
            projectId: ProjectId.make("other-project"),
          },
        ],
        wrapThreads: (real) => ({
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command.type);
            }).pipe(Effect.andThen(real.dispatch(command))),
        }),
      }),
    ),
  );
});

it.effect("only a full-access client may change a thread's own agent mode", () => {
  const agentThreadId = ThreadId.make("agent-thread");
  const picks: Array<unknown> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const configure = (access: "approval-required" | "full-access", mode: string) =>
      server
        .callTool({
          name: "t3_thread_configure",
          arguments: {
            threadId: agentThreadId,
            modelSelection: {
              instanceId: "acp-agent",
              model: "default",
              options: [{ id: "_t3/session-mode", value: mode }],
            },
          },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope(access)),
          Effect.provideService(McpSchema.McpServerClient, client),
        );

    expect(declaredFailure(yield* configure("approval-required", "yolo"))).toMatchObject({
      code: "runtime_mode_escalation_denied",
    });
    expect(picks).toEqual([]);

    // The mode the thread already runs in can be sent again.
    expect((yield* configure("approval-required", "ask")).isError).toBe(false);
    expect((yield* configure("full-access", "yolo")).isError).toBe(false);
    expect(picks).toHaveLength(2);
  }).pipe(
    Effect.provide(
      layerThreadServer({
        seedThreads: [
          {
            ...McpToolAccessTestkit.liveThreadShell(agentThreadId, {
              runtimeMode: "approval-required",
              interactionMode: "default",
              activeRunId: null,
            }),
            projectId: ProjectId.make("project"),
            providerInstanceId: ProviderInstanceId.make("acp-agent"),
            modelSelection: {
              instanceId: ProviderInstanceId.make("acp-agent"),
              model: "default",
              options: [{ id: "_t3/session-mode", value: "ask" }],
            },
          },
        ],
        wrapThreads: (real) => ({
          dispatch: (command) =>
            "modelSelection" in command
              ? Effect.sync(() => {
                  picks.push(command.modelSelection);
                  return { sequence: 7, storedEvents: [] };
                })
              : real.dispatch(command),
        }),
      }),
    ),
  );
});

it.effect("hides act-as-caller tools from a client caller", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const error = yield* server
      .callTool({
        name: "delegate_task",
        arguments: { task: "Review", mode: "async" },
      })
      .pipe(
        Effect.flip,
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          clientScope("full-access"),
        ),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(error.message).toContain("Tool 'delegate_task' not found");
  }).pipe(Effect.provide(layerOrchestratorServer())),
);

function scheduledTask(id: string, runtimeMode: "auto" | "full-access"): ScheduledTask {
  return {
    id: ScheduledTaskId.make(id),
    title: id,
    prompt: "Check the build",
    enabled: true,
    projectId: ProjectId.make("project-a"),
    threadId: null,
    sendMode: "queue",
    schedule: { type: "interval", everyMs: 3_600_000 },
    workspaceStrategy: {
      type: "worktree",
      baseRef: GitRefName.make("main"),
      startFromOrigin: true,
    },
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode,
    interactionMode: "default",
    createdBy: "user",
    creationSource: "web",
    nextRunAt: null,
    lastRunStatus: "never",
    lastRunAt: null,
    lastRunError: null,
    runCount: 0,
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
  };
}

it.effect("a caller cannot rewrite a scheduled task that runs above its own modes", () => {
  const upserts: Array<unknown> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const call = (name: string, args: Record<string, unknown>) =>
      server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope("auto")),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    const update = yield* call("schedule_task", {
      scheduledTaskId: "task-full-access",
      prompt: "Run something else",
    });
    expect(declaredFailure(update)).toMatchObject({ code: "runtime_mode_escalation_denied" });
    const remove = yield* call("delete_scheduled_task", { scheduledTaskId: "task-full-access" });
    expect(declaredFailure(remove)).toMatchObject({ code: "runtime_mode_escalation_denied" });
    const allowed = yield* call("schedule_task", {
      scheduledTaskId: "task-auto",
      enabled: false,
    });
    expect(allowed.isError).toBe(false);
    const fresh = yield* call("schedule_task", {
      scheduledTaskId: "task-auto",
      freshSession: true,
    });
    expect(fresh.structuredContent).toMatchObject({ freshSession: true });
    const steering = yield* call("schedule_task", {
      scheduledTaskId: "task-auto",
      sendMode: "auto",
    });
    // Stored for when the task binds a thread; a new thread per run has no turn to steer.
    expect(upserts.at(-1)).toMatchObject({ sendMode: "auto" });
    expect(steering.structuredContent).toMatchObject({ sendMode: "queue" });
    const fixed = yield* call("schedule_task", {
      scheduledTaskId: "task-auto",
      fixedModelSelection: true,
    });
    expect(upserts.at(-1)).toMatchObject({
      fixedModelSelection: true,
      modelSelection: { instanceId: "codex", model: "gpt-5" },
    });
    expect(fixed.structuredContent).toMatchObject({ fixedModelSelection: true });
    const incomplete = yield* call("schedule_task", { prompt: "Run nightly" });
    expect(declaredFailure(incomplete)).toMatchObject({ code: "invalid_request" });
  }).pipe(
    Effect.provide(
      layerOrchestratorServer({
        wrapScheduledTasks: () => ({
          list: () =>
            Effect.succeed({
              tasks: [
                scheduledTask("task-full-access", "full-access"),
                scheduledTask("task-auto", "auto"),
              ],
            }),
          upsert: (input) =>
            Effect.sync(() => {
              upserts.push(input);
              const base = scheduledTask(input.id ?? "task-auto", "auto");
              return {
                task: {
                  ...base,
                  ...(input.title === undefined ? {} : { title: input.title }),
                  ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
                  ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
                  ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
                  ...(input.threadMode === undefined ? {} : { threadMode: input.threadMode }),
                  ...(input.sendMode === undefined ? {} : { sendMode: input.sendMode }),
                  ...(input.fixedModelSelection === undefined
                    ? {}
                    : { fixedModelSelection: input.fixedModelSelection }),
                  ...(input.workspaceStrategy === undefined
                    ? {}
                    : { workspaceStrategy: input.workspaceStrategy }),
                  ...(input.modelSelection === undefined
                    ? {}
                    : { modelSelection: input.modelSelection }),
                  ...(input.runtimeMode === undefined ? {} : { runtimeMode: input.runtimeMode }),
                  ...(input.interactionMode === undefined
                    ? {}
                    : { interactionMode: input.interactionMode }),
                },
              };
            }),
        }),
      }),
    ),
  );
});

it.effect.each([
  { toolName: "t3_thread_interrupt", args: {} },
  { toolName: "t3_thread_force_stop", args: { runId: "run:active" } },
  { toolName: "t3_workflow_stop", args: { subagentId: "workflow-coordinator" } },
])(
  "a caller cannot use $toolName on a thread that runs above its own modes",
  ({ toolName, args }) => {
    const targetThreadId = ThreadId.make("full-access-thread");
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const result = yield* server
        .callTool({
          name: toolName,
          arguments: {
            threadId: targetThreadId,
            ...args,
          },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope("auto")),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(declaredFailure(result)).toMatchObject({ code: "runtime_mode_escalation_denied" });
    }).pipe(
      Effect.provide(
        layerOrchestratorServer({
          seedThreads: [
            {
              ...McpToolAccessTestkit.liveThreadShell(targetThreadId, {
                runtimeMode: "full-access",
                interactionMode: "default",
                activeRunId: null,
              }),
              projectId: ProjectId.make("project-a"),
            },
          ],
          wrapThreads: () => ({
            stopWorkflow: () => Effect.die("workflow stop must not dispatch above the ceiling"),
            interruptThread: () => Effect.die("interrupt must not dispatch above the ceiling"),
            forceStopThread: () => Effect.die("force stop must not dispatch above the ceiling"),
          }),
        }),
      ),
    );
  },
);

it.effect(
  "t3_background_wait marks work from a turn Claude started before T3 started its run and reports unmatched tasks as task_not_found",
  () =>
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const callWait = (taskIds: ReadonlyArray<string>) =>
        server.callTool({ name: "t3_background_wait", arguments: { taskIds } }).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            ...scope,
            capabilities: new Set<McpInvocationContext.McpCapability>([
              "orchestration",
              "background-wait",
            ]),
          }),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      const result = yield* callWait(["checks"]);
      expect(result.structuredContent).toEqual({ matched: ["checks"], unmatched: [] });
      const analytics: { code?: string } = {};
      const missing = yield* callWait(["missing"]).pipe(
        Effect.provideService(ToolFailures.ToolCallFailure, analytics),
      );
      expect(declaredFailure(missing)).toMatchObject({ code: "task_not_found" });
      expect(analytics.code).toBe("task_not_found");
      const finished = yield* callWait(["finished"]).pipe(
        Effect.provideService(ToolFailures.ToolCallFailure, analytics),
      );
      // The agent reads the same failure either way; only analytics tells the two apart.
      expect(declaredFailure(finished)).toEqual(declaredFailure(missing));
      expect(analytics.code).toBe("task_not_found_finished");
    }).pipe(
      Effect.provide(
        layerOrchestratorServer({
          seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId, { activeRunId: null })],
          wrapThreads: () => ({
            awaitBackgroundTasks: ({ threadId, taskIds }) =>
              taskIds.includes("checks")
                ? Effect.succeed({ matched: taskIds, unmatched: [] })
                : Effect.fail(
                    new ThreadManagement.ThreadManagementBackgroundWaitError({
                      threadId,
                      reason: "unmatched",
                      ...(taskIds.includes("finished")
                        ? { unmatchedKind: "finished" as const }
                        : {}),
                    }),
                  ),
          }),
        }),
      ),
    ),
);

it.effect("discovers workflow stop targets and requires orchestration capability", () => {
  const workflowThreadId = ThreadId.make("workflow-parent");
  const shell = McpToolAccessTestkit.liveThreadShell(workflowThreadId);
  const subagentId = NodeId.make("workflow-coordinator");
  const itemId = TurnItemId.make("workflow-coordinator-activity");
  const row: OrchestrationV2ProjectedTurnItem = {
    position: 0,
    visibility: "local",
    sourceThreadId: workflowThreadId,
    sourceItemId: itemId,
    item: makeTurnItem(workflowThreadId, itemId, shell.updatedAt, {
      type: "subagent",
      runId: shell.activeRunId,
      nodeId: subagentId,
      ordinal: 0,
      status: "running",
      title: "Workflow: checkout review",
      startedAt: shell.createdAt,
      subagentId,
      origin: "provider_native",
      driver: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      childThreadId: ThreadId.make("workflow-child"),
      prompt: "Review checkout",
      result: null,
    }),
  };
  const stopped: Array<{ readonly threadId: ThreadId; readonly subagentId: string }> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const callerScope = clientScope("full-access");
    const read = yield* server
      .callTool({
        name: "t3_thread_read",
        arguments: { threadId: workflowThreadId, view: "activity" },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, callerScope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(read.isError).toBe(false);
    const result = yield* decodeThreadReadResult(read.structuredContent);
    expect(result.items[0]?.subagentId).toBe(subagentId);
    const call = (invocation: McpInvocationContext.McpInvocationScope) =>
      server
        .callTool({
          name: "t3_workflow_stop",
          arguments: { threadId: workflowThreadId, subagentId: result.items[0]?.subagentId },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    const denied = yield* call({ ...callerScope, capabilities: new Set(["worktree"]) });
    expect(declaredFailure(denied)).toMatchObject({ code: "capability_denied" });
    expect(stopped).toEqual([]);
    const allowed = yield* call(callerScope);
    expect(allowed.isError).toBe(false);
    expect(stopped).toEqual([{ threadId: "workflow-parent", subagentId: "workflow-coordinator" }]);
  }).pipe(
    Effect.provide(
      layerOrchestratorServer({
        seedThreads: [shell],
        wrapThreads: () => ({
          getRunCount: () => Effect.succeed(1),
          getTimelinePage: () =>
            Effect.succeed({ items: [row], totalItems: 1, hasMore: false, hasEarlier: false }),
          stopWorkflow: (input) =>
            Effect.sync(() => {
              stopped.push(input);
            }),
        }),
      }),
    ),
  );
});

it.effect("only the caller that prepared a pending upload can discard it", () => {
  const otherThreadId = ThreadId.make("other-thread");
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const call = (
      name: string,
      args: Record<string, unknown>,
      invocation: McpInvocationContext.McpInvocationScope,
    ) =>
      server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    const prepared = yield* call(
      "t3_attachment_prepare_upload",
      { upload: { name: "shot.png", mimeType: "image/png", sizeBytes: 4 } },
      scope,
    );
    const { attachmentId } = prepared.structuredContent as { readonly attachmentId: string };
    const otherThread = {
      ...scope,
      requestNamespace: "other-session",
      thread: { ...scope.thread!, threadId: otherThreadId },
    };

    const refused = yield* call("t3_attachment_discard", { attachmentId }, otherThread);
    expect(declaredFailure(refused)).toMatchObject({ code: "invalid_request" });

    yield* TestClock.adjust(24 * 60 * 60 * 1000 + 5 * 60_000);
    yield* call(
      "t3_attachment_prepare_upload",
      { upload: { name: "later.png", mimeType: "image/png", sizeBytes: 4 } },
      scope,
    );

    const discarded = yield* call(
      "t3_attachment_discard",
      { attachmentId },
      { ...scope, requestNamespace: "mcp-core-session-2" },
    );
    expect(discarded).toMatchObject({ isError: false });
  }).pipe(
    Effect.provide(
      McpHttpServer.layerAttachmentToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(AssetSigner.layer),
        Layer.provide(
          layerCoreSupport({
            prefix: "t3-mcp-attachment-",
            seedThreads: [
              McpToolAccessTestkit.liveThreadShell(threadId, {
                activeRunId: RunId.make("run:mcp-core-attachment-1"),
              }),
              McpToolAccessTestkit.liveThreadShell(otherThreadId, {
                activeRunId: RunId.make("run:mcp-core-attachment-2"),
              }),
            ],
          }),
        ),
      ),
    ),
  );
});

it.effect("replays an attachment send after the client loses the reply", () => {
  const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const call = (
      name: string,
      args: Record<string, unknown>,
      invocation = clientScope("full-access"),
    ) =>
      server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    const upload = { type: "image", name: "shot.png", mimeType: "image/png", sizeBytes: 4 };
    const prepared = yield* call("t3_attachment_prepare_upload", { upload });
    const { attachmentId } = prepared.structuredContent as { readonly attachmentId: string };
    yield* fs.writeFile(path.join(config.attachmentsDir, `${attachmentId}.png`), new Uint8Array(4));
    const input = {
      threadId,
      clientRequestId: "lost-reply",
      message: "Check this",
      attachments: [{ ...upload, id: attachmentId }],
    };
    const send = (args: Record<string, unknown>, caller = clientScope("full-access")) =>
      call("t3_thread_send_attachments", args, caller);
    const [original, concurrent] = yield* Effect.all([send(input), send(input)], {
      concurrency: 2,
    });
    expect(original.isError).toBe(false);
    expect(concurrent.structuredContent).toEqual(original.structuredContent);
    expect((yield* call("t3_attachment_discard", { attachmentId })).isError).toBe(false);

    const retry = yield* send(input);
    expect(retry.structuredContent).toEqual(original.structuredContent);
    expect(declaredFailure(yield* send(input, clientScope("approval-required")))).toMatchObject({
      code: "runtime_mode_escalation_denied",
    });
    expect(declaredFailure(yield* send({ ...input, message: "Different" }))).toMatchObject({
      code: "invalid_request",
    });
    expect(
      declaredFailure(
        yield* send({
          ...input,
          attachments: [{ ...upload, id: attachmentId, name: "other.png" }],
        }),
      ),
    ).toMatchObject({ code: "invalid_request" });
    const records = yield* threads.getThreadRecords(threadId, ["messages", "runs"]);
    expect(records.messages).toHaveLength(1);
    expect(records.runs).toHaveLength(1);
    expect(retry.structuredContent).toMatchObject({
      threadId,
      messageId: records.messages[0]!.id,
      runId: records.runs[0]!.id,
    });
    expect(yield* fs.readDirectory(config.attachmentsDir)).toHaveLength(1);

    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    yield* worker.drain();
    expect(turns).toHaveLength(1);
    expect(turns[0]!.turn).toMatchObject({
      runId: records.runs[0]!.id,
      message: {
        messageId: records.messages[0]!.id,
        attachments: records.messages[0]!.attachments,
      },
    });

    const fresh = {
      threadId,
      message: input.message,
      attachments: records.messages[0]!.attachments,
    };
    const other = clientScope("full-access", "other");
    expect((yield* send({ ...fresh, clientRequestId: input.clientRequestId }, other)).isError).toBe(
      false,
    );
    expect((yield* send({ ...fresh, clientRequestId: "next" })).isError).toBe(false);
    expect((yield* send(fresh)).isError).toBe(false);
    expect((yield* send(fresh)).isError).toBe(false);
    const after = yield* threads.getThreadRecords(threadId, ["messages"]);
    expect(after.messages.filter((message) => message.createdBy === "agent")).toHaveLength(5);

    // A send dispatch rejected replays that rejection on a retry with the same key.
    const quote = `[Assistant quote](${formatAssistantCitationHref({
      version: 1,
      environmentId,
      threadId,
      messageId: MessageId.make("mcp-core-quoted"),
      text: "quoted",
      start: 0,
      end: 6,
      prefix: "",
      suffix: "",
    })})`;
    const tooLongPrepared = yield* call("t3_attachment_prepare_upload", { upload });
    const tooLongId = (tooLongPrepared.structuredContent as { readonly attachmentId: string })
      .attachmentId;
    yield* fs.writeFile(path.join(config.attachmentsDir, `${tooLongId}.png`), new Uint8Array(4));
    const tooLong = {
      threadId,
      clientRequestId: "too-long",
      message: quote + "x".repeat(120_000 - quote.length),
      attachments: [{ ...upload, id: tooLongId }],
    };
    const rejected = declaredFailure(yield* send(tooLong));
    expect(rejected).toMatchObject({
      code: "orchestration_error",
      message: expect.stringContaining("after expanding quotes"),
    });
    expect(declaredFailure(yield* send(tooLong))).toEqual(rejected);
    expect((yield* call("t3_attachment_discard", { attachmentId: tooLongId })).isError).toBe(false);
    expect(declaredFailure(yield* send(tooLong))).toEqual(rejected);
  }).pipe(
    Effect.provide(
      McpHttpServer.layerAttachmentToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(AssetSigner.layer),
        Layer.provideMerge(
          layerCoreSupport({
            seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId, { activeRunId: null })],
            adapterRegistry: ProviderAdapterRegistry.layerSingle(
              McpToolkitSupport.makeScriptedProviderAdapter({
                instanceId: ProviderInstanceId.make("codex"),
                driver: ProviderDriverKind.make("codex"),
                model: "gpt-5",
                cwd: process.cwd(),
                capabilities: CodexProviderCapabilities,
                turns,
              }),
            ),
          }),
        ),
      ),
    ),
  );
});

it.effect("attachment tools route to a linked environment and rewrite upload URLs", () => {
  const remoteEnv = EnvironmentId.make("env-remote");
  const forwardedCalls: Array<{
    readonly name: string;
    readonly environmentId: EnvironmentId;
    readonly params: unknown;
  }> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const directLinks = PeerLinks.PeerLinks.of({
      resolve: () =>
        Effect.succeed({
          url: "http://direct.example",
          link: {},
          token: "tok",
          capabilities: {},
        } as never),
    } as never);
    const call = (
      name: string,
      args: Record<string, unknown>,
      invocation: McpInvocationContext.McpInvocationScope,
    ) =>
      server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.provideService(PeerLinks.PeerLinks, directLinks),
        );

    const preparedWithOrigin = yield* call(
      "t3_attachment_prepare_upload",
      {
        environmentId: remoteEnv,
        upload: { name: "shot.png", mimeType: "image/png", sizeBytes: 4 },
      },
      { ...scope, origin: "https://hub.example" },
    );
    expect(preparedWithOrigin).toMatchObject({ isError: false });
    // No forward HTTP session exists for this link (needs_code), so the
    // upload URL is the direct signed route handoff uses, not the origin's.
    expect(preparedWithOrigin.structuredContent).toEqual({
      attachmentId: "pending-remote-1",
      relativeUrl: "/peers/env-remote/api/attachments/upload/tok.sig",
      uploadUrl: "http://direct.example/api/attachments/upload/tok.sig",
      expiresAt: 1797595200000,
    });

    const preparedWithoutOrigin = yield* call(
      "t3_attachment_prepare_upload",
      {
        environmentId: remoteEnv,
        upload: { name: "shot.png", mimeType: "image/png", sizeBytes: 4 },
      },
      { ...scope, origin: undefined },
    );
    expect(preparedWithoutOrigin).toMatchObject({ isError: false });
    expect(preparedWithoutOrigin.structuredContent).toEqual({
      attachmentId: "pending-remote-1",
      relativeUrl: "/peers/env-remote/api/attachments/upload/tok.sig",
      uploadUrl: "http://direct.example/api/attachments/upload/tok.sig",
      expiresAt: 1797595200000,
    });

    const sent = yield* call(
      "t3_thread_send_attachments",
      {
        environmentId: remoteEnv,
        threadId: ThreadId.make("remote-thread"),
        clientRequestId: "retry-key-1",
        attachments: [
          {
            type: "image",
            id: "pending-remote-1",
            name: "shot.png",
            mimeType: "image/png",
            sizeBytes: 4,
          },
        ],
      },
      scope,
    );
    expect(sent).toMatchObject({ isError: false });

    const discarded = yield* call(
      "t3_attachment_discard",
      { environmentId: remoteEnv, attachmentId: "pending-remote-1" },
      scope,
    );
    expect(discarded).toMatchObject({ isError: false });

    expect(forwardedCalls.map((entry) => [entry.name, entry.environmentId])).toEqual([
      ["t3_attachment_prepare_upload", remoteEnv],
      ["t3_attachment_prepare_upload", remoteEnv],
      ["t3_thread_send_attachments", remoteEnv],
      ["t3_attachment_discard", remoteEnv],
    ]);
    expect(forwardedCalls[2]?.params).toMatchObject({ clientRequestId: "retry-key-1" });
  }).pipe(
    Effect.provide(
      McpHttpServer.layerAttachmentToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(
          Layer.effect(
            PeerForwarding.PeerForwarding,
            Effect.map(PeerForwarding.PeerForwarding, (real) =>
              PeerForwarding.PeerForwarding.of({
                ...real,
                call: (_scope, tool, environmentId, params) => {
                  forwardedCalls.push({ name: tool.name, environmentId, params });
                  if (tool.name === "t3_attachment_prepare_upload") {
                    return Effect.succeed({
                      attachmentId: "pending-remote-1",
                      relativeUrl: "/api/attachments/upload/tok.sig",
                      uploadUrl: "http://127.0.0.1:9999/api/attachments/upload/tok.sig",
                      expiresAt: 1797595200000,
                    } as never);
                  }
                  if (tool.name === "t3_thread_send_attachments") {
                    return Effect.succeed({
                      threadId: ThreadId.make("remote-thread"),
                      messageId: MessageId.make("msg-1"),
                      runId: RunId.make("run-1"),
                      status: "queued",
                    } as never);
                  }
                  return Effect.succeed({} as never);
                },
              }),
            ),
          ),
        ),
        Layer.provide(AssetSigner.layer),
        Layer.provideMerge(
          layerCoreSupport({
            seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId)],
            prefix: "t3-mcp-attachment-",
          }),
        ),
      ),
    ),
  );
});

it.effect(
  "t3_thread_configure queues pending modelSelection on busy threads including itself and applies before the next run",
  () => {
    const codexId = ProviderInstanceId.make("codex");
    const claudeId = ProviderInstanceId.make("claudeAgent");
    const grokId = ProviderInstanceId.make("grok");
    const codexPick = { instanceId: codexId, model: "gpt-5.4" };
    const claudePick = { instanceId: claudeId, model: "claude-opus-5-5" };
    const grokPick = { instanceId: grokId, model: "grok-4.7" };
    const makeStubAdapter = (instanceId: ProviderInstanceId, driver: string) =>
      ({
        instanceId,
        driver: ProviderDriverKind.make(driver),
        getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
        openSession: () => Effect.die("No provider process needed"),
      }) as ProviderAdapter.ProviderAdapter["Service"];
    const adapterRegistryLayer = ProviderAdapterRegistry.layerFromAdapters([
      makeStubAdapter(codexId, "codex"),
      makeStubAdapter(claudeId, "claudeAgent"),
      makeStubAdapter(grokId, "grok"),
    ]);
    const providerRegistryLayer = ProviderRegistryMock.layer([
      {
        instanceId: codexId,
        driver: ProviderDriverKind.make("codex"),
        displayName: "Codex",
        enabled: true,
        installed: true,
        version: "test",
        status: "ready",
        availability: "available",
        auth: { status: "authenticated" },
        checkedAt: "2026-01-01T00:00:00.000Z",
        models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }],
        slashCommands: [],
        skills: [],
      },
      {
        instanceId: claudeId,
        driver: ProviderDriverKind.make("claudeAgent"),
        displayName: "Claude",
        enabled: true,
        installed: true,
        version: "test",
        status: "ready",
        availability: "available",
        auth: { status: "authenticated" },
        checkedAt: "2026-01-01T00:00:00.000Z",
        models: [
          { slug: "claude-opus-5-5", name: "Claude Opus 5.5", isCustom: false, capabilities: null },
        ],
        slashCommands: [],
        skills: [],
      },
      {
        instanceId: grokId,
        driver: ProviderDriverKind.make("grok"),
        displayName: "Grok",
        enabled: true,
        installed: true,
        version: "test",
        status: "ready",
        availability: "available",
        auth: { status: "authenticated" },
        checkedAt: "2026-01-01T00:00:00.000Z",
        models: [{ slug: "grok-4.7", name: "Grok 4.7", isCustom: false, capabilities: null }],
        slashCommands: [],
        skills: [],
      },
    ]);
    const threadProjectId = ProjectId.make("project:mcp-pending-configure");
    const coreDeps = Layer.merge(
      providerRegistryLayer,
      McpToolkitSupport.makeMcpTestBaseLayer({
        adapterRegistry: adapterRegistryLayer,
        providerRegistry: providerRegistryLayer,
        prefix: "t3-mcp-pending-configure-",
        name: "mcp-pending-configure",
        environmentDescriptor: {
          environmentId,
          label: "Test",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0",
          capabilities: { repositoryIdentity: false },
        },
      }),
    );
    const fullLayer = Layer.mergeAll(
      McpHttpServer.layerThreadToolkit,
      McpHttpServer.layerOrchestratorToolkit,
    ).pipe(Layer.provideMerge(McpHttpServer.layerInProcessMcpServer), Layer.provideMerge(coreDeps));

    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;

      const seedActive = (id: ThreadId) =>
        Effect.gen(function* () {
          const sessionId = ProviderSessionId.make(`session:${id}`);
          const providerThreadId = ProviderThreadId.make(`provider-thread:${id}`);
          const runId = RunId.make(`run:${id}:1`);
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`create:${id}`),
            threadId: id,
            projectId: threadProjectId,
            title: `Thread ${id}`,
            modelSelection: codexPick,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          yield* projections.apply({
            id: EventId.make(`${id}:session`),
            type: "provider-session.attached",
            threadId: id,
            occurredAt: now,
            payload: {
              id: sessionId,
              driver: ProviderDriverKind.make("codex"),
              providerInstanceId: codexId,
              status: "ready",
              cwd: "/repo",
              model: codexPick.model,
              capabilities: CodexProviderCapabilities,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
          });
          yield* projections.apply({
            id: EventId.make(`${id}:provider-thread`),
            type: "provider-thread.updated",
            threadId: id,
            occurredAt: now,
            payload: {
              id: providerThreadId,
              driver: ProviderDriverKind.make("codex"),
              providerInstanceId: codexId,
              providerSessionId: sessionId,
              appThreadId: id,
              ownerNodeId: null,
              nativeThreadRef: {
                driver: ProviderDriverKind.make("codex"),
                nativeId: `native:${id}`,
                strength: "strong",
              },
              nativeConversationHeadRef: null,
              status: "active",
              firstRunOrdinal: 1,
              lastRunOrdinal: 1,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            },
          });
          const run: OrchestrationV2Run = {
            id: runId,
            threadId: id,
            ordinal: 1,
            providerInstanceId: codexId,
            modelSelection: codexPick,
            providerThreadId,
            userMessageId: MessageId.make(`msg:${id}:1`),
            rootNodeId: NodeId.make(`node:${id}:1`),
            activeAttemptId: RunAttemptId.make(`attempt:${id}:1`),
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          };
          yield* projections.apply({
            id: EventId.make(`${id}:run`),
            type: "run.created",
            threadId: id,
            occurredAt: now,
            payload: run,
          });
          return run;
        });

      const callAs = (
        invocation: McpInvocationContext.McpInvocationScope,
        name: string,
        args: Record<string, unknown>,
      ) =>
        server
          .callTool({ name, arguments: args })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
            Effect.provideService(McpSchema.McpServerClient, client),
          );

      const busyThreadId = ThreadId.make("thread:mcp-busy-target");
      const selfThreadId = ThreadId.make("thread:mcp-busy-self");
      const busyRun = yield* seedActive(busyThreadId);
      const selfRun = yield* seedActive(selfThreadId);

      // 1) Configure another thread with an active run -> returns pending, read shows pending,
      //    second configure replaces pending, completing run applies it before the next run starts.
      const first = yield* callAs(clientScope("full-access"), "t3_thread_configure", {
        threadId: busyThreadId,
        modelSelection: claudePick,
      });
      expect(first.isError).toBe(false);
      expect(first.structuredContent).toMatchObject({
        status: "pending",
        modelSelection: codexPick,
        pendingModelSelection: claudePick,
        message:
          "Model selection is pending while the thread is busy and will apply before the next turn.",
      });

      const cfgRead = yield* callAs(clientScope("full-access"), "t3_thread_configure", {
        threadId: busyThreadId,
      });
      expect(cfgRead.isError).toBe(false);
      expect(cfgRead.structuredContent).toMatchObject({
        threadId: busyThreadId,
        modelSelection: codexPick,
        pendingModelSelection: claudePick,
      });

      const threadRead = yield* callAs(clientScope("full-access"), "t3_thread_read", {
        threadId: busyThreadId,
      });
      expect(threadRead.isError).toBe(false);
      const decodedRead = yield* decodeThreadReadResult(threadRead.structuredContent);
      expect(decodedRead.thread.pendingModelSelection).toEqual(claudePick);

      // Second configure replaces pending selection.
      const replaced = yield* callAs(clientScope("full-access"), "t3_thread_configure", {
        threadId: busyThreadId,
        modelSelection: grokPick,
      });
      expect(replaced.isError).toBe(false);
      expect(replaced.structuredContent).toMatchObject({
        status: "pending",
        modelSelection: codexPick,
        pendingModelSelection: grokPick,
      });

      // Completing run 1 switches the thread to grokPick before the next run starts.
      const beforeBusyComplete = yield* eventSink.latestSequence({ threadId: busyThreadId });
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("mcp-busy-target:complete"),
            type: "run.updated",
            threadId: busyThreadId,
            runId: busyRun.id,
            providerInstanceId: codexId,
            occurredAt: now,
            payload: { ...busyRun, status: "completed", completedAt: now },
          },
        ],
      });
      yield* eventSink
        .stream({
          threadId: busyThreadId,
          afterSequence: beforeBusyComplete,
          eventType: "thread.provider-switched",
        })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "thread.provider-switched" &&
              event.payload.providerInstanceId === grokId,
          ),
          Stream.take(1),
          Stream.runDrain,
        );
      const nextMsgId = MessageId.make("msg:mcp-busy-target:2");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("mcp-busy-target:next"),
        threadId: busyThreadId,
        messageId: nextMsgId,
        text: "Next turn",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const nextRun = (yield* projections.getThreadProjection(busyThreadId)).runs.find(
        (candidate) => candidate.userMessageId === nextMsgId,
      );
      expect(nextRun?.modelSelection).toEqual(grokPick);

      // 2) Thread calling t3_thread_configure on itself (omitting threadId) during its own turn.
      const selfScope: McpInvocationContext.McpInvocationScope = {
        ...scope,
        thread: {
          threadId: selfThreadId,
          providerSessionId: ProviderSessionId.make(`session:${selfThreadId}`),
          providerInstanceId: codexId,
        },
      };
      const selfCfg = yield* callAs(selfScope, "t3_thread_configure", {
        modelSelection: claudePick,
      });
      expect(selfCfg.isError).toBe(false);
      expect(selfCfg.structuredContent).toMatchObject({
        status: "pending",
        modelSelection: codexPick,
        pendingModelSelection: claudePick,
      });

      // Configure equal to current clears pending.
      const cleared = yield* callAs(selfScope, "t3_thread_configure", {
        modelSelection: codexPick,
      });
      expect(cleared.isError).toBe(false);
      expect(cleared.structuredContent).toMatchObject({
        status: "applied",
        modelSelection: codexPick,
        pendingModelSelection: null,
        message: "Pending model selection cleared; keeping current selection.",
      });

      // Set pending again on self, then end turn and verify next run uses claudePick.
      yield* callAs(selfScope, "t3_thread_configure", { modelSelection: claudePick });
      const beforeSelfComplete = yield* eventSink.latestSequence({ threadId: selfThreadId });
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("mcp-busy-self:complete"),
            type: "run.updated",
            threadId: selfThreadId,
            runId: selfRun.id,
            providerInstanceId: codexId,
            occurredAt: now,
            payload: { ...selfRun, status: "completed", completedAt: now },
          },
        ],
      });
      yield* eventSink
        .stream({
          threadId: selfThreadId,
          afterSequence: beforeSelfComplete,
          eventType: "thread.provider-switched",
        })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "thread.provider-switched" &&
              event.payload.providerInstanceId === claudeId,
          ),
          Stream.take(1),
          Stream.runDrain,
        );
      const selfNextMsgId = MessageId.make("msg:mcp-busy-self:2");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("mcp-busy-self:next"),
        threadId: selfThreadId,
        messageId: selfNextMsgId,
        text: "Continue on Claude",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const selfNextRun = (yield* projections.getThreadProjection(selfThreadId)).runs.find(
        (candidate) => candidate.userMessageId === selfNextMsgId,
      );
      expect(selfNextRun?.modelSelection).toEqual(claudePick);
    }).pipe(Effect.provide(fullLayer));
  },
);
