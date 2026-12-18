import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  initialCall,
  isMicOpen,
  reduceCall,
  stepCall,
  type CallEvent,
  type CallState,
} from "./callMachine.ts";

const run = (events: readonly CallEvent[], from: CallState = initialCall) =>
  events.reduce(reduceCall, from);

const toListening: CallEvent[] = [{ type: "start" }, { type: "micReady" }];

describe("a call", () => {
  it("opens the microphone only after start and listens once it is ready", () => {
    expect(initialCall.phase).toBe("idle");
    expect(run([{ type: "start" }]).phase).toBe("starting");
    expect(run(toListening).phase).toBe("listening");
  });

  it("walks one spoken turn: hear, end of turn, transcript, assistant reply, playback", () => {
    const states = [
      ...toListening,
      { type: "speechStart" },
      { type: "speechEnd" },
      { type: "transcript", text: "answer the first one" },
      { type: "reply", turn: 1, text: "Done, I picked option one." },
      { type: "playbackEnded" },
    ] satisfies CallEvent[];
    const phases: string[] = [];
    let state = initialCall;
    for (const event of states) {
      state = reduceCall(state, event);
      phases.push(state.phase);
    }
    expect(phases).toEqual([
      "starting",
      "listening",
      "hearing",
      "transcribing",
      "thinking",
      "speaking",
      "listening",
    ]);
  });

  it("sends the transcript as the next turn and nothing for an empty one", () => {
    const heard = run([...toListening, { type: "speechStart" }, { type: "speechEnd" }]);
    const sent = stepCall(heard, { type: "transcript", text: " pick the second " });
    expect(sent.effects).toContainEqual({ type: "send", turn: 1, text: "pick the second" });
    const empty = stepCall(heard, { type: "transcript", text: "  " });
    expect(empty.state.phase).toBe("listening");
    expect(empty.effects.some((e) => e.type === "send")).toBe(false);
  });

  it("stops playback at once when the user speaks over the assistant", () => {
    const speaking = run([
      ...toListening,
      { type: "speechStart" },
      { type: "speechEnd" },
      { type: "transcript", text: "hi" },
      { type: "reply", turn: 1, text: "Hello there" },
    ]);
    expect(speaking.phase).toBe("speaking");
    const barged = stepCall(speaking, { type: "bargeIn" });
    expect(barged.state.phase).toBe("hearing");
    expect(barged.effects).toContainEqual({ type: "stopPlayback" });
    expect(barged.state.reply).toBeNull();
  });

  it("speaks a streaming reply one complete sentence at a time", () => {
    let state = run([
      ...toListening,
      { type: "speechStart" },
      { type: "speechEnd" },
      { type: "transcript", text: "hi" },
    ]);
    // Half a sentence is not spoken yet.
    const early = stepCall(state, { type: "reply", turn: 1, text: "Hello the", done: false });
    expect(early.state.phase).toBe("thinking");
    expect(early.effects).toEqual([]);
    const first = stepCall(early.state, {
      type: "reply",
      turn: 1,
      text: "Hello there. Second one is",
      done: false,
    });
    expect(first.state.phase).toBe("speaking");
    expect(first.effects).toEqual([{ type: "play", text: "Hello there." }]);
    // More text arrives while the first sentence plays: queued, not played over it.
    const more = stepCall(first.state, {
      type: "reply",
      turn: 1,
      text: "Hello there. Second one is here. Third.",
      done: false,
    });
    expect(more.effects).toEqual([]);
    expect(more.state.queue).toEqual(["Second one is here."]);
    state = more.state;
    const next = stepCall(state, { type: "playbackEnded" });
    expect(next.effects).toEqual([{ type: "play", text: "Second one is here." }]);
    // The last sentence ends the reply only once its text is final.
    const waiting = stepCall(next.state, { type: "playbackEnded" });
    expect(waiting.state.phase).toBe("thinking");
    const tail = stepCall(waiting.state, {
      type: "reply",
      turn: 1,
      text: "Hello there. Second one is here. Third.",
      done: true,
    });
    expect(tail.effects).toEqual([{ type: "play", text: "Third." }]);
    expect(reduceCall(tail.state, { type: "playbackEnded" }).phase).toBe("listening");
  });

  it("drops the queued sentences when the user talks over the assistant", () => {
    const speaking = run([
      ...toListening,
      { type: "speechStart" },
      { type: "speechEnd" },
      { type: "transcript", text: "hi" },
      { type: "reply", turn: 1, text: "One. Two. Three.", done: false },
    ]);
    expect(speaking.queue).toEqual(["Two."]);
    const barged = stepCall(speaking, { type: "bargeIn" });
    expect(barged.state.queue).toEqual([]);
    expect(barged.effects).toEqual([{ type: "stopPlayback" }]);
    // The rest of that reply arriving later is ignored.
    expect(
      reduceCall(barged.state, {
        type: "reply",
        turn: 1,
        text: "One. Two. Three. Four.",
        done: true,
      }),
    ).toBe(barged.state);
  });

  it("drops a reply to an earlier turn", () => {
    const thinking = run([
      ...toListening,
      { type: "speechStart" },
      { type: "speechEnd" },
      { type: "transcript", text: "one" },
      { type: "speechStart" },
      { type: "speechEnd" },
      { type: "transcript", text: "no, two" },
    ]);
    expect(thinking.turn).toBe(2);
    expect(reduceCall(thinking, { type: "reply", turn: 1, text: "stale" })).toBe(thinking);
    expect(reduceCall(thinking, { type: "reply", turn: 2, text: "fresh" }).phase).toBe("speaking");
  });

  it("pauses: microphone and playback off, a reply that arrives waits for resume", () => {
    const thinking = run([
      ...toListening,
      { type: "speechStart" },
      { type: "speechEnd" },
      { type: "transcript", text: "one" },
    ]);
    const paused = stepCall(thinking, { type: "pause" });
    expect(paused.state.phase).toBe("paused");
    expect(isMicOpen(paused.state)).toBe(false);
    expect(paused.effects).toContainEqual({ type: "closeMicrophone" });
    const held = reduceCall(paused.state, { type: "reply", turn: 1, text: "ok" });
    expect(held.phase).toBe("paused");
    expect(reduceCall(held, { type: "resume" }).phase).toBe("speaking");
    expect(reduceCall(paused.state, { type: "resume" }).phase).toBe("thinking");
  });

  it("type continues the same conversation and resumes once the text is sent or closed", () => {
    const typing = run([...toListening, { type: "type" }]);
    expect(typing.phase).toBe("typing");
    expect(isMicOpen(typing)).toBe(false);
    const sent = stepCall(typing, { type: "typed", text: "later please" });
    expect(sent.state.phase).toBe("thinking");
    expect(sent.state.turn).toBe(1);
    expect(sent.effects).toContainEqual({ type: "send", turn: 1, text: "later please" });
    expect(reduceCall(typing, { type: "typedClosed" }).phase).toBe("listening");
  });

  it("shows each failure in the source's words and clears it on retry", () => {
    const failed = run([
      ...toListening,
      { type: "failed", kind: "unreachable", message: "Cannot reach the host" },
    ]);
    expect(failed.phase).toBe("failed");
    expect(failed.failure).toEqual({ kind: "unreachable", message: "Cannot reach the host" });
    const retried = reduceCall(failed, { type: "start" });
    expect(retried.phase).toBe("starting");
    expect(retried.failure).toBeNull();
  });

  it("end is final until the next start and keeps nothing live", () => {
    const ended = run([...toListening, { type: "end" }]);
    expect(ended.phase).toBe("ended");
    expect(reduceCall(ended, { type: "speechStart" })).toBe(ended);
    expect(reduceCall(ended, { type: "start" }).phase).toBe("starting");
  });

  it("remembers the item the assistant is on, for the orb's subject line", () => {
    const state = run([...toListening, { type: "focus", itemId: "a1", index: 2, total: 7 }]);
    expect(state.subject).toEqual({ itemId: "a1", index: 2, total: 7, title: null });
  });
});

