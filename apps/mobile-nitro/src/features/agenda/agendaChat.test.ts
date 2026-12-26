import { describe, expect, it } from "@effect/vitest";

import { lastChatLines } from "./agendaChat.ts";

describe("chat above the decision", () => {
  it("keeps the last 10 messages, oldest first, and skips everything that is not a message", () => {
    const items = Array.from({ length: 14 }, (_, i) => ({
      id: `m${i}`,
      type: i % 2 ? "assistant_message" : "user_message",
      text: `text ${i}`,
    }));
    const noise = [
      { id: "t1", type: "tool_call", text: "ls" },
      { id: "e", type: "user_message", text: "  " },
    ];
    const lines = lastChatLines([...noise, ...items]);
    expect(lines).toHaveLength(10);
    expect(lines[0]?.id).toBe("m4");
    expect(lines.at(-1)).toEqual({ id: "m13", role: "assistant", text: "text 13" });
  });
});
