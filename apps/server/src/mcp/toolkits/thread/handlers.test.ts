import { expect, it } from "@effect/vitest";
import { MessageId, type OrchestrationV2ThreadProjection, RunId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { normalizeAnswerKeys, queueEntry, queueListWithinBudget } from "./handlers.ts";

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

it("queueListWithinBudget bounds a large queue page and pages the rest by cursor", () => {
  const entries = Array.from({ length: 60 }, (_, index) => ({
    queuedRunId: RunId.make(`run-${index}`),
    position: index + 1,
    text: "x".repeat(1_000),
    truncated: false,
  }));
  const seen: Array<number> = [];
  let cursor = 0;
  while (cursor < entries.length) {
    const page = queueListWithinBudget(entries.slice(cursor, cursor + 100), 20_000);
    expect(page.items.length).toBeGreaterThan(0);
    expect(
      Buffer.byteLength(JSON.stringify({ items: page.items, nextCursor: cursor })),
    ).toBeLessThanOrEqual(20_000);
    seen.push(...page.items.map((entry) => entry.position));
    cursor += page.consumed;
  }
  expect(seen).toEqual(entries.map((entry) => entry.position));
});

it("queueListWithinBudget always keeps the first entry and counts missing ones as consumed", () => {
  const first = { text: "x".repeat(1_000) };
  const second = { text: "y".repeat(1_000) };
  expect(queueListWithinBudget([first, second], 64)).toEqual({ items: [first], consumed: 1 });
  expect(queueListWithinBudget([undefined, first, second], 20_000)).toEqual({
    items: [first, second],
    consumed: 3,
  });
  expect(queueListWithinBudget([], 20_000)).toEqual({ items: [], consumed: 0 });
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
