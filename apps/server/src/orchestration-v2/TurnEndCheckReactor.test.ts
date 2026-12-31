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
import { sidebarTendingRevision } from "./SidebarTending.ts";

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

it.effect("checks a decision left in prose after deferred settlement", () => {
  const supportAsk = [
    "I settled this thread with the remaining blocker named below.",
    "**Exact remaining blocker, yours:** whether to approve the prorated refund.",
    "The case window closes 28 Dec, so it is now past.",
    "Say the word if you want a late approval pursued anyway; the Stay Seated thread owns that decision from here.",
  ].join("\n\n");
  const currentDecision = "Or did you have something different in mind?";
  const corrected =
    "**No refund approval is pending.** The specialist refused the refund, superseding the bot’s offer.";
  const fixtures = new Map<
    string,
    {
      readonly reply: string;
      readonly card?: "current" | "earlier";
      readonly human?: boolean;
      readonly newerRun?: boolean;
    }
  >([
    ["support", { reply: supportAsk }],
    ["viable", { reply: currentDecision, human: true }],
    ["card", { reply: currentDecision, human: true, card: "current" }],
    ["earlier-card", { reply: currentDecision, human: true, card: "earlier" }],
    [
      "routine-relay",
      { reply: "Which parser should I work on, and in which project or path is it?" },
    ],
    ["superseded", { reply: corrected }],
    ["superseded-run", { reply: supportAsk, newerRun: true }],
    ["quoted-decision", { reply: "> **Exact remaining blocker, yours:** whether to approve." }],
    ["routine", { reply: "the support-history repair was verified live on the server." }],
  ]);
  const dispatched: Array<{ readonly text: string; readonly threadId: string }> = [];
  const services = Layer.mergeAll(
    Layer.succeed(Orchestrator.OrchestratorV2, {
      dispatch: (command: (typeof dispatched)[number]) =>
        Effect.sync(() => void dispatched.push(command)),
    } as never),
    Layer.succeed(ProjectionStore.ProjectionStoreV2, {
      getThreadRecords: (thread: string) => {
        const fixture = fixtures.get(thread)!;
        return Effect.succeed({
          thread: {
            id: thread,
            archivedAt: null,
            deletedAt: null,
            lineage: { type: "root", parentThreadId: null },
          },
          runs: [
            { id: `run-${thread}`, status: "completed", ordinal: 1 },
            ...(fixture.newerRun ? [{ id: "newer", status: "completed", ordinal: 2 }] : []),
          ],
          messages: [message("answer", fixture.reply)],
          runtimeRequests: fixture.card === "earlier" ? [{ kind: "user_input" }] : [],
          turnItems: runItems([
            { type: "user_message", createdBy: fixture.human ? "user" : "agent", text: "go" },
            ...(fixture.card === "current"
              ? [{ type: "user_input_request", questions: [{}] }]
              : []),
            { type: "assistant_message", messageId: "answer", text: fixture.reply },
          ]),
        });
      },
    } as never),
    Layer.succeed(ProjectStore.ProjectStoreV2, {} as never),
    Layer.succeed(ProcessRunner, {} as never),
    Layer.succeed(HookTextRecorder, {} as never),
  );
  return Effect.gen(function* () {
    const reactor = yield* TurnEndCheckReactor;
    for (const threadId of fixtures.keys()) {
      yield* reactor.handle({
        type: "run.updated",
        threadId,
        payload: { id: `run-${threadId}`, status: "completed", userMessageId: "start", ordinal: 1 },
      } as never);
    }
    assert.deepStrictEqual(
      dispatched.map(({ threadId }) => threadId),
      ["support", "viable"],
    );
    assert.include(dispatched[0]!.text, "Verify that the decision is still open");
    assert.include(dispatched[0]!.text, "ask_decision");
  }).pipe(
    Effect.provide(
      turnEndCheckLayer.pipe(
        Layer.provide(services),
        Layer.provide(NodeServices.layer),
        Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
      ),
    ),
  );
});

