/**
 * The state of one spoken conversation with the Agenda assistant, as a pure function of the
 * current state and one event. Browsers and native clients feed it what they hear (level and end
 * of turn from `turnDetector`, transcripts, replies, playback) and run the effects it returns.
 */

export type CallPhase =
  | "idle"
  | "starting"
  | "listening"
  | "hearing"
  | "transcribing"
  | "thinking"
  | "speaking"
  | "paused"
  | "typing"
  | "failed"
  | "ended";

export type CallFailureKind = "mic_denied" | "unreachable" | "voice_unavailable" | "call_dropped";

export interface CallFailure {
  readonly kind: CallFailureKind;
  /** The failing source's own words. */
  readonly message: string;
}

export interface CallSubject {
  readonly itemId: string;
  readonly index: number;
  readonly total: number;
  /** The item's short title, when the assistant gave one. */
  readonly title: string | null;
}

export interface CallState {
  readonly phase: CallPhase;
  readonly failure: CallFailure | null;
  /** Counts the user's turns sent to the assistant; a reply carries the turn it answers. */
  readonly turn: number;
  /** A turn was sent and its reply has not been played or dropped. */
  readonly awaiting: boolean;
  /** The sentence being played; null while nothing plays. */
  readonly reply: string | null;
  /** Sentences of the reply that are complete but not yet played, held while the user pauses, speaks or types. */
  readonly queue: readonly string[];
  /** How much of the streamed reply text has been cut into sentences. */
  readonly consumed: number;
  /** The reply's last text arrived. */
  readonly replyDone: boolean;
  /** What the assistant reports it is discussing. */
  readonly subject: CallSubject | null;
}

export type CallEvent =
  | { readonly type: "start" }
  | { readonly type: "micReady" }
  | { readonly type: "speechStart" }
  | { readonly type: "speechAbort" }
  | { readonly type: "speechEnd" }
  | { readonly type: "bargeIn" }
  | { readonly type: "transcript"; readonly text: string }
  | {
      readonly type: "reply";
      readonly turn: number;
      /** The reply so far; each event carries the whole text, which only grows. */
      readonly text: string;
      /** False while the assistant's message still streams; absent means the reply is complete. */
      readonly done?: boolean;
    }
  | { readonly type: "playbackEnded" }
  | { readonly type: "failed"; readonly kind: CallFailureKind; readonly message: string }
  | { readonly type: "pause" }
  | { readonly type: "resume" }
  | { readonly type: "type" }
  | { readonly type: "typed"; readonly text: string }
  | { readonly type: "typedClosed" }
  | {
      readonly type: "focus";
      readonly itemId: string;
      readonly index: number;
      readonly total: number;
      readonly title?: string;
    }
  | { readonly type: "end" };

export type CallEffect =
  | { readonly type: "openMicrophone" }
  | { readonly type: "closeMicrophone" }
  | { readonly type: "send"; readonly turn: number; readonly text: string }
  | { readonly type: "play"; readonly text: string }
  | { readonly type: "stopPlayback" };

export interface CallStep {
  readonly state: CallState;
  readonly effects: readonly CallEffect[];
}

export const initialCall: CallState = {
  phase: "idle",
  failure: null,
  turn: 0,
  awaiting: false,
  reply: null,
  queue: [],
  consumed: 0,
  replyDone: false,
  subject: null,
};

const NO_REPLY = { reply: null, queue: [], consumed: 0, replyDone: false } as const;

/**
 * Cuts the complete sentences out of a streamed reply, starting where the last cut ended. A sentence
 * ends at . ! ? or … followed by whitespace, or at a line break; the tail after the last end is
 * taken only once the reply is done.
 */
export function takeSentences(text: string, from: number, done: boolean) {
  const sentences: string[] = [];
  let start = Math.min(from, text.length);
  for (let i = start; i < text.length; i += 1) {
    const char = text[i]!;
    const next = text[i + 1];
    const ends = char === "\n" || (".!?…".includes(char) && next !== undefined && /\s/.test(next));
    if (!ends) continue;
    const sentence = text.slice(start, i + 1).trim();
    if (sentence.length > 0) sentences.push(sentence);
    start = i + 1;
  }
  if (done) {
    const tail = text.slice(start).trim();
    if (tail.length > 0) sentences.push(tail);
    start = text.length;
  }
  return { sentences, next: start };
}

/** The sentence that was playing goes back first in line, so a pause or typing repeats it. */
const requeue = (state: CallState): CallState =>
  state.reply === null ? state : { ...state, reply: null, queue: [state.reply, ...state.queue] };

const MIC_OPEN: ReadonlySet<CallPhase> = new Set([
  "listening",
  "hearing",
  "transcribing",
  "thinking",
  "speaking",
]);

/** The microphone is open in every phase where the user can be heard, speaking included (barge-in). */
export const isMicOpen = (state: CallState) => MIC_OPEN.has(state.phase);

const LIVE: ReadonlySet<CallPhase> = new Set([
  "listening",
  "hearing",
  "transcribing",
  "thinking",
  "speaking",
]);

const stay = (state: CallState): CallStep => ({ state, effects: [] });

