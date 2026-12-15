import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";

import { Provider, Story, Thread } from "../Story.ts";

describe("Spec: Turn Lifecycle, Runtime Requests & Provider Switch", () => {
  const story = Story.make({
    name: "turn-lifecycle",
    providers: {
      codex: { driver: "codex" },
      claude: { driver: "claudeAgent" },
    },
  });
  const { codex, claude } = story.providers;

  it.effect("completes a turn with an approval request round-trip", () => {
    const t1 = Thread.ref("approval-round-trip");
    return story(
      Story.runningTurn(t1, "run tests"),

      // Provider asks for command approval.
      Story.emit(Provider.approvalRequest(t1, { id: "req-1" })),
      Story.projection(t1, (p) => {
        assert.equal(p.runtimeRequests.length, 1);
        assert.equal(p.runtimeRequests[0]?.status, "pending");
      }),

      // User approves; server delivers the decision to the provider.
      Story.when(Thread.respond(t1, "req-1", { decision: "accept" })),
      Story.call(Provider.respondToRuntimeRequest, { threadId: t1, decision: "accept" }),
      Story.succeed(Provider.respondToRuntimeRequest),

      // Provider streams the reply and completes the turn.
      Story.emit(Provider.assistantMessage(t1, "All tests passed.")),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed"]),
      Story.projection(t1, (p) => {
        assert.equal(p.runtimeRequests[0]?.status, "resolved");
        assert.equal(p.messages.find((m) => m.role === "assistant")?.text, "All tests passed.");
      }),
    );
  });

  it.effect("adds the workspace role only to the assistant's provider prompt", () => {
    const assistant = Thread.ref("thread:workspace-assistant:1");
    const regular = Thread.ref("ordinary");
    const prompt = "What needs me?";
    return story(
      Story.when(Thread.create(assistant)),
      Story.when(Thread.send(assistant, prompt)),
      Story.turnStarts(assistant, /<workspace_assistant[\s\S]*What needs me\?$/),
      Story.projection(assistant, (p) => {
        assert.equal(p.messages.find((m) => m.role === "user")?.text, prompt);
      }),
      Story.emit(Provider.turnCompleted(assistant)),
      Story.when(Thread.create(regular)),
      Story.when(Thread.send(regular, prompt)),
      Story.turnStarts(regular, /^(?![\s\S]*<workspace_assistant)[\s\S]*What needs me\?$/),
      Story.projection(regular, (p) => {
        assert.equal(p.messages.find((m) => m.role === "user")?.text, prompt);
      }),
      Story.emit(Provider.turnCompleted(regular)),
    );
  });

  it.effect("routes the next turn to the new provider after provider.switch", () => {
    const t1 = Thread.ref("provider-switch");
    const claudeModel = {
      instanceId: ProviderInstanceId.make("claude"),
      model: "claude-sonnet-4-6",
    };
    return story(
      Story.runningTurn(t1, "start on codex"),
      Story.emit(Provider.assistantMessage(t1, "Codex reply")),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed"]),

      // Switch thread to Claude: old Codex thread unloads, then the next turn routes to Claude.
      Story.when(Thread.switchProvider(t1, claudeModel)),
      Story.when(Thread.send(t1, "continue on claude")),
      Story.call(codex.unloadThread, { threadId: t1 }),
      Story.succeed(codex.unloadThread),

      // Specifically assert Claude (and NOT Codex) receives the new turn with handoff context.
      Story.turnStarts(t1, /continue on claude/, { provider: claude, model: "claude-sonnet-4-6" }),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed", "completed"]),
    );
  });
});
