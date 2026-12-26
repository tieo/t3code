// oxlint-disable effecttsgo/node-builtin-import -- The test writes a real guard script to run.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import type { ToolCallCheck } from "@t3tools/provider-core/server/ToolCallPolicy";
import { ToolCallPolicy as ToolCallPolicyTag } from "@t3tools/provider-core/server/ToolCallPolicy";

import { hookTextDigest } from "@t3tools/provider-core/server/hookText";

import { HookTextRecorder, type HookTextEntry } from "./HookTextRecorder.ts";
import * as ToolCallPolicy from "./ToolCallPolicy.ts";

const recorded: Array<HookTextEntry> = [];
const layerRecorder = Layer.succeed(HookTextRecorder, {
  record: (entry) => Effect.sync(() => void recorded.push(entry)),
});

// A guard in the line protocol: refuses `rm -rf /`, never answers `sleep`, exits on `exit`,
// marks `slow` as received in its directory and refuses it after 300 ms. Every refusal names the
// guard's version.
const guardSource = (version: string) => `#!/usr/bin/env node
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const req = JSON.parse(line);
  const command = String(req.tool_input?.command ?? "");
  if (command === "exit") process.exit(3);
  if (command === "sleep") return;
  const deny = (why) => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: why } });
  const answer = (output) => process.stdout.write(JSON.stringify({ id: req.id, output }) + "\\n");
  if (command === "slow") {
    require("node:fs").writeFileSync(require("node:path").join(__dirname, "slow-received"), "");
    return setTimeout(() => answer(deny("slow${version}")), 300);
  }
  answer(command === "rm -rf /" ? deny("no rm of / (" + req.thread_id + ")${version}") : null);
});
`;

const writeGuard = (dir: string, name: string, version: string) => {
  const file = NodePath.join(dir, name);
  NodeFS.writeFileSync(file, guardSource(version), { mode: 0o755 });
  return file;
};

const guardPath = () =>
  writeGuard(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-guard-")), "guard.cjs", "");

const fileAppears = (file: string) =>
  Effect.callback<void>((resume) => {
    const watcher = NodeFS.watch(NodePath.dirname(file), () => {
      if (NodeFS.existsSync(file)) resume(Effect.void);
    });
    if (NodeFS.existsSync(file)) resume(Effect.void);
    return Effect.sync(() => watcher.close());
  });

const call = (command: string): ToolCallCheck => ({
  thread_id: "thread-1",
  provider: "claudeAgent",
  session_id: "s",
  cwd: "/tmp",
  tool_name: "Bash",
  tool_input: { command },
});

const withGuards = (value: string, events?: string) =>
  ToolCallPolicy.layer.pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          T3CODE_PRE_TOOL_GUARDS: value,
          ...(events === undefined ? {} : { T3CODE_PRE_TOOL_GUARD_EVENTS: events }),
        }),
      ),
    ),
    Layer.provide(NodeServices.layer),
    Layer.provide(layerRecorder),
  );

it.effect("a guard's deny reaches the caller with its reason; other calls run", () =>
  Effect.gen(function* () {
    const policy = yield* ToolCallPolicyTag;
    assert.deepStrictEqual(yield* policy.check(call("ls")), { allow: true });
    assert.deepStrictEqual(yield* policy.check(call("rm -rf /")), {
      allow: false,
      reason: "no rm of / (thread-1)",
    });
  }).pipe(Effect.provide(withGuards(guardPath()))),
);

