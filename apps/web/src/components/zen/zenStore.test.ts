import type { ZenItem } from "@t3tools/client-runtime/state/zen-queue";
import { describe, expect, it } from "vite-plus/test";

import { giveZenSent, setZenViewingSent, useZenStore } from "./zenStore";

const itemOf = (key: string) =>
  ({ key, thread: { environmentId: "e", threadId: `thread-${key}` } }) as unknown as ZenItem;
const confirm = (id: number, action: "answered" | "replied" | "done", itemKey: string | null) =>
  useZenStore.setState((state) => ({
    machine: { ...state.machine, undo: { id, action, revert: null, itemKey } },
  }));
const lastSent = () => {
  const state = useZenStore.getState();
  return state.lastSent === null ? null : (state.sent[state.lastSent] ?? null);
};

describe("the card he answered", () => {
  it("comes back as sent once the machine confirms the answer, and not before", () => {
    giveZenSent({
      item: itemOf("A"),
      kind: "answer",
      lines: [{ question: "Keep it?", answer: "Yes" }],
      at: null,
    });
    expect(lastSent()).toBeNull();
    confirm(1, "answered", "A");
    expect(lastSent()?.lines).toEqual([{ question: "Keep it?", answer: "Yes" }]);
    expect(lastSent()?.at).not.toBeNull();
    setZenViewingSent(true);
    expect(useZenStore.getState().viewingSent).toBe(true);
  });

  it("keeps each answered card by its item, so a later typed answer never replaces another's", () => {
    giveZenSent({
      item: itemOf("A2"),
      kind: "answer",
      lines: [{ question: "Q", answer: "from A" }],
      at: null,
    });
    giveZenSent({
      item: itemOf("B2"),
      kind: "answer",
      lines: [{ question: "Q", answer: "typed for B" }],
      at: null,
    });
    // The machine confirms A first, then B: each confirmation takes its own card.
    confirm(10, "answered", "A2");
    expect(lastSent()?.lines[0]?.answer).toBe("from A");
    confirm(11, "answered", "B2");
    const state = useZenStore.getState();
    expect(state.sent["A2"]?.item.thread.threadId).toBe("thread-A2");
    expect(state.sent["A2"]?.lines[0]?.answer).toBe("from A");
    expect(state.sent["B2"]?.lines[0]?.answer).toBe("typed for B");
    expect(lastSent()?.item.key).toBe("B2");
  });

  it("ignores a Done, which is no answer", () => {
    setZenViewingSent(false);
    const before = lastSent();
    giveZenSent({
      item: itemOf("C"),
      kind: "answer",
      lines: [{ question: null, answer: "x" }],
      at: null,
    });
    confirm(20, "done", "C");
    expect(lastSent()).toBe(before);
  });
});
