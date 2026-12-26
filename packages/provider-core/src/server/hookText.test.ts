import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";

import { hookEventOf, hookTextDigest, hookTextFields } from "./hookText.ts";

const record = {
  provider: "codex",
  hookEvent: "turn_end",
  hookCommand: "/etc/hooks/stop",
  injectedBy: "provider",
  text: "run the check",
} as const;

it.effect("records size and digest, and the text only when asked to", () =>
  Effect.gen(function* () {
    const bare = yield* hookTextFields(record);
    const { text, ...described } = record;
    assert.deepStrictEqual(bare, { ...described, ...hookTextDigest(text) });
    assert.isFalse("hookText" in bare);
    const kept = yield* hookTextFields(record).pipe(
      Effect.provide(
        ConfigProvider.layer(ConfigProvider.fromUnknown({ T3CODE_RECORD_HOOK_TEXT: "true" })),
      ),
    );
    assert.strictEqual(kept.hookText, record.text);
  }),
);

it("hashes the UTF-8 bytes and names provider hook events", () => {
  assert.deepStrictEqual(hookTextDigest("a"), {
    textBytes: 1,
    textSha256: "ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb",
  });
  assert.deepStrictEqual(
    [
      "SessionStart",
      "userPromptSubmit",
      "pre_tool_use",
      "PostToolUse",
      "Stop",
      "SubagentStart",
      "x",
    ].map(hookEventOf),
    [
      "session_start",
      "user_prompt",
      "pre_tool",
      "post_tool",
      "turn_end",
      "subagent_start",
      "other",
    ],
  );
});
