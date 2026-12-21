import { assert, it } from "@effect/vitest";

import { piToolCallCheck } from "./toolCallCheck.ts";

const thread = { threadId: "t1", provider: "pi", sessionId: "s1", cwd: "/repo" };

it("maps Pi's bash to Claude's Bash so the command guards read it", () => {
  const check = piToolCallCheck(
    { toolName: "bash", toolCallId: "c1", input: { command: "rm -rf *" } },
    thread,
  );
  assert.strictEqual(check.tool_name, "Bash");
  assert.deepStrictEqual(check.tool_input, { command: "rm -rf *" });
  assert.strictEqual(check.tool_use_id, "c1");
  assert.strictEqual(check.session_id, "s1");
});

it("maps every replacement of a multi edit into the new text the edit guards read", () => {
  const check = piToolCallCheck(
    {
      toolName: "edit",
      input: {
        path: "/repo/a.md",
        edits: [
          { oldText: "a", newText: "b" },
          { oldText: "c", newText: "d" },
        ],
      },
    },
    thread,
  );
  assert.strictEqual(check.tool_name, "Edit");
  assert.deepInclude(check.tool_input as object, { file_path: "/repo/a.md", new_string: "b\nd" });
});

it("identifies Pi on a custom instance without guessing a named agent's model", () => {
  const input = { agent: "main-reviewer", async: false, task: "Reply with the word ready." };
  const check = piToolCallCheck(
    { toolName: "subagent", input },
    { ...thread, provider: "custom-review" },
  );
  assert.strictEqual(check.driver, "pi");
  assert.strictEqual(check.provider, "custom-review");
  assert.strictEqual(check.tool_name, "subagent");
  assert.deepStrictEqual(check.tool_input, input);
});

it("keeps Pi's own name for a tool Claude has no counterpart for", () => {
  const check = piToolCallCheck({ toolName: "grep", input: { pattern: "x" } }, thread);
  assert.strictEqual(check.tool_name, "grep");
  assert.deepStrictEqual(check.tool_input, { pattern: "x" });
});
