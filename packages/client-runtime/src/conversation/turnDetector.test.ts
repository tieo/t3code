import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_TURN_THRESHOLDS,
  initialTurnDetector,
  stepTurnDetector,
  type TurnDetectorState,
} from "./turnDetector.ts";

const { startMs, endSilenceMs, minSpeechMs, maxTurnMs } = DEFAULT_TURN_THRESHOLDS;
const LOUD = 0.2;
const QUIET = 0;

/** Feed one level every `stepMs` and collect the events with the time they fired. */
function feed(levels: readonly number[], stepMs: number, playingFrom = Infinity) {
  let state: TurnDetectorState = initialTurnDetector;
  const fired: { type: string; at: number }[] = [];
  levels.forEach((level, index) => {
    const at = index * stepMs;
    const step = stepTurnDetector(state, { level, at, playing: at >= playingFrom });
    state = step.state;
    if (step.event) fired.push({ type: step.event, at });
  });
  return fired;
}

const repeat = (level: number, ms: number, stepMs = 10) =>
  Array.from({ length: Math.ceil(ms / stepMs) }, () => level);

describe("turn detector", () => {
  it("fires speechStart after sustained sound, then speechEnd after the silence window", () => {
    const fired = feed([...repeat(QUIET, 100), ...repeat(LOUD, 600), ...repeat(QUIET, 1500)], 10);
    expect(fired.map((e) => e.type)).toEqual(["speechStart", "speechEnd"]);
    const start = fired[0]!;
    const end = fired[1]!;
    expect(start.at).toBeGreaterThanOrEqual(100 + startMs);
    expect(end.at - 700).toBeGreaterThanOrEqual(endSilenceMs - 20);
  });

  it("ignores a click shorter than the start window", () => {
    expect(
      feed([...repeat(QUIET, 100), ...repeat(LOUD, startMs - 30), ...repeat(QUIET, 2000)], 10),
    ).toEqual([]);
  });

  it("aborts a sound that ends before it could be a word", () => {
    const fired = feed([...repeat(LOUD, startMs + 20), ...repeat(QUIET, 2000)], 10);
    expect(startMs + 20).toBeLessThan(minSpeechMs);
    expect(fired.map((e) => e.type)).toEqual(["speechStart", "speechAbort"]);
  });

  it("does not end a turn on a short pause inside it", () => {
    const fired = feed(
      [
        ...repeat(LOUD, 500),
        ...repeat(QUIET, endSilenceMs - 200),
        ...repeat(LOUD, 500),
        ...repeat(QUIET, 1500),
      ],
      10,
    );
    expect(fired.map((e) => e.type)).toEqual(["speechStart", "speechEnd"]);
  });

  it("reports sound over the assistant's playback as barge-in", () => {
    const fired = feed([...repeat(QUIET, 200), ...repeat(LOUD, 500)], 10, 100);
    expect(fired[0]?.type).toBe("bargeIn");
  });

  it("ends a turn that never goes quiet at the maximum length", () => {
    const fired = feed(repeat(LOUD, maxTurnMs + 500), 50);
    expect(fired.slice(0, 2).map((e) => e.type)).toEqual(["speechStart", "speechEnd"]);
    expect(fired[1]!.at - fired[0]!.at).toBeGreaterThanOrEqual(maxTurnMs - 100);
  });

  it("fires speechEnd or speechAbort only after a start, and at most one start per turn", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.tuple(
            fc.integer({ min: 5, max: 400 }),
            fc.double({ min: 0, max: 0.4, noNaN: true }),
            fc.boolean(),
          ),
          {
            maxLength: 200,
          },
        ),
        (samples) => {
          let state = initialTurnDetector;
          let at = 0;
          let open = false;
          for (const [dt, level, playing] of samples) {
            at += dt;
            const step = stepTurnDetector(state, { level, at, playing });
            state = step.state;
            if (step.event === "speechStart" || step.event === "bargeIn") {
              expect(open).toBe(false);
              open = true;
            } else if (step.event === "speechEnd" || step.event === "speechAbort") {
              expect(open).toBe(true);
              open = false;
            }
          }
        },
      ),
      { numRuns: 300 },
    );
  });
});
