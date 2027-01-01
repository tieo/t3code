// oxlint-disable effecttsgo/node-builtin-import -- Junction fixtures work without symlink privileges on Windows.
import * as NodeFSP from "node:fs/promises";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import * as TestConsole from "effect/testing/TestConsole";
import * as Command from "effect/cli/Command";
import { vi } from "vite-plus/test";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import type { McpToolSession } from "../mcp/AcpMcpStdioBridge.ts";
import { AcpMcpBridgeError } from "../mcp/AcpMcpStdioBridge.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import {
  launchModelSelection,
  locateThreadFederated,
  runtimeModeFromFlag,
  RUNTIME_MODE_FLAG_VALUES,
  readLatestMessages,
  resolveProject,
  threadCommand,
  ThreadToolSessionConnector,
  type ThreadTools,
  waitForRun,
} from "./thread.ts";
import * as Schema from "effect/Schema";
import {
  latestRunError,
  queueListing,
  shownMessages,
  ThreadToolFailedError,
  withEnvironment,
} from "./thread.ts";

const provideToolSession = (call: McpToolSession["call"]) =>
  Effect.provideService(ThreadToolSessionConnector, () => Effect.succeed({ call }));

const threadId = ThreadId.make("thread-1");
const runId = RunId.make("run-1");

const listKeepsDelegatedThreads = (knowsFilter: boolean) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-list-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const projectId = ProjectId.make("project-1");
    const item = (id: string) => ({
      threadId: id,
      projectId,
      title: id,
      createdBy: "user",
      creationSource: "web",
      status: "idle",
      latestRunId: null,
      providerInstanceId: "codex",
      model: "test",
      runtimeMode: "full-access",
      interactionMode: "default",
      linkedPullRequest: null,
      settled: false,
      settledAt: null,
      snoozed: false,
      snoozedUntil: null,
      parentThreadId: null,
      relationshipToParent: null,
      itemCount: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const root = item("root");
    const delegated = {
      ...item("delegated"),
      delegatedFrom: { environmentId: "env-1", threadId: "remote", title: "Remote" },
    };
    const subagent = { ...item("child"), parentThreadId: "root", relationshipToParent: "subagent" };
    const calls: unknown[] = [];
    const list = (filters: ReadonlyArray<string>) =>
      Command.runWith(threadCommand, { version: "0.0.0" })([
        "list",
        "--project",
        projectId,
        ...filters,
        "--json",
        "--base-dir",
        baseDir,
      ]).pipe(
        provideToolSession((tool, args) => {
          if (tool === "t3_project_list")
            return Effect.succeed({
              structuredContent: {
                projects: [{ id: projectId, title: "Project", workspaceRoot: baseDir }],
                nextCursor: null,
              },
            });
          if (tool === "t3_thread_list") {
            calls.push(args);
            if (!knowsFilter && "excludeLocalSubagents" in args)
              return Effect.succeed({
                isError: true,
                content: [
                  {
                    type: "text",
                    text: `Invalid parameters for tool 't3_thread_list': Unknown argument "excludeLocalSubagents". Accepted arguments: projectId, includeSubagents, cursor, limit.`,
                  },
                ],
              });
            const all = args.includeSubagents
              ? args.excludeLocalSubagents === true
                ? [root, delegated]
                : [root, subagent, delegated]
              : [root];
            const cursor = Number(args.cursor);
            return Effect.succeed({
              structuredContent: {
                projectId,
                currentThreadId: null,
                threads: all.slice(cursor, cursor + 2),
                nextCursor: cursor + 2 < all.length ? cursor + 2 : null,
                total: all.length,
              },
            });
          }
          return Effect.die(`unexpected ${tool} call`);
        }),
      );
    const since = "2099-01-01T00:00:00Z";
    const provider = "claudeAgent";
    for (const [flags, expected] of [
      [[], {}],
      [["--provider", provider], { providerInstanceId: provider }],
      [["--updated-since", since], { updatedSince: since }],
      [
        ["--provider", provider, "--updated-since", since],
        { providerInstanceId: provider, updatedSince: since },
      ],
    ] as const) {
      yield* list(flags);
      const expectedScope = { projectId, ...expected, includeSubagents: true, limit: 100 };
      assert.deepStrictEqual(
        calls.splice(0),
        knowsFilter
          ? [{ ...expectedScope, excludeLocalSubagents: true, cursor: 0 }]
          : [
              { ...expectedScope, excludeLocalSubagents: true, cursor: 0 },
              { ...expectedScope, cursor: 0 },
              { ...expectedScope, cursor: 2 },
            ],
      );
    }
    const listed = JSON.parse(String((yield* TestConsole.logLines).at(-1))) as Array<{
      threadId: string;
    }>;
    assert.deepStrictEqual(
      listed.map((entry) => entry.threadId),
      ["root", "delegated"],
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  );

it.effect("list skips pages of local subagents and keeps delegated threads", () =>
  listKeepsDelegatedThreads(true),
);

it.effect("list asks once more without the filter when an older server refuses it", () =>
  listKeepsDelegatedThreads(false),
);

it.effect("list --json lists every pull request linked to a thread, not the 5-entry preview", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-list-prs-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const projectId = ProjectId.make("project-1");
    const numbers = [1, 2, 3, 4, 5, 6, 7, 8];
    const entry = (number: number) => ({
      host: "github.com",
      repository: "acme/app",
      number,
      url: `https://github.com/acme/app/pull/${number}`,
      source: "agent",
      state: "open",
      watching: false,
      watchStartedAt: null,
    });
    // The server previews at most 5 open pull requests in thread results.
    const thread = {
      threadId: "thread-1",
      projectId,
      title: "Stack",
      createdBy: "user",
      creationSource: "web",
      status: "idle",
      latestRunId: null,
      providerInstanceId: "codex",
      model: "test",
      runtimeMode: "full-access",
      interactionMode: "default",
      linkedPullRequest: null,
      pullRequests: numbers.slice(0, 5).map(entry),
      pullRequestCount: numbers.length,
      openPullRequestCount: numbers.length,
      settled: false,
      settledAt: null,
      snoozed: false,
      snoozedUntil: null,
      parentThreadId: null,
      relationshipToParent: null,
      itemCount: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "list",
      "--project",
      projectId,
      "--json",
      "--base-dir",
      baseDir,
    ]).pipe(
      provideToolSession((tool) => {
        if (tool === "t3_project_list")
          return Effect.succeed({
            structuredContent: {
              projects: [{ id: projectId, title: "Project", workspaceRoot: baseDir }],
              nextCursor: null,
            },
          });
        if (tool === "t3_thread_list")
          return Effect.succeed({
            structuredContent: {
              projectId,
              currentThreadId: null,
              threads: [thread],
              nextCursor: null,
              total: 1,
            },
          });
        if (tool === "list_thread_pull_requests")
          return Effect.succeed({
            structuredContent: {
              pullRequests: numbers.map(entry),
              chains: [],
              nextCursor: null,
              total: numbers.length,
            },
          });
        return Effect.die(`unexpected ${tool} call`);
      }),
    );
    const listed = JSON.parse(String((yield* TestConsole.logLines).at(-1))) as Array<{
      pullRequests?: Array<{ number: number }>;
    }>;
    assert.deepStrictEqual(
      (listed[0]?.pullRequests ?? []).map((pr) => pr.number).toSorted((a, b) => a - b),
      numbers,
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  ),
);

it.effect("list shows that a thread is waiting for an answer, not only that it is running", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-list-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const projectId = ProjectId.make("project-1");
    const asking = {
      threadId: "asking",
      projectId,
      title: "Free disk space",
      createdBy: "user",
      creationSource: "mcp",
      status: "running",
      latestRunId: "run-1",
      providerInstanceId: "claudeAgent",
      model: "test",
      runtimeMode: "full-access",
      interactionMode: "default",
      linkedPullRequest: null,
      settled: false,
      settledAt: null,
      snoozed: false,
      snoozedUntil: null,
      parentThreadId: null,
      relationshipToParent: null,
      itemCount: 1,
      waitingForInput: true,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "list",
      "--project",
      projectId,
      "--base-dir",
      baseDir,
    ]).pipe(
      provideToolSession((tool) => {
        if (tool === "t3_project_list")
          return Effect.succeed({
            structuredContent: {
              projects: [{ id: projectId, title: "Project", workspaceRoot: baseDir }],
              nextCursor: null,
            },
          });
        if (tool === "t3_thread_list")
          return Effect.succeed({
            structuredContent: {
              projectId,
              currentThreadId: null,
              threads: [asking],
              nextCursor: null,
              total: 1,
            },
          });
        return Effect.die(`unexpected ${tool} call`);
      }),
    );
    const line = String(
      (yield* TestConsole.logLines).find((entry) => String(entry).startsWith("asking")),
    );
    assert.match(line, /input|answer|question/i);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  ),
);

