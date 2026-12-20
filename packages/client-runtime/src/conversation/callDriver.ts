/**
 * Runs a spoken call: reads the microphone level through the turn detector, runs the effects the
 * call machine asks for and feeds the machine what happens. A client supplies the ports (capture,
 * send, play); the loop itself is the same on web and native.
 */
import { CALL_BUSY, type CallOwnership } from "./callOwnership.ts";
export { clientCallOwnership } from "./callOwnership.ts";
import * as Schema from "effect/Schema";

import {
  initialCall,
  isMicOpen,
  stepCall,
  type CallEffect,
  type CallEvent,
  type CallFailureKind,
  type CallPhase,
  type CallState,
} from "./callMachine.ts";
import {
  DEFAULT_TURN_THRESHOLDS,
  initialTurnDetector,
  stepTurnDetector,
  type TurnDetectorState,
  type TurnThresholds,
} from "./turnDetector.ts";

/** A port failure with the words of its source, which the call shows as they are. */
export class CallPortError extends Schema.TaggedError<CallPortError>()("CallPortError", {
  kind: Schema.Literals(["mic_denied", "unreachable", "voice_unavailable", "call_dropped"]),
  message: Schema.String,
}) {}

export interface CallCapture {
  /** Microphone level, 0 to 1. */
  level(): number;
  /** Ends the recording and resolves with what was said. */
  stop(): Promise<string>;
  cancel(): void;
}

export interface CallPorts {
  readonly ownership?: CallOwnership;
  openCapture(): Promise<CallCapture>;
  /** Puts the user's words into the assistant's conversation as the call's `turn`. */
  send(turn: number, text: string): Promise<void>;
  /** Speaks `text`; resolves when it ends or `signal` aborts, rejects when it cannot play. */
  play(text: string, signal: AbortSignal): Promise<void>;
  now(): number;
  /** Calls `tick` every `ms` until the returned function is called. */
  every(ms: number, tick: () => void): () => void;
}

export interface CallTraceEntry {
  readonly phase: CallPhase;
  readonly at: number;
  readonly turn: number;
}

const POLL_MS = 50;

const isCallPortError = Schema.is(CallPortError);

const failureOf = (cause: unknown, fallback: CallFailureKind) =>
  isCallPortError(cause)
    ? { kind: cause.kind, message: cause.message }
    : { kind: fallback, message: cause instanceof Error ? cause.message : String(cause) };

