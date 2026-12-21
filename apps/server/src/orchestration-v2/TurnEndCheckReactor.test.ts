// oxlint-disable effecttsgo/node-builtin-import -- The test writes a real hook script to run.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId, ProviderInstanceId } from "@t3tools/contracts";
import { hookTextDigest } from "@t3tools/provider-core/server/hookText";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { ProviderAdapterRegistryV2 } from "./ProviderAdapterRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ProcessRunner } from "../processRunner.ts";
import { HookTextRecorder, type HookTextEntry } from "./HookTextRecorder.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";

import {
  checkDepth,
  firstSighting,
  hookLabel,
  hookRefusal,
  lastUserMessage,
  mcpToolOf,
  parseHooks,
  pushDepth,
  assistantTextsOf,
  toolCallsOf,
  toolCallsWithin,
  turnCheckOf,
  turnReply,
  TurnEndCheckReactor,
  layer as turnEndCheckLayer,
} from "./TurnEndCheckReactor.ts";

it("counts consecutive pushes from the starting message id", () => {
  assert.strictEqual(pushDepth(undefined), 0);
  assert.strictEqual(pushDepth("message:user:abc"), 0);
  assert.strictEqual(pushDepth("message:turn-end-check:1:thread:run"), 1);
  assert.strictEqual(pushDepth("message:turn-end-check:2:thread:run"), 2);
  // An id without a readable depth is treated as the last allowed push, so it never loops.
  assert.strictEqual(pushDepth("message:turn-end-check:thread:run"), 3);
});

it("reads a Stop hook's block decision and ignores anything else", () => {
  assert.strictEqual(hookRefusal(""), null);
  assert.strictEqual(hookRefusal("not json"), null);
  assert.strictEqual(hookRefusal('{"decision":"approve"}'), null);
  assert.strictEqual(hookRefusal('{"decision":"block","reason":"  "}'), null);
  assert.strictEqual(
    hookRefusal('{"decision":"block","reason":"Run the check first."}\n'),
    "Run the check first.",
  );
});

it("reads hook commands as a colon separated list of absolute paths", () => {
  assert.deepStrictEqual(parseHooks("/nix/store/a-calques:/nix/store/b-claim"), [
    "/nix/store/a-calques",
    "/nix/store/b-claim",
  ]);
  assert.deepStrictEqual(parseHooks(""), []);
  assert.strictEqual(parseHooks("calques:/nix/store/b-claim"), null);
});

it("names each hook with its build and reads the checks back from a push id", () => {
  assert.strictEqual(
    hookLabel("/nix/store/0123456789abcdefghijklmnopqrstuv-t3-turn-end-calques"),
    "calques@01234567",
  );
  assert.strictEqual(
    hookLabel("/nix/store/0123456789abcdefghijklmnopqrstuv-t3-turn-end-calques/bin/run"),
    "calques@01234567",
  );
  assert.strictEqual(hookLabel("/usr/local/bin/my-check"), "my-check");
  assert.deepStrictEqual(
    turnCheckOf("message:turn-end-check:1:c=announced-work+calques@01234567:mcp:t:run:r"),
    { depth: 1, checks: ["announced-work", "calques@01234567"] },
  );
  assert.deepStrictEqual(turnCheckOf("message:turn-end-check:2:mcp:t:run:r"), {
    depth: 2,
    checks: [],
  });
  assert.isNull(turnCheckOf("message:user:1"));
  assert.strictEqual(pushDepth("message:turn-end-check:2:c=calques@0123:t:r"), 2);
});

it("hands MCP tool calls to the hooks in every provider's naming", () => {
  assert.deepStrictEqual(mcpToolOf("mcp__t3-code__t3_thread_send"), {
    server: "t3-code",
    tool: "t3_thread_send",
  });
  assert.deepStrictEqual(mcpToolOf("mcp.t3-code.open_item_create"), {
    server: "t3-code",
    tool: "open_item_create",
  });
  assert.deepStrictEqual(mcpToolOf("t3-code.open_item_list"), {
    server: "t3-code",
    tool: "open_item_list",
  });
  assert.strictEqual(mcpToolOf("Read"), null);
  const calls = toolCallsOf([
    {
      type: "dynamic_tool",
      toolName: "mcp__t3-code__t3_thread_send",
      input: { threadId: "t", message: "order it again" },
    },
    { type: "dynamic_tool", toolName: "Read", input: {} },
  ] as unknown as Parameters<typeof toolCallsOf>[0]);
  assert.deepStrictEqual(calls, [
    {
      type: "mcp_tool_call",
      server: "t3-code",
      tool: "t3_thread_send",
      input: '{"threadId":"t","message":"order it again"}',
    },
  ]);
});