it.effect("send queues an out-of-band message while the thread waits for an answer", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-send-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const calls: Array<{ readonly tool: string; readonly args: unknown }> = [];
    const alert = "1 job killed for lack of memory";
    const withSession = provideToolSession((tool, args) => {
      calls.push({ tool, args });
      if (tool === "t3_pending_request") {
        const action = (args as { readonly action: string }).action;
        return Effect.succeed({
          structuredContent:
            action === "list"
              ? { requestIds: ["request-1"] }
              : action === "read"
                ? { requestId: "request-1", questions: [{ id: "layout" }] }
                : { sequence: 7 },
        });
      }
      if (tool !== "t3_thread_send") return Effect.die(`unexpected ${tool} call`);
      return Effect.succeed({
        structuredContent: {
          threadId,
          messageId: "message-alert",
          runId: "run-alert",
          status: "queued",
          delivery: "queued",
          queuePosition: 2,
          queueLength: 2,
        },
      });
    });
    const send = (message: string, ...flags: ReadonlyArray<string>) =>
      Command.runWith(threadCommand, { version: "0.0.0" })([
        "send",
        threadId,
        message,
        "--base-dir",
        baseDir,
        ...flags,
      ]).pipe(withSession);
    yield* send(alert);
    assert.deepStrictEqual(calls, [
      { tool: "t3_thread_send", args: { threadId, message: alert, mode: "queue" } },
    ]);
    assert.strictEqual((yield* TestConsole.logLines).at(-1), "Queued at position 2 of 2.");

    yield* send("Start over", "--fresh");
    assert.deepStrictEqual(calls.at(-1), {
      tool: "t3_thread_send",
      args: { threadId, message: "Start over", mode: "queue", freshContext: true },
    });
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  ),
);

it.effect("list resolves external tracked folders without overriding registered projects", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-tracked-path-" });
    const baseDir = path.join(root, "state");
    const primary = path.join(root, "primary");
    const external = path.join(root, "shared");
    const cwd = path.join(external, "src");
    const unrelated = path.join(root, "shared-copy");
    yield* fs.makeDirectory(primary);
    yield* fs.makeDirectory(cwd, { recursive: true });
    yield* fs.makeDirectory(unrelated);
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });

    const first = {
      id: ProjectId.make("primary-project"),
      title: "Primary project",
      workspaceRoot: primary,
      trackedFolders: [{ path: external, name: "Shared" }],
    };
    const other = {
      ...first,
      id: ProjectId.make("other-project"),
      title: "Other project",
      workspaceRoot: unrelated,
    };
    const registered = {
      id: ProjectId.make("shared-project"),
      title: "Shared project",
      workspaceRoot: external,
    };
    let projects: ReadonlyArray<typeof first | typeof registered> = [first];
    const calls: unknown[] = [];
    const list = (project?: string) =>
      Command.runWith(threadCommand, { version: "0.0.0" })([
        "list",
        "--json",
        "--base-dir",
        baseDir,
        ...(project === undefined ? [] : ["--project", project]),
      ]).pipe(
        provideToolSession((tool, args) => {
          if (tool === "t3_project_list")
            return Effect.succeed({ structuredContent: { projects, nextCursor: null } });
          if (tool === "t3_thread_list") {
            calls.push(args.projectId);
            return Effect.succeed({
              structuredContent: {
                projectId: args.projectId,
                currentThreadId: null,
                threads: [],
                nextCursor: null,
                total: 0,
              },
            });
          }
          return Effect.die(`unexpected ${tool} call`);
        }),
        Effect.provideService(HostProcess.WorkingDirectory, cwd),
      );

    yield* list();
    yield* list(path.join(external, "src", "not-created.ts"));
    assert.deepStrictEqual(calls, [first.id, first.id]);
    const notFound = yield* Effect.flip(list(unrelated));
    assert.include(notFound.message, "No T3 Code project matches");

    projects = [first, other];
    const ambiguous = yield* Effect.flip(list());
    assert.include(ambiguous.message, "Primary project (primary-project)");
    assert.include(ambiguous.message, "Other project (other-project)");
    assert.include(ambiguous.message, "Pass a project id instead.");

    projects = [first, { ...other, trackedFolders: [{ path: cwd, name: "Nested" }] }];
    yield* list();
    projects = [first, other, registered];
    yield* list();
    assert.deepStrictEqual(calls, [first.id, first.id, other.id, registered.id]);
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer)),
  ),
);