/** Where the call goes when nothing is being said by either side. */
function settle(state: CallState, effects: readonly CallEffect[] = []): CallStep {
  const [first, ...rest] = state.queue;
  if (first !== undefined) {
    return {
      state: { ...state, phase: "speaking", reply: first, queue: rest },
      effects: [...effects, { type: "play", text: first }],
    };
  }
  if (state.awaiting && state.replyDone) {
    return { state: { ...state, phase: "listening", awaiting: false, ...NO_REPLY }, effects };
  }
  return {
    state: { ...state, phase: state.awaiting ? "thinking" : "listening" },
    effects,
  };
}

/** The cut-off effects a phase change needs: speaker silenced, microphone closed. */
function leave(prev: CallState, next: CallState): CallEffect[] {
  const effects: CallEffect[] = [];
  if (prev.phase === "speaking" && next.phase !== "speaking")
    effects.push({ type: "stopPlayback" });
  if (isMicOpen(prev) && !isMicOpen(next)) effects.push({ type: "closeMicrophone" });
  return effects;
}

function sendTurn(state: CallState, raw: string): CallStep {
  const text = raw.trim();
  if (text.length === 0) return settle(state);
  const turn = state.turn + 1;
  return {
    state: { ...state, phase: "thinking", turn, awaiting: true, ...NO_REPLY },
    effects: [{ type: "send", turn, text }],
  };
}

export function stepCall(state: CallState, event: CallEvent): CallStep {
  const { phase } = state;
  if (event.type === "start") {
    if (phase !== "idle" && phase !== "ended" && phase !== "failed") return stay(state);
    return {
      state: {
        ...initialCall,
        turn: state.turn,
        subject: phase === "failed" ? state.subject : null,
        phase: "starting",
      },
      effects: [{ type: "openMicrophone" }],
    };
  }
  if (phase === "idle" || phase === "ended") return stay(state);
  if (event.type === "end") {
    const next = {
      ...state,
      phase: "ended" as const,
      failure: null,
      awaiting: false,
      ...NO_REPLY,
    };
    return { state: next, effects: leave(state, next) };
  }
  if (event.type === "failed") {
    const next = {
      ...state,
      phase: "failed" as const,
      failure: { kind: event.kind, message: event.message },
      awaiting: false,
      ...NO_REPLY,
    };
    return { state: next, effects: leave(state, next) };
  }
  if (event.type === "focus") {
    return {
      state: {
        ...state,
        subject: {
          itemId: event.itemId,
          index: event.index,
          total: event.total,
          title: event.title ?? null,
        },
      },
      effects: [],
    };
  }
  if (event.type === "reply") {
    if (event.turn !== state.turn || !state.awaiting) return stay(state);
    const done = event.done ?? true;
    const { sentences, next } = takeSentences(event.text, state.consumed, done);
    if (sentences.length === 0 && next === state.consumed && !(done && !state.replyDone)) {
      return stay(state);
    }
    const held: CallState = {
      ...state,
      queue: [...state.queue, ...sentences],
      consumed: next,
      replyDone: state.replyDone || done,
    };
    if (phase === "thinking") return settle(held);
    if (
      phase === "speaking" ||
      phase === "hearing" ||
      phase === "transcribing" ||
      phase === "paused" ||
      phase === "typing"
    ) {
      return { state: held, effects: [] };
    }
    return stay(state);
  }
  switch (event.type) {
    case "micReady":
      return phase === "starting" ? settle(state) : stay(state);
    case "speechStart":
      return phase === "listening" || phase === "thinking"
        ? { state: { ...state, phase: "hearing" }, effects: [] }
        : stay(state);
    case "bargeIn":
      return phase === "speaking"
        ? {
            state: { ...state, phase: "hearing", awaiting: false, ...NO_REPLY },
            effects: [{ type: "stopPlayback" }],
          }
        : stay(state);
    case "speechAbort":
      return phase === "hearing" ? settle(state) : stay(state);
    case "speechEnd":
      return phase === "hearing"
        ? { state: { ...state, phase: "transcribing" }, effects: [] }
        : stay(state);
    case "transcript":
      return phase === "transcribing" ? sendTurn(state, event.text) : stay(state);
    case "playbackEnded":
      if (phase !== "speaking") return stay(state);
      return settle({ ...state, reply: null });
    case "pause": {
      if (!LIVE.has(phase)) return stay(state);
      const next = { ...requeue(state), phase: "paused" as const };
      return { state: next, effects: leave(state, next) };
    }
    case "resume":
      return phase === "paused" ? settle(state, [{ type: "openMicrophone" }]) : stay(state);
    case "type": {
      if (!LIVE.has(phase) && phase !== "paused") return stay(state);
      const next = { ...requeue(state), phase: "typing" as const };
      return { state: next, effects: leave(state, next) };
    }
    case "typed":
      if (phase !== "typing") return stay(state);
      return withMic(sendTurn(state, event.text));
    case "typedClosed":
      return phase === "typing" ? settle(state, [{ type: "openMicrophone" }]) : stay(state);
  }
}

/** A step that leaves the microphone-closed phases reopens it. */
function withMic(step: CallStep): CallStep {
  return { state: step.state, effects: [{ type: "openMicrophone" }, ...step.effects] };
}

export const reduceCall = (state: CallState, event: CallEvent): CallState =>
  stepCall(state, event).state;