// Live clock: the hung call is let through by the real 2 s timeout.
it.live(
  "a guard that dies or hangs lets the call through, is restarted and reported once per change",
  () => {
    const guard = guardPath();
    const events = NodePath.join(NodePath.dirname(guard), "events.jsonl");
    return Effect.gen(function* () {
      const policy = yield* ToolCallPolicyTag;
      assert.deepStrictEqual(yield* policy.check(call("exit")), { allow: true });
      assert.deepStrictEqual(yield* policy.check(call("sleep")), { allow: true });
      assert.isFalse((yield* policy.check(call("rm -rf /"))).allow);
      const lines = NodeFS.readFileSync(events, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.deepStrictEqual(
        lines.map((line) => [line.state, line.provider, line.why]),
        [
          ["failed", "claudeAgent", "ended before answering"],
          ["recovered", "claudeAgent", "answers again"],
        ],
      );
    }).pipe(Effect.provide(withGuards(guard, events)));
  },
);

// Live clock: the old guard's slow answer arrives after the swap.
it.live(
  "a guard path whose link moves to a new build is respawned, the old one finishes its checks, and a dangling link keeps the running guard",
  () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-guard-"));
    const v1 = writeGuard(dir, "v1.cjs", " v1");
    const v2 = writeGuard(dir, "v2.cjs", " v2");
    const link = NodePath.join(dir, "guard");
    NodeFS.symlinkSync(v1, link);
    return Effect.gen(function* () {
      const policy = yield* ToolCallPolicyTag;
      const slow = yield* Effect.forkChild(policy.check(call("slow")));
      yield* fileAppears(NodePath.join(dir, "slow-received"));
      NodeFS.symlinkSync(v2, `${link}.next`);
      NodeFS.renameSync(`${link}.next`, link);
      assert.deepStrictEqual(yield* policy.check(call("rm -rf /")), {
        allow: false,
        reason: "no rm of / (thread-1) v2",
      });
      assert.deepStrictEqual(yield* Fiber.join(slow), { allow: false, reason: "slow v1" });
      NodeFS.symlinkSync(NodePath.join(dir, "missing.cjs"), `${link}.next`);
      NodeFS.renameSync(`${link}.next`, link);
      assert.deepStrictEqual(yield* policy.check(call("rm -rf /")), {
        allow: false,
        reason: "no rm of / (thread-1) v2",
      });
    }).pipe(Effect.provide(withGuards(link)));
  },
);

it.effect("no guards configured: every call runs", () =>
  Effect.gen(function* () {
    const policy = yield* ToolCallPolicyTag;
    assert.isFalse(policy.enabled);
    assert.deepStrictEqual(yield* policy.check(call("rm -rf /")), { allow: true });
  }).pipe(Effect.provide(withGuards(""))),
);

it("reads Claude Code's deny and the older block decision", () => {
  assert.strictEqual(
    ToolCallPolicy.guardDenial({
      hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: " why " },
    }),
    "why",
  );
  assert.strictEqual(ToolCallPolicy.guardDenial({ decision: "block", reason: "r" }), "r");
  assert.isNull(
    ToolCallPolicy.guardDenial({ hookSpecificOutput: { permissionDecision: "allow" } }),
  );
  assert.isNull(ToolCallPolicy.guardDenial(null));
  assert.isNull(ToolCallPolicy.parseGuards("relative:/abs"));
});

it.effect("a guard's deny is recorded once per provider with its event, size and digest", () =>
  Effect.gen(function* () {
    recorded.length = 0;
    const policy = yield* ToolCallPolicyTag;
    yield* policy.check(call("ls"));
    yield* policy.check({
      ...call("rm -rf /"),
      thread_id: "thread-claude",
      provider: "claudeAgent",
    });
    yield* policy.check({ ...call("rm -rf /"), thread_id: "thread-pi", provider: "pi" });
    const text = (thread: string) => `no rm of / (${thread})`;
    assert.deepStrictEqual(
      recorded.map(({ threadId, provider, hookEvent, injectedBy, text: sent }) => ({
        threadId,
        provider,
        hookEvent,
        injectedBy,
        ...hookTextDigest(sent),
      })),
      ["claude", "pi"].map((name) => ({
        threadId: `thread-${name}`,
        provider: name === "claude" ? "claudeAgent" : "pi",
        hookEvent: "pre_tool",
        injectedBy: "t3",
        ...hookTextDigest(text(`thread-${name}`)),
      })),
    );
    assert.isTrue(recorded.every((entry) => entry.hookCommand?.endsWith("guard.cjs") === true));
    assert.strictEqual(hookTextDigest("héllo").textBytes, 6);
  }).pipe(Effect.provide(withGuards(guardPath()))),
);