it.effect(
  "start resolves project ids and registered aliases through absolute, relative, and home-relative paths",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs
        .makeTempDirectoryScoped({ prefix: "t3-thread-project-path-" })
        .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
      const home = path.join(root, "home");
      const homeId = ProjectId.make("00000000-0000-4000-8000-000000000001");
      const cwd = path.join(root, "current");
      const workspaceRoot = path.join(home, "My Project");
      const aliasRoot = path.join(home, "My Project Alias");
      const nestedRoot = path.join(workspaceRoot, "nested");
      const linkedModels = path.join(workspaceRoot, "src", "models");
      const outsideDir = path.join(root, "outside");
      const baseDir = path.join(root, "state");
      yield* fs.makeDirectory(nestedRoot, { recursive: true });
      yield* fs.makeDirectory(linkedModels, { recursive: true });
      yield* fs.makeDirectory(outsideDir);
      yield* fs.makeDirectory(cwd);
      yield* Effect.promise(() => NodeFSP.symlink(workspaceRoot, aliasRoot, "junction"));
      yield* Effect.promise(() =>
        NodeFSP.symlink(linkedModels, path.join(cwd, "models"), "junction"),
      );
      yield* Effect.promise(() =>
        NodeFSP.symlink(outsideDir, path.join(cwd, "outside"), "junction"),
      );
      const projects = [
        { id: ProjectId.make("current-project"), title: "Current", workspaceRoot: cwd },
        { id: homeId, title: "Home", workspaceRoot: home },
        { id: ProjectId.make("alias-project"), title: "Alias", workspaceRoot: aliasRoot },
        { id: ProjectId.make("intended-project"), title: "Intended", workspaceRoot },
        { id: ProjectId.make("nested-project"), title: "Nested", workspaceRoot: nestedRoot },
        {
          id: ProjectId.make("absent-project"),
          title: "Absent",
          workspaceRoot: path.join(aliasRoot, "absent"),
        },
        {
          id: ProjectId.make("physical-absent-project"),
          title: "Physical absent",
          workspaceRoot: path.join(workspaceRoot, "absent"),
        },
        {
          id: ProjectId.make("outside-absent-project"),
          title: "Outside absent",
          workspaceRoot: path.join(cwd, "outside", "absent"),
        },
        { id: ProjectId.make("~/literal-id"), title: "Exact id", workspaceRoot: cwd },
      ];
      yield* persistServerRuntimeState({
        path: path.join(baseDir, "userdata", "server-runtime.json"),
        state: yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", devUrl: undefined },
          port: 3_773,
        }),
      });
      const withSession = provideToolSession((tool, args) => {
        switch (tool) {
          case "t3_project_list":
            return Effect.succeed({ structuredContent: { projects, nextCursor: null } });
          case "t3_thread_launch":
            return Effect.succeed({
              structuredContent: { threadId, projectId: args.projectId, runId: null },
            });
          default:
            return Effect.die(`unexpected ${tool} call`);
        }
      });

      for (const [identifier, expectedProjectId] of [
        ["intended-project", "intended-project"],
        [`${homeId}\r`, homeId],
        ["~/literal-id", "~/literal-id"],
        [workspaceRoot, "intended-project"],
        [path.relative(cwd, workspaceRoot), "intended-project"],
        [aliasRoot, "alias-project"],
        [path.join(aliasRoot, "nested"), "nested-project"],
        [path.join(aliasRoot, "nested", "not-created", "plan.ts"), "nested-project"],
        [path.join(aliasRoot, "not-created", "plan.ts"), "alias-project"],
        [path.join(aliasRoot, "absent", "plan.ts"), "absent-project"],
        [path.join(aliasRoot, "absent"), "absent-project"],
        [path.join(workspaceRoot, "absent", "plan.ts"), "physical-absent-project"],
        [path.join(cwd, "outside", "absent", "new.ts"), "outside-absent-project"],
        [path.join(cwd, "models"), "intended-project"],
        [path.join(cwd, "models", "new.ts"), "intended-project"],
        [".", "current-project"],
        ["~/My Project", "intended-project"],
        ["~", homeId],
        ["~/My Project/nested", "nested-project"],
        ["~/My Project/missing", "intended-project"],
      ] as const) {
        yield* Command.runWith(threadCommand, { version: "0.0.0" })([
          "start",
          identifier,
          "Inspect this project",
          "--json",
          "--base-dir",
          baseDir,
        ]).pipe(
          withSession,
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.provideService(HostProcess.WorkingDirectory, cwd),
        );
        assert.strictEqual(
          (yield* TestConsole.logLines).at(-1),
          JSON.stringify({ threadId, projectId: expectedProjectId, runId: null }),
          identifier,
        );
      }

      const outsideError = yield* Command.runWith(threadCommand, { version: "0.0.0" })([
        "start",
        path.join(cwd, "outside", "new.ts"),
        "Inspect this project",
        "--json",
        "--base-dir",
        baseDir,
      ]).pipe(
        withSession,
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(HostProcess.WorkingDirectory, cwd),
        Effect.flip,
      );
      assert.strictEqual(outsideError._tag, "ThreadProjectNotFoundError");

      const unknownIdError = yield* Command.runWith(threadCommand, { version: "0.0.0" })([
        "start",
        "00000000-0000-4000-8000-000000000000",
        "Inspect this project",
        "--json",
        "--base-dir",
        baseDir,
      ]).pipe(
        withSession,
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(HostProcess.WorkingDirectory, cwd),
        Effect.flip,
      );
      assert.strictEqual(unknownIdError._tag, "ThreadProjectNotFoundError");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          NetService.layer,
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
        ),
      ),
    ),
);

it.effect("start notes on stderr when placement put the thread on another environment", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs
      .makeTempDirectoryScoped({ prefix: "t3-thread-start-remote-" })
      .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
    const cwd = path.join(root, "current");
    const baseDir = path.join(root, "state");
    yield* fs.makeDirectory(cwd, { recursive: true });
    const projects = [
      { id: ProjectId.make("current-project"), title: "Current", workspaceRoot: cwd },
    ];
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const withSession = provideToolSession((tool, args) => {
      switch (tool) {
        case "t3_project_list":
          return Effect.succeed({ structuredContent: { projects, nextCursor: null } });
        case "t3_thread_launch":
          return Effect.succeed({
            structuredContent: {
              threadId,
              projectId: args.projectId,
              runId: null,
              environmentId: "env-remote-1",
            },
          });
        default:
          return Effect.die(`unexpected ${tool} call`);
      }
    });
    yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "start",
      ".",
      "Placed elsewhere",
      "--base-dir",
      baseDir,
    ]).pipe(
      withSession,
      Effect.provideService(HostProcess.HomeDirectory, root),
      Effect.provideService(HostProcess.WorkingDirectory, cwd),
    );
    assert.strictEqual((yield* TestConsole.logLines).at(-1), threadId);
    assert.isTrue(
      (yield* TestConsole.errorLines).some((line) =>
        String(line).includes("is on environment env-remote-1"),
      ),
      "stderr names the environment the thread landed on",
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  ),
);

/** Answers each tool call with the next scripted response for that tool. */
const scriptedTools = (script: Record<string, Array<unknown>>) => {
  const calls: Array<{ readonly tool: string; readonly args: unknown }> = [];
  const call = ((tool: string, args: unknown) => {
    calls.push({ tool, args });
    const next = script[tool]?.shift();
    return next === undefined ? Effect.die(`unscripted ${tool} call`) : Effect.succeed(next);
  }) as ThreadTools["call"];
  return { tools: { call } satisfies ThreadTools, calls };
};

it.effect("--wait follows the sent run to its continuation's terminal status", () =>
  Effect.gen(function* () {
    const continuation = RunId.make("run-2");
    const { tools, calls } = scriptedTools({
      t3_thread_wait: [
        { threadId, runId, status: "running", timedOut: true },
        { threadId, runId: continuation, status: "failed", timedOut: false },
      ],
      t3_thread_read: [{ thread: { pendingRequestCount: 0 } }],
    });

    const outcome = yield* waitForRun(tools, threadId, runId);

    assert.deepStrictEqual(outcome, { type: "ended", runId: continuation, status: "failed" });
    assert.deepStrictEqual(
      calls.filter((entry) => entry.tool === "t3_thread_wait").map((entry) => entry.args),
      [
        { threadId, runId, timeoutMs: 15_000 },
        { threadId, runId, timeoutMs: 15_000 },
      ],
    );
  }),
);

/** The reads that ask whether a run after `runId` holds a message someone sent. */
const laterRunReads = (
  laterRun: RunId,
  items: ReadonlyArray<{ readonly runId: RunId; readonly type: string }>,
) => [
  {
    recentRuns: [
      { runId, ordinal: 1 },
      { runId: laterRun, ordinal: 2 },
    ],
  },
  { thread: {}, items, nextPosition: null, hasMore: false, earlierPosition: null },
];

it.effect("--wait lasts until background work the agent waits on wakes it and that run ends", () =>
  Effect.gen(function* () {
    const wakeRun = RunId.make("run-2");
    const { tools, calls } = scriptedTools({
      t3_thread_wait: [
        { threadId, runId, status: "completed", timedOut: false },
        {
          threadId,
          runId,
          status: "completed",
          timedOut: false,
          resultRun: { runId: wakeRun, status: "completed" },
          // The wake run submits the result the first run owes, which the server stores there.
          output: { head: "abc" },
        },
      ],
      // The wake run starts from a notification, which the messages view leaves out.
      t3_thread_read: laterRunReads(wakeRun, []),
    });

    const outcome = yield* waitForRun(tools, threadId, runId, true);

    assert.deepStrictEqual(
      calls.filter((entry) => entry.tool === "t3_thread_wait").map((entry) => entry.args),
      [
        { threadId, runId, timeoutMs: 15_000 },
        { threadId, runId, timeoutMs: 15_000, untilDelegatedWorkSettled: true },
      ],
    );
    assert.deepStrictEqual(outcome, {
      type: "ended",
      runId: wakeRun,
      status: "completed",
      output: { head: "abc" },
    });
  }),
);

