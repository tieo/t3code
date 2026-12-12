import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AuthSessionId, type WorkflowRun } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";
import { vi } from "vite-plus/test";

import * as McpBridge from "../mcp/AcpMcpStdioBridge.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import { workflowCommand } from "./workflow.ts";

/** The label of each MCP session the CLI opened, in order. */
const sessionLabels: Array<string> = [];

vi.mock("../auth/EnvironmentAuth.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auth/EnvironmentAuth.ts")>();
  const { ServerSecretStore } = await import("../auth/ServerSecretStore.ts");
  // Nothing kept, so every command issues a session.
  const noKeptSession = Layer.mock(ServerSecretStore)({
    get: () => Effect.succeedNone,
    set: () => Effect.void,
    create: () => Effect.void,
  });
  return {
    ...actual,
    layerRuntime: Layer.mock(actual.EnvironmentAuth)({
      issueMcpClientSession: (input) =>
        Effect.map(
          DateTime.now,
          (expiresAt) => (
            sessionLabels.push(input.label),
            {
              sessionId: AuthSessionId.make("test-session"),
              token: "synthetic-token",
              expiresAt,
            }
          ),
        ),
      revokeSession: () => Effect.succeed(true),
    }).pipe(Layer.merge(noKeptSession)),
  };
});

const makeRun = (status: WorkflowRun["status"]): WorkflowRun => ({
  runId: "run-1",
  workflow: "review",
  version: 1,
  title: "review pr-1",
  status,
  detail: null,
  result: null,
  pauses: 0,
  retired: false,
  resumesAt: null,
  parentRunId: null,
  parentStep: null,
  startedAt: "2026-11-20T00:00:00.000Z",
  updatedAt: "2026-11-20T00:00:00.000Z",
  endedAt: ["running", "waiting", "paused"].includes(status) ? null : "2026-11-20T00:00:00.000Z",
});

/** Runs `t3 workflow <args>` against a live-looking server whose t3_workflow is `call`. */
const runCli = (
  args: ReadonlyArray<string>,
  call: McpBridge.McpToolSession["call"] = () => Effect.die("no tool call expected"),
  env: NodeJS.ProcessEnv = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-workflow-cli-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const calls: Array<Readonly<Record<string, unknown>>> = [];
    using _session = vi.spyOn(McpBridge, "mcpToolSession").mockReturnValue(
      Effect.succeed({
        call: (tool, input) => {
          calls.push(input);
          return call(tool, input);
        },
      }),
    );
    const error = yield* Command.runWith(workflowCommand, { version: "0.0.0" })([
      ...args,
      "--base-dir",
      baseDir,
    ]).pipe(
      Effect.flip,
      Effect.orElseSucceed(() => undefined),
    );
    return {
      error,
      calls,
      errors: yield* TestConsole.errorLines,
      sessions: _session.mock.calls.map(([options]) => options),
    };
  }).pipe(
    Effect.scoped,
    // Not this process's own: a test run inside an agent's thread would answer as that thread.
    Effect.provideService(HostProcess.Environment, env),
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  );

/** Answers each action with the run in `status`, as the server does. */
const serving =
  (status: WorkflowRun["status"]): McpBridge.McpToolSession["call"] =>
  () =>
    Effect.succeed({ structuredContent: { run: makeRun(status), steps: [] } });

it.effect("cancel sends --reason, and steers nothing when the run cannot take it", () =>
  Effect.gen(function* () {
    const cancelled = yield* runCli(
      ["cancel", "run-1", "--reason", "superseded"],
      serving("running"),
    );
    assert.deepStrictEqual(cancelled.calls.at(-1), {
      action: "cancel",
      runId: "run-1",
      reason: "superseded",
    });

    for (const [command, status, said] of [
      ["cancel", "completed", "Run run-1 is completed; nothing to cancel."],
      ["resume", "waiting", "Run run-1 is waiting; nothing to resume."],
      ["resume", "cancelled", "Run run-1 is cancelled; nothing to resume."],
    ] as const) {
      const { error, calls, errors } = yield* runCli([command, "run-1"], serving(status));
      assert.isUndefined(error, command);
      assert.deepStrictEqual(
        calls.map((input) => input.action),
        ["read"],
      );
      assert.include(errors, said);
    }
  }),
);

it.effect("list pages with --limit and --before, and says on stderr when more runs follow", () =>
  Effect.gen(function* () {
    const page =
      (more: boolean): McpBridge.McpToolSession["call"] =>
      () =>
        Effect.succeed({ structuredContent: { runs: [makeRun("completed")], more } });
    // Stderr is kept across calls in a test, so the quiet last page goes first.
    const last = yield* runCli(["list", "--limit", "1", "--before", "run-0"], page(false));
    assert.isUndefined(last.error);
    assert.deepStrictEqual(last.calls, [{ action: "list", limit: 1, before: "run-0" }]);
    assert.deepStrictEqual(last.errors, []);

    const first = yield* runCli(["list", "--limit", "1"], page(true));
    assert.deepStrictEqual(first.calls, [{ action: "list", limit: 1 }]);
    assert.include(first.errors, "More runs follow: pass --before run-1 for the next page.");
  }),
);

it.effect("signal answers as the calling thread on the one session it keeps for signals", () =>
  Effect.gen(function* () {
    sessionLabels.length = 0;
    const answer = (title: string) =>
      runCli(
        ["signal", '{"choice":"Merge"}', "--run", "run-1", "--wait", "merge"],
        (tool) =>
          Effect.succeed({
            structuredContent:
              tool === "t3_thread_read" ? { thread: { title } } : { delivery: "delivered" },
          }),
        { T3CODE_THREAD_ID: "thread-1" },
      );
    const first = yield* answer("Review pr-1");
    const second = yield* answer("Fix flaky test");
    assert.isUndefined(first.error);
    assert.isUndefined(second.error);

    // A session per title would write a row, and keep a file, for every thread that answers.
    assert.deepStrictEqual(
      new Set(sessionLabels),
      new Set(["t3 thread cli", "t3 workflow signal"]),
    );
    assert.deepStrictEqual(
      [first, second].map(({ sessions }) => sessions.at(-1)?.headers),
      [{ "t3-client-label": "Review%20pr-1" }, { "t3-client-label": "Fix%20flaky%20test" }],
    );
  }),
);
