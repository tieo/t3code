import { UNDO_WINDOW_MS } from "@t3tools/client-runtime/state/agenda-answer-flow";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createAgendaDrafts } from "./agendaDrafts";

const T0 = 1_700_000_000_000;
const target = {
  environmentId: "env",
  threadId: "thread",
  labels: new Map([
    ["o1", "Ship it"],
    ["o2", "Wait"],
  ]),
};

describe("agenda answer drafts", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });
  afterEach(() => vi.useRealTimers());

  it("shows a send as sent at once, posts only when the 5 s Undo window ends", async () => {
    const post = vi.fn(async () => {});
    const drafts = createAgendaDrafts({ post });
    drafts.ensure("k", ["o1", "o2"], target);
    drafts.dispatch("k", { type: "pick", optionId: "o1" });
    drafts.dispatch("k", { type: "note", text: "soon" });
    drafts.dispatch("k", { type: "send", now: T0 });
    expect(drafts.get("k")?.phase).toBe("undoable");
    expect(post).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS + 1);
    expect(post).toHaveBeenCalledWith({
      target,
      text: "Ship it\n\nsoon",
      attachments: [],
    });
    expect(drafts.get("k")?.phase).toBe("done");
  });

  it("Undo brings the decision back with the pick and posts nothing", async () => {
    const post = vi.fn(async () => {});
    const drafts = createAgendaDrafts({ post });
    drafts.ensure("k", ["o1"], target);
    drafts.dispatch("k", { type: "pick", optionId: "o1" });
    drafts.dispatch("k", { type: "send", now: T0 });
    drafts.dispatch("k", { type: "undo", now: T0 });
    await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS * 2);
    expect(post).not.toHaveBeenCalled();
    expect(drafts.get("k")).toMatchObject({ phase: "draft", pick: "o1" });
  });

  it("a failed post reopens the decision with pick and note intact, Retry posts again once", async () => {
    const post = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(undefined);
    const drafts = createAgendaDrafts({ post });
    drafts.ensure("k", ["o1"], target);
    drafts.dispatch("k", { type: "pick", optionId: "o1" });
    drafts.dispatch("k", { type: "note", text: "n" });
    drafts.dispatch("k", { type: "send", now: T0 });
    await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS + 1);
    expect(drafts.get("k")).toMatchObject({
      phase: "failed",
      failure: "offline",
      pick: "o1",
      note: "n",
    });
    drafts.dispatch("k", { type: "retry" });
    await vi.advanceTimersByTimeAsync(1);
    expect(post).toHaveBeenCalledTimes(2);
    expect(drafts.get("k")?.phase).toBe("done");
  });

  it("keeps a draft across screens and posts a free answer without a pick", async () => {
    const post = vi.fn(async () => {});
    const drafts = createAgendaDrafts({ post });
    drafts.ensure("k", ["o1"], target);
    drafts.dispatch("k", { type: "note", text: "my own answer" });
    expect(drafts.ensure("k", ["o1"], target)).toMatchObject({ note: "my own answer" });
    drafts.dispatch("k", { type: "send", now: T0 });
    await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS + 1);
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ text: "my own answer" }));
  });

  it("sends attached files with the message and notifies subscribers", async () => {
    const post = vi.fn(async () => {});
    const drafts = createAgendaDrafts({ post });
    const seen = vi.fn();
    drafts.subscribe(seen);
    drafts.ensure("k", ["o1"], target);
    drafts.attach("k", "a1", { name: "shot.png" } as never);
    drafts.dispatch("k", { type: "pick", optionId: "o1" });
    drafts.dispatch("k", { type: "send", now: T0 });
    await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS + 1);
    expect(post).toHaveBeenCalledWith(
      expect.objectContaining({ attachments: [{ name: "shot.png" }] }),
    );
    expect(seen).toHaveBeenCalled();
  });
});