it.effect(
  "--wait waits out the moment between background work ending and its wake run starting",
  () =>
    Effect.gen(function* () {
      const wakeRun = RunId.make("run-2");
      const ownOnly = { recentRuns: [{ runId, ordinal: 1, status: "completed" }] };
      const withWake = (status: string) => [
        {
          recentRuns: [
            { runId, ordinal: 1, status: "completed" },
            { runId: wakeRun, ordinal: 2, status },
          ],
        },
        { thread: {}, items: [], nextPosition: null, hasMore: false, earlierPosition: null },
      ];
      const { tools } = scriptedTools({
        t3_thread_wait: [
          { threadId, runId, status: "completed", timedOut: false },
          { threadId, runId, status: "completed", timedOut: true },
          // The work ended, and the run it wakes is not recorded yet.
          {
            threadId,
            runId,
            status: "completed",
            timedOut: false,
            resultRun: { runId, status: "completed" },
          },
          {
            threadId,
            runId,
            status: "completed",
            timedOut: false,
            resultRun: { runId: wakeRun, status: "completed" },
          },
        ],
        t3_thread_read: [
          ownOnly,
          { thread: { pendingRequestCount: 0 } },
          ownOnly,
          ...withWake("running"),
          ...withWake("completed"),
        ],
      });

      const fiber = yield* Effect.forkChild(waitForRun(tools, threadId, runId, true));
      yield* TestClock.adjust("500 millis");

      assert.deepStrictEqual(yield* Fiber.join(fiber), {
        type: "ended",
        runId: wakeRun,
        status: "completed",
      });
    }),
);

it.effect("--wait stops when the thread waits for an answer instead of polling forever", () =>
  Effect.gen(function* () {
    const { tools } = scriptedTools({
      t3_thread_wait: [
        { threadId, runId, status: "queued", timedOut: true },
        { threadId, runId, status: "queued", timedOut: true },
      ],
      t3_thread_read: [{ thread: { pendingRequestCount: 1 } }],
    });

    assert.deepStrictEqual(yield* waitForRun(tools, threadId, runId), { type: "needs_input" });
  }),
);

it.effect("start sends each --option as a typed model option", () =>
  Effect.gen(function* () {
    const selection = yield* launchModelSelection({
      provider: Option.some("codex"),
      model: Option.some("gpt-6.1-sol"),
      option: ["reasoningEffort=high", " fastMode = false ", "note=a=b"],
    });

    assert.deepStrictEqual(selection, {
      instanceId: "codex",
      model: "gpt-6.1-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "fastMode", value: false },
        { id: "note", value: "a=b" },
      ],
    });
  }),
);

it.effect("start --local asks for the project folder and rejects worktree flags", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-start-local-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const projectId = ProjectId.make("sample");
    const strategies: Array<unknown> = [];
    const start = (...flags: ReadonlyArray<string>) =>
      Command.runWith(threadCommand, { version: "0.0.0" })([
        "start",
        projectId,
        "Fix it",
        ...flags,
        "--base-dir",
        baseDir,
      ]).pipe(
        provideToolSession((tool, args) => {
          if (tool === "t3_project_list") {
            return Effect.succeed({
              structuredContent: {
                projects: [{ id: projectId, title: "Sample", workspaceRoot: baseDir }],
                nextCursor: null,
              },
            });
          }
          if (tool !== "t3_thread_launch") return Effect.die(`unexpected ${tool} call`);
          strategies.push(args.workspaceStrategy);
          return Effect.succeed({ structuredContent: { threadId, projectId, runId } });
        }),
      );

    yield* start();
    yield* start("--local");
    yield* start("--worktree", "main", "--branch", "fix");
    const launched = [
      undefined,
      { type: "root" },
      { type: "worktree", baseRef: "main", branch: "fix" },
    ];
    assert.deepStrictEqual(strategies, launched);

    for (const flags of [
      ["--worktree", "main"],
      ["--branch", "fix"],
    ]) {
      const error = yield* Effect.flip(start("--local", ...flags));
      assert.strictEqual(error.message, "--local can't be combined with --worktree or --branch.");
    }
    assert.deepStrictEqual(strategies, launched);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  ),
);

// state:svc.lifecycle=running,upgraded-over-old-data
it("runtimeModeFromFlag names each mode, passes an unnamed flag through, and refuses other words", () => {
  assert.deepStrictEqual(RUNTIME_MODE_FLAG_VALUES, [
    "approval-required",
    "auto-accept-edits",
    "auto",
    "full-access",
  ]);
  for (const mode of RUNTIME_MODE_FLAG_VALUES)
    assert.equal(runtimeModeFromFlag(Option.some(mode)), mode);
  assert.equal(runtimeModeFromFlag(Option.none()), undefined);
  assert.equal(runtimeModeFromFlag(Option.some("inherit")), null);
  assert.equal(runtimeModeFromFlag(Option.some("everything")), null);
});

it.effect("configure sets the model, then prints what the thread now uses", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-configure-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const calls: Array<unknown> = [];
    let compactWindowTokens: number | null = null;
    let modelSelection: unknown = { instanceId: "codex", model: "gpt-5.4" };
    const withSession = provideToolSession((tool, args) => {
      if (tool === "t3_thread_move_seat") {
        calls.push({ tool, args });
        if ("queueRecovery" in args) {
          return Effect.succeed({
            structuredContent: {
              sequence: 6,
              recovery: {
                runId: "queued-run",
                messageId: "queued-message",
                modelSelection: { instanceId: "codex-other", model: "gpt-5.5" },
                replayed: true,
              },
            },
          });
        }
        modelSelection = (args as { modelSelection: unknown }).modelSelection;
        return Effect.succeed({ structuredContent: { sequence: 5 } });
      }
      if (tool !== "t3_thread_configure") return Effect.die(`unexpected ${tool} call`);
      calls.push(args);
      const input = args as {
        readonly modelSelection?: unknown;
        readonly compactWindowTokens?: number | null;
      };
      if (input.compactWindowTokens !== undefined) {
        compactWindowTokens = input.compactWindowTokens;
        return Effect.succeed({ structuredContent: { sequence: 4 } });
      }
      if (input.modelSelection !== undefined) {
        modelSelection = input.modelSelection;
        return Effect.succeed({ structuredContent: { sequence: 3 } });
      }
      return Effect.succeed({
        structuredContent: {
          threadId,
          modelSelection,
          compactWindowTokens,
          runtimeMode: "full-access",
          interactionMode: "default",
        },
      });
    });
    yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "configure",
      threadId,
      "--provider",
      "codex",
      "--model",
      "gpt-5.5",
      "--option",
      "reasoningEffort=high",
      "--base-dir",
      baseDir,
    ]).pipe(withSession);
    assert.deepStrictEqual(calls, [
      {
        threadId,
        modelSelection: {
          instanceId: "codex",
          model: "gpt-5.5",
          options: [{ id: "reasoningEffort", value: "high" }],
        },
      },
      { threadId },
    ]);
    assert.strictEqual(
      (yield* TestConsole.logLines).at(-1),
      "codex/gpt-5.5  reasoningEffort=high  compact-window=provider default",
    );
    yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "configure",
      threadId,
      "--compact-window",
      "196000",
      "--base-dir",
      baseDir,
      "--json",
    ]).pipe(withSession);
    assert.deepStrictEqual(calls.slice(2), [
      { threadId, compactWindowTokens: 196_000 },
      { threadId },
    ]);
    assert.strictEqual(
      JSON.parse(String((yield* TestConsole.logLines).at(-1))).compactWindowTokens,
      196_000,
    );
    yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "configure",
      threadId,
      "--clear-compact-window",
      "--base-dir",
      baseDir,
      "--json",
    ]).pipe(withSession);
    assert.deepStrictEqual(calls.slice(4), [{ threadId, compactWindowTokens: null }, { threadId }]);
    assert.isNull(JSON.parse(String((yield* TestConsole.logLines).at(-1))).compactWindowTokens);
    yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "configure",
      threadId,
      "--if-smart-from",
      "codex",
      "--instance",
      "codex-other",
      "--model",
      "gpt-5.5",
      "--base-dir",
      baseDir,
      "--json",
    ]).pipe(withSession);
    assert.deepStrictEqual(calls.slice(6), [
      {
        tool: "t3_thread_move_seat",
        args: {
          threadId,
          fromInstanceId: "codex",
          modelSelection: { instanceId: "codex-other", model: "gpt-5.5" },
        },
      },
      { threadId },
    ]);
    const request = {
      threadId,
      modelSelection: { instanceId: "codex-other", model: "gpt-5.5" },
      queueRecovery: {
        runId: "queued-run",
        expectedModelSelection: { instanceId: "codex", model: "gpt-5.4" },
        clientRequestId: "stable-recovery-id",
      },
    };
    yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "recover-queue",
      "--request",
      JSON.stringify(request),
      "--base-dir",
      baseDir,
      "--json",
    ]).pipe(withSession);
    assert.deepStrictEqual(calls.slice(8), [{ tool: "t3_thread_move_seat", args: request }]);
    assert.deepStrictEqual(JSON.parse(String((yield* TestConsole.logLines).at(-1))), {
      sequence: 6,
      recovery: {
        runId: "queued-run",
        messageId: "queued-message",
        modelSelection: request.modelSelection,
        replayed: true,
      },
    });
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  ),
);

