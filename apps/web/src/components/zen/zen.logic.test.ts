import {
  MessageId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { readLatestTurn, readOptionLabel } from "./zen.logic";

describe("readOptionLabel", () => {
  it.each([
    ["Wait for the reset", { label: "Wait for the reset", recommended: false, certainty: null }],
    [
      "Wait for the reset (Recommended)",
      { label: "Wait for the reset", recommended: true, certainty: null },
    ],
    ["Run our own (Recommended, 80 %)", { label: "Run our own", recommended: true, certainty: 80 }],
    ["Schulte (empfohlen, 65%)", { label: "Schulte", recommended: true, certainty: 65 }],
    ["Keep it (Recommended, 140 %)", { label: "Keep it", recommended: true, certainty: null }],
    [
      "Use the (Recommended) one",
      { label: "Use the (Recommended) one", recommended: false, certainty: null },
    ],
  ])("%s", (label, expected) => {
    expect(readOptionLabel(label)).toEqual(expected);
  });
});

describe("readLatestTurn", () => {
  const threadId = ThreadId.make("zen-thread");
  const at = (second: number) =>
    DateTime.makeUnsafe(new Date(Date.UTC(2026, 11, 7, 9, 0, second)).toISOString());
  const project = (
    item: OrchestrationV2TurnItem,
    position: number,
  ): OrchestrationV2ProjectedTurnItem => ({
    position,
    visibility: "local",
    sourceThreadId: threadId,
    sourceItemId: item.id,
    item,
  });
  const base = (id: string, ordinal: number) => ({
    id: TurnItemId.make(id),
    threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed" as const,
    title: null,
    startedAt: at(ordinal),
    completedAt: at(ordinal),
    updatedAt: at(ordinal),
  });
  const prompt = (id: string, ordinal: number, createdBy: "user" | "agent") => ({
    ...base(id, ordinal),
    type: "user_message" as const,
    messageId: MessageId.make(id),
    text: `Prompt ${id}`,
    attachments: [],
    inputIntent: "turn_start" as const,
    createdBy,
    creationSource: createdBy === "user" ? ("web" as const) : ("server" as const),
  });
  const answer = (id: string, ordinal: number) => ({
    ...base(id, ordinal),
    type: "assistant_message" as const,
    messageId: MessageId.make(id),
    text: `Answer ${id}`,
    streaming: false,
  });

  it("quotes the user's own message and keeps the words after it", () => {
    const turn = readLatestTurn(
      [answer("old", 0), prompt("asked", 1, "user"), answer("reply", 2)].map(project),
    );
    expect(turn.userMessage?.text).toBe("Prompt asked");
    expect(turn.messageItemIds).toEqual([TurnItemId.make("reply")]);
  });

  it("does not quote a message the server or an agent put on the user's side", () => {
    const turn = readLatestTurn(
      [
        prompt("asked", 0, "user"),
        answer("first", 1),
        prompt("check", 2, "agent"),
        answer("second", 3),
      ].map(project),
    );
    expect(turn.userMessage).toBeNull();
    expect(turn.messageItemIds).toEqual([TurnItemId.make("second")]);
  });
});