const anyEvent: fc.Arbitrary<CallEvent> = fc.oneof(
  fc.constant<CallEvent>({ type: "start" }),
  fc.constant<CallEvent>({ type: "micReady" }),
  fc.constant<CallEvent>({ type: "speechStart" }),
  fc.constant<CallEvent>({ type: "speechAbort" }),
  fc.constant<CallEvent>({ type: "speechEnd" }),
  fc.constant<CallEvent>({ type: "bargeIn" }),
  fc.constant<CallEvent>({ type: "playbackEnded" }),
  fc.constant<CallEvent>({ type: "pause" }),
  fc.constant<CallEvent>({ type: "resume" }),
  fc.constant<CallEvent>({ type: "type" }),
  fc.constant<CallEvent>({ type: "typedClosed" }),
  fc.constant<CallEvent>({ type: "end" }),
  fc.string().map<CallEvent>((text) => ({ type: "transcript", text })),
  fc.string().map<CallEvent>((text) => ({ type: "typed", text })),
  fc.record({ turn: fc.integer({ min: 0, max: 6 }), text: fc.string() }).map<CallEvent>((r) => ({
    type: "reply",
    ...r,
  })),
  // A reply to whatever turn is current when it arrives (turn -1 is replaced in the loop).
  fc.string().map<CallEvent>((text) => ({ type: "reply", turn: -1, text })),
  fc
    .constantFrom("mic_denied", "unreachable", "voice_unavailable", "call_dropped")
    .map<CallEvent>((kind) => ({ type: "failed", kind, message: kind })),
  fc.constant<CallEvent>({ type: "focus", itemId: "x", index: 1, total: 2 }),
);

/** Events that make sense in a phase, so most of a random sequence moves the call along. */
const FULL = "One. Two. Three.";
/** Growing prefixes of one streamed reply, the last of them final. */
const parts = (turn: number): CallEvent[] => [
  { type: "reply", turn, text: "One. T", done: false },
  { type: "reply", turn, text: "One. Two. Thr", done: false },
  { type: "reply", turn, text: FULL, done: true },
];