it.effect("settle and unsettle organize the named thread and report its new state", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-settle-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const calls: Array<unknown> = [];
    const run = Command.runWith(threadCommand, { version: "0.0.0" });
    const toolSession = provideToolSession((tool, args) => {
      if (tool !== "t3_thread_organize") return Effect.die(`unexpected ${tool} call`);
      calls.push(args);
      return Effect.succeed({ structuredContent: { sequence: calls.length } });
    });
    yield* run(["settle", threadId, "--base-dir", baseDir]).pipe(toolSession);
    yield* run(["unsettle", threadId, "--json", "--base-dir", baseDir]).pipe(toolSession);
    assert.deepStrictEqual(calls, [
      { threadId, action: "settle" },
      { threadId, action: "unsettle" },
    ]);
    assert.deepStrictEqual((yield* TestConsole.logLines).slice(-2), [
      "Settled.",
      JSON.stringify({ threadId, settled: false }),
    ]);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  ),
);

it.effect("show counts the replacement reply even when a withdrawn draft sorts last", () =>
  Effect.gen(function* () {
    const message = { type: "assistant_message", status: "completed", text: "" };
    const items = [
      { ...message, position: 0 },
      { ...message, position: 1, status: "cancelled", text: "Partial" },
      { ...message, position: 2, text: "Recovered" },
      { ...message, position: 3, status: "cancelled" },
    ];
    const { tools } = scriptedTools({
      t3_thread_read: [{ thread: { itemCount: items.length } }, { items, hasMore: false }],
    });
    const { messages } = yield* readLatestMessages(tools, threadId, 3);
    assert.deepStrictEqual(
      messages.map((item) => item.text),
      ["", "Partial", "Recovered"],
    );
  }),
);

/** Serves t3_thread_read pages the way the server does: positions count every item, and a cursorless read is the newest page. */
const timelineTools = (types: ReadonlyArray<string>) => {
  const items = types.map((type, position) => ({ position, itemId: `item-${position}`, type }));
  const served: Array<number> = [];
  const call = ((_tool: string, input: unknown) => {
    const args = input as { readonly afterPosition?: number; readonly limit: number };
    const isMessage = (item: (typeof items)[number]) =>
      ["user_message", "assistant_message", "proposed_plan"].includes(item.type);
    if (args.afterPosition === undefined) {
      const page = items.filter(isMessage).slice(-args.limit);
      served.push(page.length);
      return Effect.succeed({
        thread: { itemCount: items.length },
        items: page,
        nextPosition: null,
        hasMore: false,
      });
    }
    // Scanning one match past the page keeps reads of huge fixtures linear.
    const matching: typeof items = [];
    for (let position = args.afterPosition + 1; position < items.length; position++) {
      const item = items[position]!;
      if (isMessage(item)) {
        matching.push(item);
        if (matching.length > args.limit) break;
      }
    }
    const page = matching.slice(0, args.limit);
    served.push(page.length);
    return Effect.succeed({
      thread: { itemCount: items.length },
      items: page,
      nextPosition: page.at(-1)?.position ?? null,
      hasMore: matching.length > page.length,
    });
  }) as ThreadTools["call"];
  const latest = (count: number) =>
    items
      .filter((item) => item.type === "user_message" || item.type === "assistant_message")
      .slice(-count)
      .map((item) => item.itemId);
  return { tools: { call } satisfies ThreadTools, served, latest };
};

const tail = (tools: number) => [...Array<string>(tools).fill("tool_call"), "assistant_message"];

it.effect("show reads the end of a long thread, not its whole history", () =>
  Effect.gen(function* () {
    const { tools, served, latest } = timelineTools([
      ...Array.from({ length: 1000 }, (_, index) =>
        index % 2 === 0 ? "user_message" : "assistant_message",
      ),
      ...Array.from({ length: 10 }, () => tail(30)).flat(),
      "proposed_plan",
    ]);

    const { messages } = yield* readLatestMessages(tools, threadId, 10);

    assert.deepStrictEqual(
      messages.map((item) => item.itemId),
      latest(10),
    );
    assert.isBelow(
      served.reduce((sum, count) => sum + count, 0),
      100,
    );
  }),
);

/**
 * Serves t3_thread_read like the server: forward pages from `afterPosition`, and with `runId`
 * that run's newest items. A server without the run filter refuses `runId` the way Effect's MCP
 * server words an unknown argument.
 */
const activityTools = (
  types: ReadonlyArray<{ readonly runId: RunId; readonly type: string }>,
  options: { readonly runFilter: boolean } = { runFilter: true },
) => {
  const items = types.map((item, position) => ({
    ...item,
    position,
    itemId: `item-${position}`,
    text: `${item.type} of ${item.runId}`,
    textTruncated: false,
  }));
  let reads = 0;
  const call = ((tool: string, input: unknown) => {
    reads++;
    const args = input as {
      readonly afterPosition?: number;
      readonly runId?: RunId;
      readonly limit: number;
    };
    if (args.runId !== undefined) {
      if (!options.runFilter) {
        return Effect.fail(
          new ThreadToolFailedError({
            tool,
            detail: `The server refused the arguments: Invalid parameters for tool 't3_thread_read': Unknown argument "runId". Accepted arguments: threadId`,
          }),
        );
      }
      const own = items.filter((item) => item.runId === args.runId);
      return Effect.succeed({
        thread: { itemCount: items.length },
        recentRuns: [],
        items: own.slice(Math.max(0, own.length - args.limit)),
        nextPosition: null,
        hasMore: false,
      });
    }
    const after = args.afterPosition ?? -1;
    const page = items.slice(after + 1, after + 1 + args.limit);
    return Effect.succeed({
      thread: { itemCount: items.length },
      recentRuns: [],
      items: page,
      nextPosition: page.at(-1)?.position ?? null,
      hasMore: (page.at(-1)?.position ?? items.length) < items.length - 1,
    });
  }) as ThreadTools["call"];
  return { tools: { call } satisfies ThreadTools, reads: () => reads };
};