export function createCallDriver(
  initialPorts: CallPorts,
  thresholds: TurnThresholds = DEFAULT_TURN_THRESHOLDS,
) {
  const driver = { ports: initialPorts };
  let state: CallState = initialCall;
  const listeners = new Set<() => void>();
  const trace: CallTraceEntry[] = [];
  let capture: CallCapture | null = null;
  let opening: Promise<void> | null = null;
  let stopTimer: (() => void) | null = null;
  let detector: TurnDetectorState = initialTurnDetector;
  let playback: AbortController | null = null;
  let generation = 0;

  const notify = () => listeners.forEach((listener) => listener());

  function dispatch(event: CallEvent) {
    const step = stepCall(state, event);
    const changed = step.state !== state;
    if (changed) {
      const phaseChanged = step.state.phase !== state.phase;
      state = step.state;
      if (phaseChanged) {
        trace.push({ phase: state.phase, at: driver.ports.now(), turn: state.turn });
      }
    }
    if (
      state.phase === "starting" &&
      event.type === "start" &&
      driver.ports.ownership?.claim(driver) === false
    ) {
      dispatch({ type: "failed", kind: "voice_unavailable", message: CALL_BUSY });
      return;
    }
    if (state.phase === "ended" || state.phase === "failed")
      driver.ports.ownership?.release(driver);
    for (const effect of step.effects) run(effect);
    if (changed || step.effects.length > 0) notify();
  }

  function stopPolling() {
    stopTimer?.();
    stopTimer = null;
    detector = initialTurnDetector;
  }

  function closeCapture() {
    stopPolling();
    const current = capture;
    capture = null;
    generation += 1;
    current?.cancel();
  }

  function ensureCapture() {
    if (capture !== null || opening !== null) return opening ?? Promise.resolve();
    const mine = generation;
    opening = driver.ports
      .openCapture()
      .then((opened) => {
        if (mine !== generation || (!isMicOpen(state) && state.phase !== "starting")) {
          opened.cancel();
          return;
        }
        capture = opened;
        if (state.phase === "starting") dispatch({ type: "micReady" });
        stopTimer = driver.ports.every(POLL_MS, poll);
      })
      .catch((cause) => {
        if (mine !== generation) return;
        const failure = failureOf(cause, "mic_denied");
        dispatch({ type: "failed", ...failure });
      })
      .finally(() => {
        opening = null;
      });
    return opening;
  }

  function poll() {
    if (capture === null) return;
    const step = stepTurnDetector(
      detector,
      { level: capture.level(), at: driver.ports.now(), playing: state.phase === "speaking" },
      thresholds,
    );
    detector = step.state;
    if (step.event === "speechEnd") void finishTurn();
    else if (step.event !== null) dispatch({ type: step.event });
  }

  async function finishTurn() {
    const finished = capture;
    if (finished === null) return;
    dispatch({ type: "speechEnd" });
    capture = null;
    stopPolling();
    generation += 1;
    let text: string;
    try {
      text = await finished.stop();
    } catch (cause) {
      dispatch({ type: "failed", ...failureOf(cause, "unreachable") });
      return;
    }
    dispatch({ type: "transcript", text });
    if (isMicOpen(state)) void ensureCapture();
  }

  function run(effect: CallEffect) {
    switch (effect.type) {
      case "openMicrophone":
        void ensureCapture();
        return;
      case "closeMicrophone":
        closeCapture();
        return;
      case "send":
        driver.ports.send(effect.turn, effect.text).catch((cause) => {
          dispatch({ type: "failed", ...failureOf(cause, "unreachable") });
        });
        return;
      case "play": {
        const controller = new AbortController();
        playback = controller;
        driver.ports.play(effect.text, controller.signal).then(
          () => {
            if (playback === controller) {
              playback = null;
              if (!controller.signal.aborted) dispatch({ type: "playbackEnded" });
            }
          },
          (cause) => {
            if (playback === controller && !controller.signal.aborted) {
              playback = null;
              dispatch({ type: "failed", ...failureOf(cause, "voice_unavailable") });
            }
          },
        );
        return;
      }
      case "stopPlayback":
        playback?.abort();
        playback = null;
        return;
    }
  }

  return {
    ports: driver.ports,
    getState: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    trace: () => trace as readonly CallTraceEntry[],
    async start() {
      dispatch({ type: "start" });
      await opening;
    },
    pause: () => dispatch({ type: "pause" }),
    async resume() {
      dispatch({ type: "resume" });
      await opening;
    },
    type: () => dispatch({ type: "type" }),
    async typed(text: string) {
      dispatch({ type: "typed", text });
      await opening;
    },
    async typedClosed() {
      dispatch({ type: "typedClosed" });
      await opening;
    },
    end: () => dispatch({ type: "end" }),
    /** The assistant's reply to `turn` so far; `done` once its message stopped streaming. */
    deliverReply: (turn: number, text: string, done = true) =>
      dispatch({ type: "reply", turn, text, done }),
    focus: (itemId: string, index: number, total: number, title?: string) =>
      dispatch({ type: "focus", itemId, index, total, ...(title === undefined ? {} : { title }) }),
    /** An outside failure the driver cannot see itself, such as a dropped connection. */
    fail: (kind: CallFailureKind, message: string) => dispatch({ type: "failed", kind, message }),
  };
}

export type CallDriver = ReturnType<typeof createCallDriver>;
