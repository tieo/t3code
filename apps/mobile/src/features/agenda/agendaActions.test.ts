import { describe, expect, it, vi } from "vite-plus/test";
import { createAgendaActions } from "./agendaActions";

describe("agenda server actions", () => {
  it("is pending at once, runs once for a double start, and keeps the result", async () => {
    const actions = createAgendaActions();
    const perform = vi.fn(async () => "thread-1");
    actions.start("k", perform);
    actions.start("k", perform);
    expect(actions.get("k")).toEqual({ phase: "pending" });
    await Promise.resolve();
    await Promise.resolve();
    expect(perform).toHaveBeenCalledOnce();
    expect(actions.get("k")).toEqual({ phase: "done", result: "thread-1" });
  });

  it("keeps a failure in the server's words and runs again only on Retry", async () => {
    const actions = createAgendaActions();
    const perform = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error("The host is offline"))
      .mockResolvedValueOnce("thread-2");
    actions.start("k", perform);
    await Promise.resolve();
    await Promise.resolve();
    expect(actions.get("k")).toEqual({ phase: "failed", reason: "The host is offline" });
    actions.start("k", perform);
    expect(perform).toHaveBeenCalledOnce();
    actions.retry("k", perform);
    expect(actions.get("k")).toEqual({ phase: "pending" });
    await Promise.resolve();
    await Promise.resolve();
    expect(actions.get("k")).toEqual({ phase: "done", result: "thread-2" });
  });

  it("tells subscribers about each change and forgets a cleared action", async () => {
    const actions = createAgendaActions();
    const seen = vi.fn();
    actions.subscribe(seen);
    actions.start("k", async () => "t");
    expect(seen).toHaveBeenCalled();
    await Promise.resolve();
    await Promise.resolve();
    actions.clear("k");
    expect(actions.get("k")).toEqual({ phase: "idle" });
  });
});
