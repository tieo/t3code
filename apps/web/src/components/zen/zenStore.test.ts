import type { ZenItem } from "@t3tools/client-runtime/state/zen-queue";
import { describe, expect, it } from "vite-plus/test";

import { giveZenSent, setZenViewingSent, useZenStore } from "./zenStore";

const item = { key: "request:e:t" } as unknown as ZenItem;
const confirm = (id: number, action: "answered" | "replied" | "done") =>
  useZenStore.setState((state) => ({
    machine: { ...state.machine, undo: { id, action, revert: null, itemKey: null } },
  }));

describe("the card he answered", () => {
  it("comes back as sent once the machine confirms the answer, and not before", () => {
    giveZenSent({
      item,
      kind: "answer",
      lines: [{ question: "Keep it?", answer: "Yes" }],
      at: null,
    });
    expect(useZenStore.getState().sent).toBeNull();
    confirm(1, "answered");
    const sent = useZenStore.getState().sent;
    expect(sent?.lines).toEqual([{ question: "Keep it?", answer: "Yes" }]);
    expect(sent?.at).not.toBeNull();
    setZenViewingSent(true);
    expect(useZenStore.getState().viewingSent).toBe(true);
  });

  it("ignores a Done, which is no answer", () => {
    setZenViewingSent(false);
    const before = useZenStore.getState().sent;
    giveZenSent({ item, kind: "answer", lines: [{ question: null, answer: "x" }], at: null });
    confirm(2, "done");
    expect(useZenStore.getState().sent).toBe(before);
  });
});