it.effect("a failed run's error is read from that run alone, not the thread's history", () =>
  Effect.gen(function* () {
    const earlier = RunId.make("run-0");
    const history = Array.from({ length: 20_000 }, () => ({ runId: earlier, type: "tool_call" }));
    const thread = { threadId, status: "failed", latestRunId: runId } as const;
    const timeline = [
      ...history,
      { runId, type: "tool_call" },
      { runId, type: "error" },
      // A long turn of the earlier run sorts among this run's items.
      { runId: earlier, type: "error" },
      ...Array.from({ length: 3 }, () => ({ runId, type: "tool_call" })),
    ];

    const filtered = activityTools(timeline);
    assert.strictEqual(yield* latestRunError(filtered.tools, thread), `error of ${runId}`);
    assert.strictEqual(filtered.reads(), 1);

    const silent = activityTools([...history, { runId, type: "tool_call" }]);
    assert.isNull(yield* latestRunError(silent.tools, thread));
    assert.strictEqual(silent.reads(), 1);

    // A server without the run filter is read whole, as before.
    const older = activityTools(timeline, { runFilter: false });
    assert.strictEqual(yield* latestRunError(older.tools, thread), `error of ${runId}`);
  }),
);

it.effect("show widens back to the first item when the thread has fewer messages", () =>
  Effect.gen(function* () {
    const { tools, latest } = timelineTools([
      "user_message",
      ...Array.from({ length: 4 }, () => tail(150)).flat(),
    ]);

    const { messages } = yield* readLatestMessages(tools, threadId, 10);

    assert.deepStrictEqual(
      messages.map((item) => item.itemId),
      latest(10),
    );
    assert.lengthOf(messages, 5);
  }),
);

const git = Effect.fn("test.git")(function* (cwd: string, args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const exitCode = yield* spawner.exitCode(ChildProcess.make("git", args, { cwd }));
  assert.strictEqual(Number(exitCode), 0, `git ${args.join(" ")}`);
});

const commitAll = (cwd: string) =>
  Effect.andThen(
    git(cwd, ["add", "."]),
    git(cwd, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.test",
      "commit",
      "--quiet",
      "-m",
      "initial",
    ]),
  );

