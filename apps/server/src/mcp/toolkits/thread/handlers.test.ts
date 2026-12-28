import { expect, it } from "@effect/vitest";
import { MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";

import { normalizeAnswerKeys, queueEntry, validateAttentionDeclaration } from "./handlers.ts";
import * as DateTime from "effect/DateTime";

it("validateAttentionDeclaration requires standalone summaries for input and result votes", () => {
  expect(validateAttentionDeclaration({ vote: "nothing", hasPendingUserInputCard: false })).toEqual(
    { ok: true },
  );
  expect(
    validateAttentionDeclaration({
      vote: "nothing",
      summary: "ignored",
      hasPendingUserInputCard: false,
    }),
  ).toEqual({ ok: true });
  expect(validateAttentionDeclaration({ vote: "input", hasPendingUserInputCard: false }).ok).toBe(
    false,
  );
  expect(
    validateAttentionDeclaration({ vote: "input", summary: "   ", hasPendingUserInputCard: false })
      .ok,
  ).toBe(false);
  expect(validateAttentionDeclaration({ vote: "input", hasPendingUserInputCard: true })).toEqual({
    ok: true,
  });
  expect(
    validateAttentionDeclaration({
      vote: "input",
      summary: "  Choose A, B, or C\nfor redacting old keys.  ",
      hasPendingUserInputCard: false,
    }),
  ).toEqual({ ok: true, summary: "Choose A, B, or C for redacting old keys." });
  expect(validateAttentionDeclaration({ vote: "result", hasPendingUserInputCard: false }).ok).toBe(
    false,
  );
  expect(
    validateAttentionDeclaration({
      vote: "result",
      summary: "The laptop is now on generation 382 and verified.",
      hasPendingUserInputCard: false,
    }),
  ).toEqual({ ok: true, summary: "The laptop is now on generation 382 and verified." });
  expect(
    validateAttentionDeclaration({
      vote: "result",
      summary: "x".repeat(401),
      hasPendingUserInputCard: false,
    }).ok,
  ).toBe(false);
});

it("queueEntry cuts queued text at a whole grapheme", () => {
  const runId = RunId.make("run-1");
  const entry = (text: string, held = false) =>
    queueEntry(
      {
        runs: [
          {
            id: runId,
            status: "queued",
            requestedAt: DateTime.makeUnsafe(0),
            userMessageId: MessageId.make("message-1"),
            ...(held ? { queueHeld: true, queueHoldReason: "restart" } : {}),
          },
        ],
        messages: [{ id: MessageId.make("message-1"), text }],
      } as unknown as Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
      runId,
      1000,
      1,
    );

  expect(entry(`${"a".repeat(999)}🇺🇸`)).toMatchObject({ text: "a".repeat(999), truncated: true });
  expect(entry(`${"a".repeat(999)}ကါ`)).toMatchObject({ text: "a".repeat(999), truncated: true });
  expect(entry("a".repeat(1000))).toMatchObject({ text: "a".repeat(1000), truncated: false });
  expect(entry("Hold this until recovery", true)).toMatchObject({
    position: 1,
    queueHeld: true,
    queueHoldReason: "restart",
  });
});

it("normalizeAnswerKeys unwraps a quoted key only when it uniquely matches a question id", () => {
  expect(normalizeAnswerKeys({ '"0"': "Allow" }, new Set(["0"]))).toEqual({ "0": "Allow" });

  const withQuotes = 'Should I update "fs_backend.py"?';
  expect(
    normalizeAnswerKeys({ [JSON.stringify(withQuotes)]: "Yes" }, new Set([withQuotes])),
  ).toEqual({ [withQuotes]: "Yes" });
  expect(normalizeAnswerKeys({ [`"${withQuotes}"`]: "Yes" }, new Set([withQuotes]))).toEqual({
    [withQuotes]: "Yes",
  });

  for (const [answers, ids] of [
    [{ '"0"': "Literal" }, ['"0"']],
    [{ "0": "Direct", '"0"': "Quoted" }, ["0"]],
    [{ '"a\\"b"': "First", '"a"b"': "Second" }, ['a"b']],
    [{ '"99"': "Unknown" }, ["0"]],
  ] as const) {
    expect(normalizeAnswerKeys(answers, new Set(ids))).toBe(answers);
  }
});