it("hands an edit's added and removed text to the hooks from strings or a diff", () => {
  const calls = toolCallsOf([
    { type: "file_change", fileName: "a.ts", oldStr: "old", newStr: "fetch(url)" },
    {
      type: "file_change",
      fileName: "b.ts",
      diffStr:
        "--- a/b.ts\n+++ b/b.ts\n@@ -1,2 +1,2 @@\n--- old note\n-gone\n+++i;\n+await post()\n same",
    },
  ] as unknown as Parameters<typeof toolCallsOf>[0]);
  assert.deepStrictEqual(calls, [
    { type: "file_change", file: "a.ts", added: "fetch(url)", removed: "old" },
    {
      type: "file_change",
      file: "b.ts",
      added: "++i;\nawait post()",
      removed: "-- old note\ngone",
    },
  ]);
});

it("keeps the newest assistant texts when the turn's texts pass the hook input limit", () => {
  const texts = assistantTextsOf(["plan ".repeat(5_000), "middle", "done"]);
  assert.strictEqual(texts.at(-1), "done");
  assert.strictEqual(texts.at(-2), "middle");
  assert.strictEqual(texts.join("").length, 20_000);
});

it("keeps the newest tool calls within the hook input's total budget", () => {
  const edits = Array.from({ length: 200 }, (_, index) => ({
    type: "file_change",
    fileName: `f${index}.ts`,
    oldStr: "x".repeat(20_000),
    newStr: "y".repeat(20_000),
  }));
  const calls = toolCallsOf(edits as unknown as Parameters<typeof toolCallsOf>[0]);
  const { kept, omitted } = toolCallsWithin(calls, 200_000);
  assert.ok(JSON.stringify(kept).length <= 200_000);
  assert.deepStrictEqual(kept.at(-1), calls.at(-1));
  assert.strictEqual(kept.length + omitted, 200);
});

it("checks a run once when its completion is announced again with its checkpoint", () => {
  const first = firstSighting(2);
  assert.deepStrictEqual([first("run:a"), first("run:a"), first("run:b")], [true, false, true]);
  // Past the limit the oldest id is forgotten, so memory stays bounded.
  assert.deepStrictEqual([first("run:c"), first("run:a"), first("run:c")], [true, true, false]);
});

const runItems = (items: ReadonlyArray<Record<string, unknown>>) =>
  items.map((item, ordinal) => ({ ordinal, ...item })) as unknown as Parameters<
    typeof turnReply
  >[0];
const message = (id: string, text: string, streaming = false) => ({ id, text, streaming });

it("checks a turn that ends after a user message without a written reply", () => {
  const opened = { type: "user_message", inputIntent: "turn_start", createdBy: "user", text: "go" };
  const steer = { type: "user_message", inputIntent: "steer", createdBy: "user", text: "and?" };
  const reply = (messageId: string) => ({ type: "assistant_message", messageId, text: "" });
  // No assistant message at all, or only whitespace after the last user message: the hooks run with "".
  assert.strictEqual(turnReply(runItems([opened]), []), "");
  assert.strictEqual(turnReply(runItems([opened, reply("a")]), [message("a", "\n")]), "");
  // A reply before the steer does not answer it.
  assert.strictEqual(
    turnReply(runItems([opened, reply("a"), steer, reply("b")]), [
      message("a", "Done."),
      message("b", "\n"),
    ]),
    "",
  );
  assert.strictEqual(
    turnReply(runItems([opened, reply("a"), steer, reply("b"), reply("c")]), [
      message("a", "Done."),
      message("b", "Here it is."),
      message("c", " "),
    ]),
    "Here it is.",
  );
  // A compaction turn writes no reply on purpose.
  assert.isNull(turnReply(runItems([{ ...opened, text: "/compact" }]), []));
});