it("matches a current accepted wake before consuming the producer revision", () => {
  const owner = ThreadId.make("thread:tending-owner");
  const revision = "3c02b36164a04895f62d420b02cad0542363cf1282ff0334601797ea6e529ea7";
  const actionable = { threadId: "thread:actionable", owner, disposition: "tend" };
  const ignored = [
    { ...actionable, threadId: "thread:unread", unread: true },
    { ...actionable, threadId: "thread:other-owner", owner: "thread:other" },
    { ...actionable, threadId: "thread:card", disposition: "card" },
    { ...actionable, threadId: "thread:running", disposition: "active-work" },
    { ...actionable, threadId: "thread:wake", disposition: "external-wait" },
  ];
  const run = { id: "run:tend", messageIds: ["message:tend"] };
  const clientRequestId = `sidebar-tend:${owner}:${revision}`;
  const receipt = { revision, clientRequestId, runId: run.id, messageId: "message:tend" };
  const register = {
    sidebarCases: [actionable, ...ignored],
    sidebarRevisions: { [owner]: revision },
    sidebarUnreadHosts: ["offline-worker"],
    sidebarWakeReceipts: { [owner]: receipt },
  };

  assert.deepStrictEqual(sidebarTendingRevision(register, owner, run), {
    revision,
    unreadHosts: ["offline-worker"],
  });
  assert.isNull(sidebarTendingRevision({ ...register, sidebarCases: ignored }, owner, run));
  assert.isNull(
    sidebarTendingRevision(register, owner, { id: "run:ordinary", messageIds: ["message:other"] }),
  );
  assert.isNull(
    sidebarTendingRevision(
      { ...register, sidebarRevisions: { [owner]: "0".repeat(64) } },
      owner,
      run,
    ),
  );
  assert.strictEqual(
    sidebarTendingRevision(
      { ...register, sidebarWakeReceipts: { [owner]: { ...receipt, messageId: null } } },
      owner,
      run,
    )?.revision,
    revision,
  );

  const reserved = {
    ...register,
    sidebarWakeReceipts: { [owner]: { ...receipt, messageId: null, runId: null } },
  };
  const markedInput = {
    messageId: `message:mcp:client%3Alocal:thread-send:${encodeURIComponent(clientRequestId)}`,
    creationSource: "mcp",
    text: `Orchestrator wake\n${clientRequestId}`,
  };
  assert.strictEqual(
    sidebarTendingRevision(reserved, owner, { ...run, inputs: [markedInput] })?.revision,
    revision,
  );
  assert.isNull(
    sidebarTendingRevision(reserved, owner, {
      ...run,
      inputs: [{ ...markedInput, messageId: "message:mcp:client:thread-send:elsewhere" }],
    }),
  );
});

// state:agent.session=idle,queued
it.effect("continues only the accepted sidebar wake with Doner disabled", () => {
  const owner = ThreadId.make("thread:tending-owner");
  const revision = "a".repeat(64);
  const wakeMessage = "message:tending-wake";
  const revisionState = {
    sidebarCases: [{ owner, disposition: "tend" }],
    sidebarRevisions: { [owner]: revision },
    sidebarUnreadHosts: ["offline-worker"],
    sidebarWakeReceipts: {
      [owner]: {
        revision,
        clientRequestId: `sidebar-tend:${owner}:${revision}`,
        runId: "run:tend",
        messageId: wakeMessage,
      },
    },
  };
  const continuations = new Map<string, { readonly messageId: string; readonly text: string }>();
  let steerByHuman = false;
  let successorQueued = false;
  const layers = Layer.mergeAll(
    Layer.succeed(Orchestrator.OrchestratorV2, {
      dispatch: (command: {
        readonly commandId: string;
        readonly messageId: string;
        readonly text: string;
      }) => Effect.sync(() => void continuations.set(command.commandId, command)),
    } as never),
    Layer.succeed(ProjectionStore.ProjectionStoreV2, {
      getThreadRecords: () =>
        Effect.succeed({
          thread: {
            id: owner,
            archivedAt: null,
            deletedAt: null,
            lineage: { type: "root", parentThreadId: null },
          },
          runs: successorQueued ? [{ status: "queued" }] : [],
          messages: [{ id: "answer", text: "Done.", streaming: false }],
          turnItems: runItems([
            ...(steerByHuman
              ? [{ type: "user_message", createdBy: "user", inputIntent: "steer", text: "Stop." }]
              : []),
            { type: "assistant_message", messageId: "answer", text: "Done." },
          ]),
        }),
    } as never),
    Layer.succeed(ProjectStore.ProjectStoreV2, {} as never),
    Layer.succeed(ProcessRunner, {} as never),
    Layer.succeed(HookTextRecorder, {} as never),
  );
  return Effect.gen(function* () {
    const dir = yield* Effect.acquireRelease(
      Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-sidebar-wake-"))),
      (path) => Effect.sync(() => NodeFS.rmSync(path, { force: true, recursive: true })),
    );
    const register = NodePath.join(dir, "wake-state.json");
    NodeFS.writeFileSync(register, JSON.stringify(revisionState));
    const reactor = yield* TurnEndCheckReactor.pipe(
      Effect.provide(
        turnEndCheckLayer.pipe(
          Layer.provide(layers),
          Layer.provide(NodeServices.layer),
          Layer.provide(
            ConfigProvider.layer(
              ConfigProvider.fromUnknown({
                T3CODE_SIDEBAR_WAKE_STATE: register,
                T3CODE_SIDEBAR_TENDING_OWNER: owner,
              }),
            ),
          ),
        ),
      ),
    );
    const finish = (id: string, userMessageId: string) =>
      reactor.handle({
        type: "run.updated",
        threadId: owner,
        payload: { id, userMessageId, status: "completed" },
      } as never);

    yield* finish("run:ordinary", "message:ordinary");
    steerByHuman = true;
    yield* finish("run:stopped", wakeMessage);
    steerByHuman = false;
    successorQueued = true;
    yield* finish("run:has-successor", wakeMessage);
    successorQueued = false;
    assert.strictEqual(continuations.size, 0);
    yield* finish("run:tend", wakeMessage);
    yield* finish("run:second-delivery", wakeMessage);
    const continuation = continuations.values().next().value;
    assert.strictEqual(continuations.size, 1);
    assert.include(continuation?.text ?? "", "Unread hosts: offline-worker.");
    assert.strictEqual(pushDepth(continuation?.messageId), 1);
  }).pipe(Effect.scoped);
});
