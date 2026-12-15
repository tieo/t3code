import { expect, it } from "@effect/vitest";
import { MessageId, type OrchestrationV2ThreadProjection, RunId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { queueEntry } from "./handlers.ts";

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