const rare: CallEvent[] = [
  { type: "end" },
  { type: "focus", itemId: "x", index: 1, total: 2 },
  { type: "failed", kind: "call_dropped", message: "Call dropped" },
];

function applicable(state: CallState): CallEvent[] {
  const common: CallEvent[] = [];
  switch (state.phase) {
    case "idle":
    case "ended":
    case "failed":
      return [{ type: "start" }, ...common];
    case "starting":
      return [{ type: "micReady" }, ...common];
    case "listening":
      return [{ type: "speechStart" }, { type: "pause" }, { type: "type" }, ...common];
    case "hearing":
      return [
        ...parts(state.turn),
        { type: "speechEnd" },
        { type: "speechAbort" },
        { type: "pause" },
        ...common,
      ];
    case "transcribing":
      return [
        { type: "transcript", text: "pick the second" },
        { type: "transcript", text: "  " },
        { type: "pause" },
        ...common,
      ];
    case "thinking":
      return [
        { type: "reply", turn: state.turn, text: "Done." },
        ...parts(state.turn),
        { type: "reply", turn: state.turn - 1, text: "stale" },
        { type: "speechStart" },
        { type: "pause" },
        { type: "type" },
        ...common,
      ];
    case "speaking":
      return [
        ...parts(state.turn),
        { type: "bargeIn" },
        { type: "playbackEnded" },
        { type: "pause" },
        { type: "type" },
        ...common,
      ];
    case "paused":
      return [
        { type: "resume" },
        { type: "type" },
        { type: "reply", turn: state.turn, text: "Done." },
        ...parts(state.turn),
        ...common,
      ];
    case "typing":
      return [{ type: "typed", text: " later " }, { type: "typedClosed" }, ...common];
  }
}

describe("call machine properties", () => {
  it("keeps its rules after every step of any event sequence", () => {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(fc.nat(), fc.boolean(), anyEvent), { maxLength: 80 }),
        (choices) => {
          let state = initialCall;
          let dropped = -1;
          let droppedFor = -1;
          let lastIndex = 0;
          for (const [pick, wild, any] of choices) {
            const options = applicable(state);
            // Mostly legal moves; sometimes anything, to prove the machine ignores the rest.
            const event =
              wild && pick % 5 === 0
                ? any
                : pick % 13 === 0
                  ? rare[pick % rare.length]!
                  : options[pick % options.length]!;
            const before = state;
            const step = stepCall(state, event);
            state = step.state;
            expect(state.phase === "failed").toBe(state.failure !== null);
            if (state.phase === "speaking") {
              expect(state.reply).not.toBeNull();
              expect(isMicOpen(state)).toBe(true);
            }
            if (["idle", "starting", "paused", "typing", "failed", "ended"].includes(state.phase)) {
              expect(isMicOpen(state)).toBe(false);
            }
            expect(state.turn).toBeGreaterThanOrEqual(before.turn);
            for (const effect of step.effects) {
              if (effect.type === "send") {
                expect(["transcript", "typed"]).toContain(event.type);
                expect(effect.turn).toBe(state.turn);
                expect(effect.text.trim()).toBe(effect.text);
                expect(effect.text.length).toBeGreaterThan(0);
              }
            }
            if (before.phase === "speaking" && state.phase !== "speaking") {
              const reasons = ["bargeIn", "playbackEnded", "failed", "end", "pause", "type"];
              expect(reasons).toContain(event.type);
              if (event.type !== "playbackEnded") {
                expect(step.effects).toContainEqual({ type: "stopPlayback" });
              }
            }
            if (isMicOpen(before) && !isMicOpen(state)) {
              expect(step.effects).toContainEqual({ type: "closeMicrophone" });
            }
            if (before.phase === "ended" && event.type !== "start") expect(state).toBe(before);
            // Queued sentences only exist while a reply is under way.
            if (state.queue.length > 0) expect(state.awaiting).toBe(true);
            // Barge-in drops the playing sentence and every queued one at once.
            if (event.type === "bargeIn" && before.phase === "speaking") {
              expect(state.queue).toEqual([]);
              expect(state.reply).toBeNull();
              dropped = state.turn;
            }
            if (state.turn !== droppedFor) droppedFor = state.turn;
            for (const effect of step.effects) {
              if (effect.type !== "play") continue;
              // Nothing of a dropped reply plays again.
              expect(dropped).not.toBe(state.turn);
              // Sentences come in order; a pause or typing may repeat the one it cut off.
              const index = FULL.split(" ").indexOf(effect.text);
              if (index >= 0) {
                expect([lastIndex, lastIndex + 1]).toContain(index);
                lastIndex = index;
              }
            }
            if (event.type === "transcript" || event.type === "typed") lastIndex = 0;
            if (before.phase !== "speaking" && state.phase === "speaking") {
              expect(step.effects).toContainEqual({ type: "play", text: state.reply });
            }
          }
        },
      ),
      { numRuns: 500 },
    );
  });
});
