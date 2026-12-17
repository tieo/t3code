/**
 * End-of-turn and barge-in detection from a stream of microphone levels, as a pure step function
 * so every client (browser, native) decides turns the same way and a test can replay a sequence.
 */

export interface TurnThresholds {
  /** Level at or above this counts as sound (0 to 1, the capture's level meter). */
  readonly level: number;
  /** Sound this long means the user started speaking. */
  readonly startMs: number;
  /** Sound this long over the assistant's playback means the user interrupts. */
  readonly bargeMs: number;
  /** Silence this long after speech ends the turn. */
  readonly endSilenceMs: number;
  /** Speech shorter than this is a noise, not a turn. */
  readonly minSpeechMs: number;
  /** A turn ends at this length even if the user keeps talking. */
  readonly maxTurnMs: number;
}

export const DEFAULT_TURN_THRESHOLDS: TurnThresholds = {
  level: 0.045,
  startMs: 90,
  bargeMs: 150,
  endSilenceMs: 800,
  minSpeechMs: 250,
  maxTurnMs: 60_000,
};

export type TurnDetectorEvent = "speechStart" | "bargeIn" | "speechEnd" | "speechAbort";

export interface TurnDetectorState {
  /** When the current run of sound began, or null while quiet. */
  readonly loudSince: number | null;
  /** When the turn in progress began, or null before one. */
  readonly turnStart: number | null;
  /** When sound was last heard in the turn in progress. */
  readonly lastLoud: number | null;
}

export const initialTurnDetector: TurnDetectorState = {
  loudSince: null,
  turnStart: null,
  lastLoud: null,
};

export interface TurnSample {
  readonly level: number;
  /** Milliseconds on any monotonic clock. */
  readonly at: number;
  /** The assistant's voice is playing through the speaker. */
  readonly playing: boolean;
}

export function stepTurnDetector(
  state: TurnDetectorState,
  sample: TurnSample,
  thresholds: TurnThresholds = DEFAULT_TURN_THRESHOLDS,
): { readonly state: TurnDetectorState; readonly event: TurnDetectorEvent | null } {
  const { level, at, playing } = sample;
  const loud = level >= thresholds.level;
  const loudSince = loud ? (state.loudSince ?? at) : null;

  if (state.turnStart === null) {
    const needed = playing ? thresholds.bargeMs : thresholds.startMs;
    if (loudSince !== null && at - loudSince >= needed) {
      return {
        state: { loudSince, turnStart: loudSince, lastLoud: at },
        event: playing ? "bargeIn" : "speechStart",
      };
    }
    return { state: { loudSince, turnStart: null, lastLoud: null }, event: null };
  }

  const lastLoud = loud ? at : state.lastLoud;
  const quietFor = lastLoud === null ? 0 : at - lastLoud;
  if (quietFor >= thresholds.endSilenceMs || at - state.turnStart >= thresholds.maxTurnMs) {
    const spoke = (lastLoud ?? at) - state.turnStart;
    return {
      state: initialTurnDetector,
      event: spoke >= thresholds.minSpeechMs ? "speechEnd" : "speechAbort",
    };
  }
  return { state: { loudSince, turnStart: state.turnStart, lastLoud }, event: null };
}
