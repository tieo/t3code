// oxlint-disable effecttsgo/node-builtin-import -- The test writes a real hook script to run.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { hookTextDigest } from "@t3tools/provider-core/server/hookText";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Stream from "effect/Stream";

import { ProcessRunner, type ProcessRunInput } from "../processRunner.ts";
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
  const dispatched: Array<{ readonly text: string }> = [];
  const recorded: Array<HookTextEntry> = [];
  const hookInputs: string[] = [];
  const warnings: Array<unknown> = [];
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
  // state:svc.data=current,missing-field
  const waiterThreads = new Set(["t-waiter-missing", "t-waiter-pending"]);
  const reply = (thread: string) =>
    waiterThreads.has(thread)
      ? "A waiter will wake me when the scan finishes. Next steps once the scan lands: join and verify."
      : "Done.";
  const records = (provider: string, thread: string) => ({
    thread: {
      id: thread,
      providerInstanceId: provider,
      projectId: "project",
      worktreePath: dir,
      archivedAt: null,
      deletedAt: null,
      lineage: { type: "root", parentThreadId: null },
      attentionDeclaration:
        thread === "t-claude"
          ? { runId: "run-t-claude", vote: "nothing", summary: "Private summary" }
          : thread === "t-codex"
            ? { runId: "run-previous", vote: "nothing" }
            : undefined,
    },
    runs: [],
    messages: [
      { id: "answer", text: reply(thread), streaming: false, createdBy: "user", role: "assistant" },
    ],
    turnItems: [
      {
        ordinal: 0,
        type: "user_message",
        inputIntent: "turn_start",
        createdBy: "user",
        text: "go",
      },
      ...(waiterThreads.has(thread)
        ? [
            {
              ordinal: 1,
              type: "command_execution",
              input: "ssh worker 'setsid -f systemd-run --user --unit=scan-resume --collect scan'",
            },
          ]
        : []),
      { ordinal: 2, type: "assistant_message", messageId: "answer", text: reply(thread) },
    ],
  });
  const layers = Layer.mergeAll(
    Layer.succeed(Orchestrator.OrchestratorV2, {
      dispatch: (command: {
        readonly commandId: string;
        readonly threadId: string;
        readonly text: string;
      }) =>
        command.threadId === "t-moving"
          ? Effect.fail(
              new Orchestrator.OrchestratorThreadMovedError({
                commandId: CommandId.make(command.commandId),
                threadId: ThreadId.make(command.threadId),
                label: "elsewhere",
                state: "departing",
              }),
            )
          : command.threadId === "t-broken"
            ? Effect.die("dispatch broke")
            : Effect.sync(() => void dispatched.push(command)),
      streamDomainEvents: Stream.empty,
    } as never),
    Layer.succeed(ProjectionStore.ProjectionStoreV2, {
      getThreadRecords: (thread: string) =>
        Effect.succeed(records(thread === "t-claude" ? "claudeAgent" : "codex", thread)),
      getThreadJobHolds: (thread: string) =>
        Effect.succeed(thread === "t-waiter-pending" ? [{ wake: "pending" }] : []),
    } as never),
    Layer.succeed(ProjectStore.ProjectStoreV2, { get: () => Effect.succeedNone } as never),
    Layer.succeed(ProcessRunner, {
      run: ({ stdin }: ProcessRunInput) =>
        Effect.sync(() => {
          if (stdin !== undefined) hookInputs.push(stdin);
          return {
            code: 0,
            timedOut: false,
            stdout: stdin?.includes('"thread_id":"t-waiter-')
              ? ""
              : JSON.stringify({ decision: "block", reason }),
            stderr: "",
          };
        }),
    } as never),
    Layer.succeed(HookTextRecorder, {
      record: (entry) => Effect.sync(() => void recorded.push(entry)),
    }),
  );
  return Effect.gen(function* () {
    const reactor = yield* TurnEndCheckReactor;
    yield* reactor.handle(completed("claudeAgent", "t-claude") as never);
    yield* reactor.handle(completed("codex", "t-codex") as never);
    assert.include(hookInputs[0]!, '"run_id":"run-t-claude"');
    assert.include(
      hookInputs[0]!,
      '"attention_declaration":{"runId":"run-t-claude","vote":"nothing"}',
    );
    assert.notInclude(hookInputs[0]!, "Private summary");
    assert.include(hookInputs[1]!, '"run_id":"run-t-codex"');
    assert.notInclude(hookInputs[1]!, '"attention_declaration"');
    // A moving thread takes no push and that is no fault; any other refusal is still one.
    yield* reactor.handle(completed("codex", "t-moving") as never);
    assert.deepStrictEqual(warnings, []);
    yield* reactor.handle(completed("codex", "t-broken") as never);
    assert.deepStrictEqual(warnings, [["turn end check failed"]]);
    yield* reactor.handle(completed("codex", "t-waiter-missing") as never);
    yield* reactor.handle(completed("codex", "t-waiter-pending") as never);
    yield* reactor.handle(completed("codex", "t-waiter-missing") as never);
    assert.strictEqual(dispatched.length, 3);
    assert.include(dispatched[2]!.text, "register a waiter with t3_job_start");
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
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        turnEndCheckLayer.pipe(
          Layer.provide(layers),
          Layer.provide(NodeServices.layer),
          Layer.provide(
            ConfigProvider.layer(ConfigProvider.fromUnknown({ T3CODE_TURN_END_HOOKS: hook })),
          ),
        ),
        Logger.layer(
          [
            Logger.make((options) => {
              if (options.logLevel === "Warn") {
                warnings.push([options.message].flat().slice(0, 1));
              }
            }),
          ],
          { mergeWithExisting: false },
        ),
      ),
    ),
  );
});

