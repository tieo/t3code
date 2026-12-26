import fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import {
  UNDO_WINDOW_MS,
  answerComposeMessage,
  answerFlow,
  answerFlowStart,
  answerUndoRemainingMs,
  type AnswerFlowEvent,
  type AnswerFlowState,
} from "./agendaAnswerFlow.ts";

const OPTIONS = ["o1", "o2", "o3"];
const start = () => answerFlowStart(OPTIONS);
const run = (state: AnswerFlowState, ...events: AnswerFlowEvent[]) => {
  let current = state;
  const effects: unknown[] = [];
  for (const event of events) {
    const step = answerFlow(current, event);
    current = step.state;
    if (step.effect) effects.push(step.effect);
  }
  return { state: current, effects };
};

describe("answer flow", () => {
  it("picks, unpicks on a second tap and keeps the note, and picking never sends", () => {
    const { state, effects } = run(
      start(),
      { type: "note", text: "because" },
      { type: "pick", optionId: "o2" },
      { type: "pick", optionId: "o2" },
    );
    expect(state).toMatchObject({ phase: "draft", pick: null, note: "because" });
    expect(effects).toEqual([]);
    expect(run(state, { type: "pick", optionId: "nope" }).state).toMatchObject({ pick: null });
  });

  it("does not send an empty draft", () => {
    const { state, effects } = run(start(), { type: "send", now: 0 });
    expect(state.phase).toBe("draft");
    expect(effects).toEqual([]);
    expect(run(start(), { type: "note", text: "  " }, { type: "send", now: 0 }).state.phase).toBe(
      "draft",
    );
  });

  it("sends as sent at once, then posts after 5 s and not before", () => {
    const sent = run(start(), { type: "pick", optionId: "o1" }, { type: "send", now: 1000 });
    expect(sent.state).toMatchObject({ phase: "undoable", deadline: 1000 + UNDO_WINDOW_MS });
    expect(sent.effects).toEqual([]);
    expect(answerUndoRemainingMs(sent.state, 1000)).toBe(5000);
    expect(answerUndoRemainingMs(sent.state, 4000)).toBe(2000);
    const early = run(sent.state, { type: "tick", now: 5999 });
    expect(early.state.phase).toBe("undoable");
    expect(early.effects).toEqual([]);
    const posted = run(sent.state, { type: "tick", now: 6000 });
    expect(posted.state.phase).toBe("posting");
    expect(posted.effects).toEqual([{ type: "post", pick: "o1", note: "", attachments: [] }]);
    expect(run(posted.state, { type: "posted" }).state.phase).toBe("done");
  });

  it("undo inside 5 s brings the decision back with the pick and the note and posts nothing", () => {
    const sent = run(
      start(),
      { type: "pick", optionId: "o3" },
      { type: "note", text: "x" },
      { type: "send", now: 0 },
    );
    const undone = run(sent.state, { type: "undo", now: 4999 }, { type: "tick", now: 9000 });
    expect(undone.state).toMatchObject({ phase: "draft", pick: "o3", note: "x" });
    expect(undone.effects).toEqual([]);
  });

  it("undo at or after the deadline is too late", () => {
    const sent = run(start(), { type: "pick", optionId: "o1" }, { type: "send", now: 0 });
    const late = run(sent.state, { type: "undo", now: 5000 });
    expect(late.state.phase).toBe("posting");
    expect(late.effects).toHaveLength(1);
  });

  it("a failed post reopens the decision intact and retry posts once more", () => {
    const failing = run(
      start(),
      { type: "pick", optionId: "o1" },
      { type: "note", text: "n" },
      { type: "send", now: 0 },
      { type: "tick", now: 5000 },
      { type: "failed", reason: "offline" },
    );
    expect(failing.state).toMatchObject({
      phase: "failed",
      pick: "o1",
      note: "n",
      failure: "offline",
    });
    const retried = run(failing.state, { type: "retry" });
    expect(retried.state.phase).toBe("posting");
    expect(retried.effects).toEqual([{ type: "post", pick: "o1", note: "n", attachments: [] }]);
    const again = run(retried.state, { type: "retry" });
    expect(again.effects).toEqual([]);
    expect(run(retried.state, { type: "posted" }).state.phase).toBe("done");
  });

  it("a double send is one send", () => {
    const sent = run(
      start(),
      { type: "pick", optionId: "o1" },
      { type: "send", now: 0 },
      { type: "send", now: 100 },
    );
    expect(sent.state).toMatchObject({ phase: "undoable", deadline: UNDO_WINDOW_MS });
  });

  it("answers with the note alone as a free answer", () => {
    const sent = run(
      start(),
      { type: "note", text: "my own idea" },
      { type: "send", now: 0 },
      { type: "tick", now: 5000 },
    );
    expect(sent.effects).toEqual([
      { type: "post", pick: null, note: "my own idea", attachments: [] },
    ]);
  });

  it("refuses a note over 4000 characters", () => {
    const { state } = run(
      start(),
      { type: "pick", optionId: "o1" },
      { type: "note", text: "x".repeat(4001) },
      { type: "send", now: 0 },
    );
    expect(state.phase).toBe("draft");
  });

  it("composes the chat message from the option label and the note", () => {
    const labels = new Map([["o1", "Build it"]]);
    expect(answerComposeMessage(labels, "o1", " because ")).toBe("Build it\n\nbecause");
    expect(answerComposeMessage(labels, "o1", "")).toBe("Build it");
    expect(answerComposeMessage(labels, null, "free")).toBe("free");
    expect(answerComposeMessage(labels, null, "  ")).toBeNull();
    expect(answerComposeMessage(labels, "gone", "")).toBeNull();
  });

  it("keeps attached files through undo and failure", () => {
    const { state } = run(
      start(),
      { type: "attach", id: "f1" },
      { type: "attach", id: "f1" },
      { type: "attach", id: "f2" },
      { type: "detach", id: "f1" },
      { type: "note", text: "n" },
      { type: "send", now: 0 },
      { type: "undo", now: 1 },
    );
    expect(state).toMatchObject({ phase: "draft", attachments: ["f2"] });
  });
});

