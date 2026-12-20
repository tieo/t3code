import { describe, expect, it } from "vite-plus/test";

import { latestFocus, replyOf, spokenForm } from "./callText.ts";

describe("spokenForm", () => {
  it("drops markdown marks, links and thread references so only words are spoken", () => {
    expect(
      spokenForm(
        "**First**, the notes: see [the thread](https://x.test/a) and <t3-thread://v2/e/t>.\n- Internal\n- Public",
      ),
    ).toBe("First, the notes: see the thread and. Internal. Public");
  });

  it("pronounces project names in the voice language without changing unrelated words", () => {
    expect(spokenForm("Check **t3code** and L3code PRs.", "en-US")).toBe(
      "Check T three Code and L three Code Pull Requests.",
    );
    expect(spokenForm("T3 Code, L3code?", "de-DE")).toBe("T drei Code, L drei Code?");
    expect(spokenForm("[T3code](https://example.org) or T3codec?")).toBe("T 3 Code or T3codec?");
  });

  it("keeps plain sentences as they are", () => {
    expect(spokenForm("Done. I sent Public to the release notes thread.")).toBe(
      "Done. I sent Public to the release notes thread.",
    );
  });
});

describe("latestFocus", () => {
  const tool = (toolName: string, input: unknown) => ({ type: "dynamic_tool", toolName, input });

  it("takes the last agenda_focus call, however the server names the tool", () => {
    expect(
      latestFocus([
        tool("mcp__t3-code__agenda_focus", { itemId: "a", position: 1, total: 3 }),
        { type: "assistant_message" },
        tool("agenda_focus", { itemId: "b", position: 2, total: 3 }),
        tool("agenda_focus", { itemId: "c", position: 3, total: 3, title: "Deploy window" }),
      ]),
    ).toEqual({ itemId: "c", index: 3, total: 3, title: "Deploy window" });
  });

  it("is null before the assistant shows any item and ignores other tools", () => {
    expect(latestFocus([tool("agenda_read", {}), { type: "assistant_message" }])).toBeNull();
    expect(latestFocus([tool("agenda_focus", { position: 1 })])).toBeNull();
  });
});

describe("replyOf", () => {
  const runs = [
    { id: "r1", userMessageId: "m1", status: "completed" },
    { id: "r2", userMessageId: "m2", status: "running" },
    { id: "r3", userMessageId: "m3", status: "failed" },
    { id: "r4", userMessageId: "m4", status: "running" },
  ];
  const items = [
    { type: "assistant_message", runId: "r1", text: "Done." },
    { type: "assistant_message", runId: "r2", text: "Checking. The first", streaming: true },
    { type: "assistant_message", runId: "r4", text: "One." },
    { type: "assistant_message", runId: "r4", text: "Two", streaming: true },
  ];

  it("is the whole text, done, once the run completed", () => {
    expect(replyOf("m1", runs, items)).toEqual({ status: "text", text: "Done.", done: true });
  });

  it("grows while the message streams and is not done", () => {
    expect(replyOf("m2", runs, items)).toEqual({
      status: "text",
      text: "Checking. The first",
      done: false,
    });
    expect(replyOf("m4", runs, items)).toEqual({ status: "text", text: "One.\nTwo", done: false });
  });

  it("stays pending before any text and for a run that has not started", () => {
    expect(replyOf("m9", runs, items)).toEqual({ status: "pending" });
    expect(replyOf("m2", runs, [])).toEqual({ status: "pending" });
  });

  it("reports a run that ended without a reply as failed", () => {
    expect(replyOf("m3", runs, items)).toEqual({ status: "failed" });
  });
});