it.live("resolves a path inside a git worktree of the project's repository to that project", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-thread-worktree-" });
    const repo = path.join(root, "sample");
    const worktree = path.join(root, "worktrees", "sample", "t3-8ff64c24");
    const feature = path.join(root, "wt", "feature");
    const featureWorktree = path.join(root, "worktrees", "feature", "t3-1a2b3c4d");
    yield* fileSystem.makeDirectory(path.join(repo, "pkg"), { recursive: true });
    yield* fileSystem.writeFileString(path.join(repo, "pkg", "index.ts"), "export {};\n");
    yield* git(repo, ["init", "--quiet", "-b", "main"]);
    yield* commitAll(repo);
    yield* git(repo, ["worktree", "add", "--quiet", "-b", "t3/8ff64c24", worktree]);
    yield* git(repo, ["worktree", "add", "--quiet", "-b", "feature", feature]);
    yield* git(feature, ["worktree", "add", "--quiet", "-b", "t3/1a2b3c4d", featureWorktree]);

    const project = (id: string, workspaceRoot: string) => ({
      id: ProjectId.make(id),
      title: path.basename(workspaceRoot),
      workspaceRoot,
    });
    const sample = project("project-sample", repo);
    const featureProject = project("project-feature", feature);
    const resolveFrom = (
      projects: ReadonlyArray<ReturnType<typeof project>>,
      workingDirectory: string,
      identifier = ".",
    ) =>
      resolveProject(
        scriptedTools({ t3_project_list: [{ projects, nextCursor: null }] }).tools,
        identifier,
      ).pipe(Effect.provideService(HostProcess.WorkingDirectory, workingDirectory));

    assert.deepStrictEqual(yield* resolveFrom([sample], worktree), sample);
    assert.deepStrictEqual(yield* resolveFrom([sample], path.join(worktree, "pkg")), sample);
    assert.deepStrictEqual(yield* resolveFrom([sample], worktree, "pkg/index.ts"), sample);
    const worktreeAlias = path.join(root, "worktree-alias");
    yield* Effect.promise(() => NodeFSP.symlink(worktree, worktreeAlias, "junction"));
    assert.deepStrictEqual(
      yield* resolveFrom([sample], worktreeAlias, "pkg/not-created/yet.ts"),
      sample,
    );
    assert.deepStrictEqual(yield* resolveFrom([featureProject], featureWorktree), featureProject);
    const ambiguous = yield* Effect.flip(resolveFrom([sample, featureProject], featureWorktree));
    assert.strictEqual(ambiguous._tag, "ThreadUsageError");
    assert.include(ambiguous.message, "sample (project-sample)");
    assert.include(ambiguous.message, "feature (project-feature)");

    const aliasRoot = path.join(root, "sample-alias");
    yield* Effect.promise(() => NodeFSP.symlink(repo, aliasRoot, "junction"));
    const alias = project("project-alias", aliasRoot);
    const nested = project("project-nested", path.join(repo, "pkg"));
    assert.deepStrictEqual(
      yield* resolveFrom([sample, alias, nested], path.join(worktree, "pkg")),
      nested,
    );
    const aliased = yield* Effect.flip(resolveFrom([sample, alias], worktree));
    assert.strictEqual(aliased._tag, "ThreadUsageError");
    assert.include(aliased.message, "sample (project-sample)");
    assert.include(aliased.message, "sample-alias (project-alias)");

    const otherRoot = path.join(root, "other-alias");
    yield* Effect.promise(() => NodeFSP.symlink(repo, otherRoot, "junction"));
    const other = project("project-other", otherRoot);
    for (const file of ["pkg/index.ts", "pkg/new.ts"]) {
      const error = yield* Effect.flip(resolveFrom([alias, other], repo, file));
      assert.strictEqual(error._tag, "ThreadUsageError");
      assert.include(error.message, "sample-alias (project-alias)");
      assert.include(error.message, "other-alias (project-other)");
    }

    // A moved checkout stays listed as prunable, even once its old path exists again.
    yield* fileSystem.rename(feature, path.join(root, "moved-feature"));
    yield* fileSystem.makeDirectory(feature);
    assert.deepStrictEqual(yield* resolveFrom([sample, featureProject], featureWorktree), sample);

    // An inherited relative GIT_DIR resolves against Git's cwd, where no repository is.
    vi.stubEnv("GIT_DIR", ".git");
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
    assert.deepStrictEqual(yield* resolveFrom([sample], path.join(worktree, "pkg")), sample);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("--environment sends thread commands and their lookups to the linked environment", () =>
  Effect.gen(function* () {
    const calls: Array<{ tool: string; args: Readonly<Record<string, unknown>> }> = [];
    const local: ThreadTools = {
      call: (tool, args) => {
        calls.push({ tool, args });
        return Effect.succeed(undefined as never);
      },
    };
    const remote = withEnvironment(local, "env-laptop");
    yield* remote.call("t3_pending_request", { threadId: "t1", action: "list" }, Schema.Unknown);
    yield* remote.call("t3_thread_send", { threadId: "t1", message: "hi" }, Schema.Unknown);
    yield* remote.call("t3_thread_read", { threadId: "t1" }, Schema.Unknown);
    yield* remote.call("t3_queue", { threadId: "t1", action: "list" }, Schema.Unknown);
    yield* remote.call("t3_project_list", {}, Schema.Unknown);
    yield* remote.call("t3_feedback", { text: "x" }, Schema.Unknown);
    assert.deepStrictEqual(calls, [
      {
        tool: "t3_pending_request",
        args: { threadId: "t1", action: "list", environmentId: "env-laptop" },
      },
      {
        tool: "t3_thread_send",
        args: { threadId: "t1", message: "hi", environmentId: "env-laptop" },
      },
      { tool: "t3_thread_read", args: { threadId: "t1", environmentId: "env-laptop" } },
      { tool: "t3_queue", args: { threadId: "t1", action: "list", environmentId: "env-laptop" } },
      { tool: "t3_project_list", args: { environmentId: "env-laptop" } },
      { tool: "t3_feedback", args: { text: "x" } },
    ]);
  }),
);

const queueEntry = (position: number, text: string) => ({
  queuedRunId: `run-${position}`,
  position,
  messageId: `message-${position}`,
  queuedAt: "2026-12-11T13:51:37.000Z",
  source: "mcp",
  createdBy: "agent",
  text,
  truncated: false,
});

it.effect("show lists a thread's queued messages after the delivered ones, in queue order", () =>
  Effect.gen(function* () {
    // The queue arrives in two pages, as a long one does.
    const { tools, calls } = scriptedTools({
      t3_queue: [
        { items: [queueEntry(1, "first waiting"), queueEntry(2, "second waiting")], nextCursor: 2 },
        { items: [queueEntry(3, "third waiting")], nextCursor: null },
      ],
    });
    const delivered = {
      itemId: "item-1",
      type: "user_message",
      createdBy: "user",
      runId,
      messageId: "message-0",
      text: "already delivered",
      textTruncated: false,
    } as never;

    const messages = yield* shownMessages(tools, threadId, [delivered]);

    assert.deepStrictEqual(
      messages.map((entry) => [entry.state, entry.messageId, entry.text]),
      [
        ["delivered", "message-0", "already delivered"],
        ["queued", "message-1", "first waiting"],
        ["queued", "message-2", "second waiting"],
        ["queued", "message-3", "third waiting"],
      ],
    );
    assert.deepStrictEqual(
      messages.map((entry) => ("position" in entry ? entry.position : undefined)),
      [undefined, 1, 2, 3],
    );
    assert.deepStrictEqual(
      calls.map((entry) => entry.args),
      [
        { threadId, action: "list", cursor: 0, limit: 100 },
        { threadId, action: "list", cursor: 2, limit: 100 },
      ],
    );
  }),
);

it.effect("queue cuts each message to its first 120 characters", () =>
  Effect.gen(function* () {
    const { tools } = scriptedTools({
      t3_queue: [
        {
          items: [queueEntry(1, "x".repeat(300)), queueEntry(2, "short")],
          nextCursor: null,
        },
      ],
    });

    const items = yield* queueListing(tools, threadId);

    assert.deepStrictEqual(
      items.map((item) => [
        item.position,
        String(item.messageId),
        item.text.length,
        item.textTruncated,
      ]),
      [
        [1, "message-1", 120, true],
        [2, "message-2", 5, false],
      ],
    );
  }),
);

it.effect(
  "locateThreadFederated finds a remote thread across linked environments when absent locally",
  () =>
    Effect.gen(function* () {
      const calls: Array<{
        readonly tool: string;
        readonly args: Readonly<Record<string, unknown>>;
      }> = [];
      const tools: ThreadTools = {
        call: (tool, args, _schema) => {
          calls.push({ tool, args });
          if (tool === "t3_thread_read" && args.environmentId === undefined) {
            return Effect.fail(new ThreadToolFailedError({ tool, detail: "Thread not found." }));
          }
          if (tool === "t3_environment_links") {
            return Effect.succeed({
              environmentId: "env-hub",
              links: [
                { environmentId: "env-worker", label: "worker", access: "full-access" },
                { environmentId: "env-desktop", label: "desktop", access: "full-access" },
              ],
              notListed: "",
            } as never);
          }
          if (tool === "t3_thread_read" && args.environmentId === "env-desktop") {
            return Effect.succeed({ thread: { id: threadId }, messages: [] } as never);
          }
          return Effect.fail(new ThreadToolFailedError({ tool, detail: "Thread not found." }));
        },
      };

      const nonFederated = yield* locateThreadFederated(tools, threadId, false);
      assert.strictEqual(nonFederated.exists, false);

      const federated = yield* locateThreadFederated(tools, threadId, true);
      assert.deepStrictEqual(federated, {
        exists: true,
        threadId,
        environmentId: "env-desktop",
        label: "desktop",
        local: false,
      });
      assert.isTrue(
        calls.some(
          (call) => call.tool === "t3_thread_read" && call.args.environmentId === "env-desktop",
        ),
      );
    }),
);

it.effect(
  "send forwards --client-request-id on direct and linked paths and keeps omitted unchanged",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-send-crid-" });
      yield* persistServerRuntimeState({
        path: path.join(baseDir, "userdata", "server-runtime.json"),
        state: yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", devUrl: undefined },
          port: 3_773,
        }),
      });

      const calls: Array<{ tool: string; args: Readonly<Record<string, unknown>> }> = [];
      const session: McpToolSession = {
        call: (tool, rawArgs) => {
          const args = rawArgs as Readonly<Record<string, unknown>>;
          calls.push({ tool, args });
          if (tool === "t3_thread_read" && args.environmentId === undefined) {
            return Effect.succeed({
              isError: true,
              content: [{ type: "text", text: "Thread not found." }],
            });
          }
          if (tool === "t3_environment_links") {
            return Effect.succeed({
              structuredContent: {
                environmentId: "env-hub",
                links: [
                  {
                    environmentId: "env-laptop",
                    label: "laptop",
                    status: "reachable",
                    access: "full-access",
                    expiresAt: "2026-12-30T00:00:00.000Z",
                    lastError: null,
                  },
                ],
                notListed: "",
              },
            });
          }
          if (tool === "t3_thread_read" && args.environmentId === "env-laptop") {
            return Effect.succeed({
              structuredContent: {
                thread: {
                  threadId,
                  projectId: "project-1",
                  title: "Remote thread",
                  createdBy: "user",
                  creationSource: "web",
                  status: "idle",
                  latestRunId: null,
                  lastErrorClass: null,
                  usageLimitResetAt: null,
                  activeRunId: null,
                  providerInstanceId: "codex",
                  model: "gpt-5.4",
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  linkedPullRequest: null,
                  titleRegeneration: null,
                  branch: null,
                  worktreePath: null,
                  parentThreadId: null,
                  relationshipToParent: null,
                  runCount: 0,
                  itemCount: 0,
                  pendingRequestCount: 0,
                  archived: false,
                  settled: false,
                  settledAt: null,
                  snoozed: false,
                  snoozedUntil: null,
                  createdAt: "2026-12-29T00:00:00.000Z",
                  updatedAt: "2026-12-29T00:00:00.000Z",
                },
                recentRuns: [],
                items: [],
                nextPosition: null,
                hasMore: false,
              },
            });
          }
          if (tool !== "t3_thread_send") return Effect.die(`unexpected ${tool} call`);
          return Effect.succeed({
            structuredContent: {
              threadId,
              messageId: "message-alert",
              runId: "run-alert",
              status: "queued",
              delivery: "queued",
              queuePosition: 1,
              queueLength: 1,
            },
          });
        },
      };
      const withSession = Effect.provideService(ThreadToolSessionConnector, () =>
        Effect.succeed(session),
      );

      const runSend = (...extra: ReadonlyArray<string>) =>
        Command.runWith(threadCommand, { version: "0.0.0" })([
          "send",
          threadId,
          "Alert body",
          "--base-dir",
          baseDir,
          ...extra,
        ]).pipe(withSession);

      yield* runSend();
      assert.deepStrictEqual(calls.at(-1), {
        tool: "t3_thread_send",
        args: { threadId, message: "Alert body", mode: "queue" },
      });

      yield* runSend("--client-request-id", "cg-alert-direct-1");
      assert.deepStrictEqual(calls.at(-1), {
        tool: "t3_thread_send",
        args: {
          threadId,
          message: "Alert body",
          mode: "queue",
          clientRequestId: "cg-alert-direct-1",
        },
      });

      yield* runSend("--environment", "env-laptop", "--client-request-id", "cg-alert-env-1");
      assert.deepStrictEqual(calls.at(-1), {
        tool: "t3_thread_send",
        args: {
          threadId,
          message: "Alert body",
          mode: "queue",
          clientRequestId: "cg-alert-env-1",
          environmentId: "env-laptop",
        },
      });

      yield* runSend("--federated", "--client-request-id", "cg-alert-fed-1");
      assert.deepStrictEqual(calls.at(-1), {
        tool: "t3_thread_send",
        args: {
          threadId,
          message: "Alert body",
          mode: "queue",
          clientRequestId: "cg-alert-fed-1",
          environmentId: "env-laptop",
        },
      });

      const beforeInvalid = calls.length;
      const invalidError = yield* Effect.flip(runSend("--client-request-id", "   "));
      assert.strictEqual(invalidError._tag, "ThreadUsageError");
      assert.strictEqual(calls.length, beforeInvalid);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          NetService.layer,
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
        ),
      ),
    ),
);