it.effect("dispatches the end-of-reply attention marker as a declaration", () => {
  const replies: Record<string, string> = {
    "t-marker":
      'The report is ready.\n::t3-attention{"vote":"result","summary":"The report is ready to inspect.","parkOnJobId":"t3job-0123456789ab"}',
    "t-invalid": 'The report is ready.\n::t3-attention{"vote":"result"}',
    "t-badjson": "The report is ready.\n::t3-attention{not json}",
    "t-plain": "The report is ready.",
  };
  const dispatched: Array<Record<string, unknown>> = [];
  const warnings: Array<unknown> = [];
  const records = (thread: string) => ({
    thread: {
      id: thread,
      providerInstanceId: "claudeAgent",
      projectId: "project",
      worktreePath: undefined,
      archivedAt: null,
      deletedAt: null,
      lineage: { type: "root", parentThreadId: null },
      attentionDeclaration: undefined,
    },
    runs: [],
    messages: [{ id: "answer", text: replies[thread], streaming: false, role: "assistant" }],
    turnItems: [
      {
        ordinal: 0,
        type: "user_message",
        inputIntent: "turn_start",
        createdBy: "user",
        text: "go",
      },
      { ordinal: 1, type: "assistant_message", messageId: "answer", text: replies[thread] },
    ],
  });
  const layers = Layer.mergeAll(
    Layer.succeed(Orchestrator.OrchestratorV2, {
      dispatch: (command: Record<string, unknown>) =>
        Effect.sync(() => void dispatched.push(command)),
      streamDomainEvents: Stream.empty,
    } as never),
    Layer.succeed(ProjectionStore.ProjectionStoreV2, {
      getThreadRecords: (thread: string) => Effect.succeed(records(thread)),
      getThreadJobHolds: () => Effect.succeed([]),
    } as never),
    Layer.succeed(ProjectStore.ProjectStoreV2, { get: () => Effect.succeedNone } as never),
    Layer.succeed(ProcessRunner, {
      run: () => Effect.succeed({ code: 0, timedOut: false, stdout: "", stderr: "" }),
    } as never),
    Layer.succeed(HookTextRecorder, { record: () => Effect.void }),
    NodeServices.layer,
  );
  const completed = (thread: string) => ({
    type: "run.updated" as const,
    threadId: thread,
    payload: {
      id: `run-${thread}`,
      status: "completed",
      userMessageId: `message-${thread}`,
      providerInstanceId: "claudeAgent",
    },
  });
  return Effect.gen(function* () {
    const reactor = yield* TurnEndCheckReactor;
    for (const thread of Object.keys(replies)) {
      yield* reactor.handle(completed(thread) as never);
    }
    assert.deepStrictEqual(warnings, [
      ["attention marker carries no usable declaration"],
      ["attention marker carries no usable declaration"],
    ]);
    const byThread = (thread: string) =>
      dispatched.filter((command) => command.threadId === thread);
    assert.deepStrictEqual(byThread("t-marker"), [
      {
        type: "thread.metadata.update",
        commandId: "server:attention-marker:run-t-marker",
        threadId: "t-marker",
        attentionDeclarationAfterCompletion: true,
        attentionDeclaration: {
          runId: "run-t-marker",
          vote: "result",
          summary: "The report is ready to inspect.",
          parkOnJobId: "t3job-0123456789ab",
        },
      },
    ]);
    // A marker that carries no usable declaration still strips, with no declaration attached.
    assert.deepStrictEqual(
      byThread("t-invalid").map((command) => [
        command.attentionDeclarationAfterCompletion,
        command.attentionDeclaration,
      ]),
      [[true, undefined]],
    );
    assert.deepStrictEqual(
      byThread("t-badjson").map((command) => [
        command.attentionDeclarationAfterCompletion,
        command.attentionDeclaration,
      ]),
      [[true, undefined]],
    );
    assert.deepStrictEqual(byThread("t-plain"), []);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        turnEndCheckLayer.pipe(Layer.provide(layers)),
        Logger.layer(
          [
            Logger.make((options) => {
              if (options.logLevel === "Warn") {
                warnings.push([options.message].flat().slice(0, 1));
              }
            }),
          ],
          { mergeWithExisting: false },
        ),
      ),
    ),
  );
});