it("checks a steered turn like a fresh user turn", () => {
  const pushed = "message:turn-end-check:1:c=calques@0123:t:r";
  const steer = { type: "user_message", inputIntent: "steer", createdBy: "user", text: "and?" };
  assert.strictEqual(checkDepth(pushed, runItems([])), 1);
  assert.strictEqual(checkDepth(pushed, runItems([steer])), 0);
  assert.strictEqual(
    checkDepth(pushed, runItems([{ ...steer, inputIntent: "promoted_queued_to_steer" }])),
    0,
  );
  // Only a person's steer starts the count over, so pushes stay bounded.
  assert.strictEqual(checkDepth(pushed, runItems([{ ...steer, createdBy: "agent" }])), 1);
  // Hooks judge the steer, the newest message the turn has to answer.
  assert.strictEqual(lastUserMessage(runItems([steer]))?.text, "and?");
});

// Two providers end a turn; each one's refusing hook text is recorded with its event, size and digest.
it.effect("records the text a turn end hook puts in front of each provider", () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-turn-end-"));
  const hook = NodePath.join(dir, "t3-turn-end-claims");
  NodeFS.writeFileSync(hook, "#!/bin/sh\n");
  const reason = "Verify before you claim it works: ünïcode.";
  const targets: unknown[] = [];
  const dispatched: Array<unknown> = [];
  const recorded: Array<HookTextEntry> = [];
  const completed = (provider: string, thread: string) => ({
    type: "run.updated" as const,
    threadId: thread,
    payload: {
      id: `run-${thread}`,
      status: "completed",
      userMessageId: `message-${thread}`,
      providerInstanceId: provider,
    },
  });
  const promise = "Next I’ll verify how to silence it specifically on MC61 during automated tests";
  const next =
    "Next is connecting actual l3code installations and reloads to that history, then verifying rollback against real installed files.";
  const ending = (thread: string) =>
    thread === "t-receipt"
      ? "The test passed, including pending and completed history entries. " + next
      : thread === "t-promise"
        ? promise
        : thread === "t-wait"
          ? "Next I’ll verify the build when the bench is ready."
          : "Done.";
  const records = (provider: string, thread: string) => ({
    thread: {
      id: thread,
      providerInstanceId: provider,
      projectId: thread,
      runtimeMode: "full-access",
      worktreePath: dir,
      archivedAt: null,
      deletedAt: null,
      lineage: { type: "root", parentThreadId: null },
    },
    runs: [],
    messages: [
      {
        id: "answer",
        text: ending(thread),
        streaming: false,
        createdBy: "user",
        role: "assistant",
      },
    ],
    turnItems: [
      {
        ordinal: 0,
        type: "user_message",
        inputIntent: "turn_start",
        createdBy: thread === "t-receipt" ? "agent" : "user",
        text: thread === "t-receipt" ? "Hardware check finished." : "go",
      },
      { ordinal: 1, type: "assistant_message", messageId: "answer", text: ending(thread) },
    ],
  });
  const layers = Layer.mergeAll(
    Layer.succeed(Orchestrator.OrchestratorV2, {
      dispatch: (command: unknown) => Effect.sync(() => void dispatched.push(command)),
      streamDomainEvents: Stream.empty,
    } as never),
    Layer.succeed(ProjectionStore.ProjectionStoreV2, {
      getThreadRecords: (thread: string) =>
        Effect.succeed(records(thread === "t-claude" ? "claudeAgent" : "codex", thread)),
    } as never),
    Layer.succeed(ProjectStore.ProjectStoreV2, { get: () => Effect.succeedNone } as never),
    ServerSettings.layerTest({
      projectSettingsOverrides: {
        [ProjectId.make("t-claude")]: {
          providerInstances: { [ProviderInstanceId.make("reader")]: { enabled: false } },
        },
        [ProjectId.make("t-codex")]: {
          providerInstances: { [ProviderInstanceId.make("reader")]: { enabled: true } },
        },
      },
    }),
    Layer.succeed(ProviderAdapterRegistryV2, { list: () => Effect.succeed(["reader"]) } as never),
    Layer.succeed(ProviderRegistry, {
      getProviders: Effect.sync(() => [
        {
          instanceId: "reader",
          driver: "codex",
          enabled: true,
          installed: true,
          status: "ready",
          auth: { status: "authenticated" },
          models: [{ slug: "gpt-6-luna" }],
          usageLimits: {
            checkedAt: new Date(0).toISOString(),
            windows: [
              {
                id: "weekly",
                kind: "weekly",
                label: "Weekly",
                usedPercent: 20,
                resetsAt: new Date(86400000).toISOString(),
              },
            ],
          },
        },
      ]),
    } as never),
    Layer.succeed(ProcessRunner, {
      run: ({ stdin }: { stdin: string }) => {
        targets.push(JSON.parse(stdin).approved_reader?.target?.providerInstanceId ?? null);
        return Effect.succeed({
          code: 0,
          timedOut: false,
          stdout:
            JSON.parse(stdin).last_assistant_message === "Done."
              ? JSON.stringify({ decision: "block", reason })
              : "",
          stderr: "",
        });
      },
    } as never),
    Layer.succeed(HookTextRecorder, {
      record: (entry) => Effect.sync(() => void recorded.push(entry)),
    }),
  );
  return Effect.gen(function* () {
    const reactor = yield* TurnEndCheckReactor;
    yield* reactor.handle(completed("claudeAgent", "t-claude") as never);
    yield* reactor.handle(completed("codex", "t-codex") as never);
    assert.strictEqual(dispatched.length, 2);
    assert.deepStrictEqual(targets, [null, "reader"]);
    assert.deepStrictEqual(
      recorded.map((entry) => [
        entry.threadId,
        entry.provider,
        entry.hookEvent,
        entry.hookCommand,
        entry.injectedBy,
        entry.text,
        hookTextDigest(entry.text),
      ]),
      ["claude", "codex"].map((name) => [
        `t-${name}`,
        name === "claude" ? "claudeAgent" : "codex",
        "turn_end",
        hook,
        "t3",
        reason,
        hookTextDigest(reason),
      ]),
    );
    assert.isTrue(
      recorded.every(
        (entry) => entry.userMessageId?.startsWith("message:turn-end-check:1:") === true,
      ),
    );

    // A passing external hook leaves continuation to the built-in check.
    const event = completed("codex", "t-promise");
    yield* reactor.handle(event as never);
    yield* reactor.handle(event as never);
    yield* reactor.handle(completed("codex", "t-wait") as never);
    assert.strictEqual(dispatched.length, 3);
    const continuation = dispatched[2] as { threadId: string; messageId: string; text: string };
    assert.strictEqual(continuation.threadId, "t-promise");
    assert.include(continuation.messageId, "c=announced-work:");
    assert.include(continuation.text, promise);
    const receipt = completed("codex", "t-receipt");
    yield* reactor.handle(receipt as never);
    yield* reactor.handle(receipt as never);
    assert.strictEqual(dispatched.length, 4);
    assert.include((dispatched[3] as { text: string }).text, next);
    assert.strictEqual(recorded.length, 2);
  }).pipe(
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true }))),
    Effect.provide(
      turnEndCheckLayer.pipe(
        Layer.provide(layers),
        Layer.provide(NodeServices.layer),
        Layer.provide(
          ConfigProvider.layer(ConfigProvider.fromUnknown({ T3CODE_TURN_END_HOOKS: hook })),
        ),
      ),
    ),
  );
});

it("passes only completed filing receipts to Stop hooks without surrounding command output", () => {
  const receipt = "filed case: /state/incidents/case.json";
  const command = {
    type: "command_execution" as const,
    status: "completed",
    input: "bug-report case.json",
    output: ["private line", receipt, "private tail"].join("\n"),
  };
  const calls = toolCallsOf([
    command,
    { ...command, status: "failed" },
    { ...command, exitCode: 1 },
    { ...command, input: "echo bug-report " + receipt },
    { ...command, input: "cat log" },
    { ...command, output: "filed case: /state/incidents/other.json" },
  ] as unknown as Parameters<typeof toolCallsOf>[0]);
  const plain = { type: command.type, command: command.input };
  assert.deepStrictEqual(calls, [
    { ...plain, filing_receipt: receipt },
    plain,
    plain,
    { ...plain, command: "echo bug-report " + receipt },
    { ...plain, command: "cat log" },
    plain,
  ]);
});