it.effect(
  "send --client-request-id returns the same receipt on lost-response retry after restart and keeps distinct or omitted keys separate",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-send-restart-" });
      const baseDir = path.join(root, "base");
      const dbPath = path.join(root, "state.sqlite");
      yield* fs.makeDirectory(baseDir, { recursive: true });
      yield* persistServerRuntimeState({
        path: path.join(baseDir, "userdata", "server-runtime.json"),
        state: yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", devUrl: undefined },
          port: 3_773,
        }),
      });

      const envId = EnvironmentId.make("env-local");
      const projectId = ProjectId.make("project:cli-send-restart");
      const targetThreadId = ThreadId.make("thread:cli-send-restart");
      const scope: McpInvocationScope = {
        environmentId: envId,
        requestNamespace: "client:t3-thread-cli-session",
        thread: undefined,
        client: {
          sessionId: "t3-thread-cli-session",
          label: "t3 thread cli",
          access: "full-access",
        },
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      const codexInstanceId = ProviderInstanceId.make("codex");
      const providers = ProviderRegistryMock.layer([
        {
          instanceId: codexInstanceId,
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          installed: true,
          version: "test",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "1970-01-01T00:00:00.000Z",
          models: [{ slug: "gpt-5.4", name: "gpt-5.4", isCustom: false, capabilities: null }],
          slashCommands: [],
          skills: [],
        },
      ]);

      const makeServerLayer = () => {
        const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId: codexInstanceId,
          driver: ProviderDriverKind.make("codex"),
          model: "gpt-5.4",
          cwd: root,
          capabilities: CodexProviderCapabilities,
          turns: [],
        });
        const baseLayer = McpToolkitSupport.makeMcpTestBaseLayer({
          baseDir,
          databaseLayer: SqlitePersistence.layerFromPath(dbPath).pipe(
            Layer.provide(NodeServices.layer),
          ),
          adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([adapter]),
          providerRegistry: providers,
        });
        return OrchestratorMcpService.layer.pipe(
          Layer.provideMerge(baseLayer),
          Layer.provideMerge(providers),
        );
      };

      const runAgainstServer = (options: {
        readonly args: ReadonlyArray<string>;
        readonly dropResponse?: boolean;
        readonly capturedReceipts?: Array<{ readonly messageId: string; readonly runId: string }>;
      }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const session: McpToolSession = {
              call: (tool, rawArgs) =>
                Effect.gen(function* () {
                  if (tool !== "t3_thread_send") return yield* Effect.die(`unexpected ${tool}`);
                  const receipt = yield* service
                    .sendToThread(scope, rawArgs as never)
                    .pipe(
                      Effect.mapError((error) => new AcpMcpBridgeError({ message: error.message })),
                    );
                  options.capturedReceipts?.push({
                    messageId: receipt.messageId,
                    runId: receipt.runId,
                  });
                  if (options.dropResponse === true) {
                    return yield* new AcpMcpBridgeError({
                      message: "Simulated dropped response after commit.",
                    });
                  }
                  return { structuredContent: receipt };
                }),
            };
            const withSession = Effect.provideService(ThreadToolSessionConnector, () =>
              Effect.succeed(session),
            );
            yield* Command.runWith(threadCommand, { version: "0.0.0" })([
              "send",
              targetThreadId,
              ...options.args,
              "--base-dir",
              baseDir,
              "--json",
            ]).pipe(withSession);
          }).pipe(Effect.provide(makeServerLayer())),
        );

      // Seed thread in SQLite before first server boot finishes.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("cmd:create-thread"),
            projectId,
            threadId: targetThreadId,
            title: "Alert Target",
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: root,
          });
        }).pipe(Effect.provide(makeServerLayer())),
      );

      // 1. First send commits on server, then transport drops the response.
      const lostReceipts: Array<{ readonly messageId: string; readonly runId: string }> = [];
      const lostError = yield* Effect.flip(
        runAgainstServer({
          args: ["Durable alert 1", "--client-request-id", "cg-alert-restart-1"],
          dropResponse: true,
          capturedReceipts: lostReceipts,
        }),
      );
      assert.strictEqual(lostError._tag, "ThreadServerUnreachableError");
      assert.strictEqual(lostReceipts.length, 1);

      // 2. Fresh server instance on the same SQLite DB: retry with the same key returns the same receipt.
      yield* runAgainstServer({
        args: ["Durable alert 1", "--client-request-id", "cg-alert-restart-1"],
      });
      const retried = JSON.parse(String((yield* TestConsole.logLines).at(-1))) as {
        readonly messageId: string;
        readonly runId: string;
      };
      assert.strictEqual(retried.messageId, lostReceipts[0]?.messageId);
      assert.strictEqual(retried.runId, lostReceipts[0]?.runId);

      // 3. Distinct key produces a distinct receipt.
      yield* runAgainstServer({
        args: ["Durable alert 1", "--client-request-id", "cg-alert-restart-2"],
      });
      const distinct = JSON.parse(String((yield* TestConsole.logLines).at(-1))) as {
        readonly messageId: string;
        readonly runId: string;
      };
      assert.notStrictEqual(distinct.messageId, retried.messageId);
      assert.notStrictEqual(distinct.runId, retried.runId);

      // 4. Omitted --client-request-id stays distinct on every call.
      yield* runAgainstServer({ args: ["Durable alert 1"] });
      const omitted = JSON.parse(String((yield* TestConsole.logLines).at(-1))) as {
        readonly messageId: string;
        readonly runId: string;
      };
      assert.notStrictEqual(omitted.messageId, distinct.messageId);
      assert.notStrictEqual(omitted.runId, distinct.runId);

      // Verify exactly 3 user messages were stored (lost+retry deduped to 1, plus distinct and omitted).
      const storedCount = yield* Effect.scoped(
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const projection = yield* orchestrator.getThreadProjection(targetThreadId);
          return projection.messages.filter((m) => m.role === "user").length;
        }).pipe(Effect.provide(makeServerLayer())),
      );
      assert.strictEqual(storedCount, 3);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          NetService.layer,
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
        ),
      ),
    ),
);
