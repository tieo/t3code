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
}

export interface CallState {
  readonly phase: CallPhase;
  readonly failure: CallFailure | null;
  /** Counts the user's turns sent to the assistant; a reply carries the turn it answers. */
  readonly turn: number;
  /** A turn was sent and its reply has not been played or dropped. */
  readonly awaiting: boolean;
  /** The reply being played, or held while the user pauses, speaks or types. */
  readonly reply: string | null;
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
  | { readonly type: "reply"; readonly turn: number; readonly text: string }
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
  subject: null,
};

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
  if (state.reply !== null) {
    return {
      state: { ...state, phase: "speaking", awaiting: false },
      effects: [...effects, { type: "play", text: state.reply }],
    };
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
    state: { ...state, phase: "thinking", turn, awaiting: true, reply: null },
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
    const next = { ...state, phase: "ended" as const, failure: null, reply: null, awaiting: false };
    return { state: next, effects: leave(state, next) };
  }
  if (event.type === "failed") {
    const next = {
      ...state,
      phase: "failed" as const,
      failure: { kind: event.kind, message: event.message },
      reply: null,
      awaiting: false,
    };
    return { state: next, effects: leave(state, next) };
  }
  if (event.type === "focus") {
    return {
      state: {
        ...state,
        subject: { itemId: event.itemId, index: event.index, total: event.total },
      },
      effects: [],
    };
  }
  if (event.type === "reply") {
    if (event.turn !== state.turn || !state.awaiting) return stay(state);
    const text = event.text.trim();
    if (phase === "thinking") {
      if (text.length === 0)
        return { state: { ...state, phase: "listening", awaiting: false }, effects: [] };
      return {
        state: { ...state, phase: "speaking", awaiting: false, reply: text },
        effects: [{ type: "play", text }],
      };
    }
    if (
      phase === "hearing" ||
      phase === "transcribing" ||
      phase === "paused" ||
      phase === "typing"
    ) {
      return {
        state: {
          ...state,
          reply: text.length > 0 ? text : null,
          awaiting: text.length === 0 ? false : state.awaiting,
        },
        effects: [],
      };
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
            state: { ...state, phase: "hearing", reply: null },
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
      return phase === "speaking"
        ? { state: { ...state, phase: "listening", reply: null }, effects: [] }
        : stay(state);
    case "pause": {
      if (!LIVE.has(phase)) return stay(state);
      const next = { ...state, phase: "paused" as const };
      return { state: next, effects: leave(state, next) };
    }
    case "resume":
      return phase === "paused" ? settle(state, [{ type: "openMicrophone" }]) : stay(state);
    case "type": {
      if (!LIVE.has(phase) && phase !== "paused") return stay(state);
      const next = { ...state, phase: "typing" as const };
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