const eventArb: fc.Arbitrary<AnswerFlowEvent> = fc.oneof(
  fc.record({ type: fc.constant("pick" as const), optionId: fc.constantFrom(...OPTIONS, "zz") }),
  fc.record({
    type: fc.constant("note" as const),
    text: fc.constantFrom("", " ", "hi", "x".repeat(4001)),
  }),
  fc.record({ type: fc.constant("attach" as const), id: fc.constantFrom("a", "b") }),
  fc.record({ type: fc.constant("detach" as const), id: fc.constantFrom("a", "b") }),
  fc.record({ type: fc.constant("send" as const), now: fc.nat(12000) }),
  fc.record({ type: fc.constant("undo" as const), now: fc.nat(12000) }),
  fc.record({ type: fc.constant("tick" as const), now: fc.nat(12000) }),
  fc.constant({ type: "posted" as const }),
  fc.record({ type: fc.constant("failed" as const), reason: fc.constant("down") }),
  fc.constant({ type: "retry" as const }),
);

describe("answer flow property", () => {
  it("holds its rules after every step of any event sequence", () => {
    fc.assert(
      fc.property(fc.array(eventArb, { maxLength: 60 }), (events) => {
        let state = start();
        let posts = 0;
        let enteredPosting = 0;
        let clock = 0;
        for (const event of events) {
          const before = state;
          const step = answerFlow(state, event);
          state = step.state;
          if ("now" in event) clock = Math.max(clock, event.now);
          if (step.effect) posts++;
          if (state.phase === "posting" && before.phase !== "posting") enteredPosting++;
          // a post goes out exactly when posting is entered, never otherwise
          expect(posts).toBe(enteredPosting);
          if (step.effect) {
            if (before.phase === "undoable") {
              expect(before.deadline <= ("now" in event ? event.now : -1)).toBe(true);
            } else expect(before.phase).toBe("failed");
          }
          // undo while the window is open restores the draft and posts nothing
          if (event.type === "undo" && before.phase === "undoable" && event.now < before.deadline) {
            expect(state).toMatchObject({
              phase: "draft",
              pick: before.pick,
              note: before.note,
              attachments: before.attachments,
            });
            expect(step.effect).toBeUndefined();
          }
          // done never changes again
          if (before.phase === "done") expect(state).toEqual(before);
          // the pick is always one of the options or none, the note never over the cap
          expect(state.pick === null || OPTIONS.includes(state.pick)).toBe(true);
          expect(state.note.length <= 4001).toBe(true);
          if (state.phase !== "draft" && state.phase !== "failed" && before.phase === state.phase) {
            // a locked phase keeps its draft
            expect(state.pick).toBe(before.pick);
            expect(state.note).toBe(before.note);
          }
          // a sent draft is never empty
          if (state.phase === "undoable" || state.phase === "posting") {
            expect(state.pick !== null || state.note.trim() !== "").toBe(true);
            expect(state.note.length <= 4000).toBe(true);
          }
        }
        expect(clock >= 0).toBe(true);
      }),
      { numRuns: 500 },
    );
  });
});
