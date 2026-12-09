import { createContext, useContext, useEffect, useLayoutEffect, useRef } from "react";
import { AnimationCurve, type ViewRef } from "nitro-ui-renderer";

import { DWELL_IDLE, type DwellState, dwellStep, visibleRatio } from "./seenDwell.ts";

// The native List reports no scrolling, so cards on screen are measured while one is unseen.
const READ_INTERVAL_MS = 200;

interface Entry {
  readonly view: () => ViewRef | null;
  readonly dwellMs: number;
  state: DwellState;
  readonly onStart: (remainingMs: number) => void;
  readonly onStop: () => void;
  readonly onSeen: () => void;
}

/**
 * Measures the unseen cards of one list against its viewport and tells each when it starts and
 * stops being read and when it has been seen. Runs only while the screen can be read and a card
 * is waiting.
 */
export class SeenTracker {
  private readonly entries = new Set<Entry>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private readable = false;
  private viewport: () => ViewRef | null = () => null;

  /** The list's own view: cards are measured against it. */
  measureAgainst(viewport: () => ViewRef | null) {
    this.viewport = viewport;
  }

  setReadable(readable: boolean) {
    if (this.readable === readable) return;
    this.readable = readable;
    if (!readable) this.read();
    this.schedule();
  }

  register(entry: Omit<Entry, "state">): () => void {
    const registered: Entry = { ...entry, state: DWELL_IDLE };
    this.entries.add(registered);
    this.schedule();
    return () => {
      this.entries.delete(registered);
      this.schedule();
    };
  }

  dispose() {
    this.entries.clear();
    this.schedule();
  }

  private schedule() {
    const run = this.readable && this.entries.size > 0;
    if (run && this.timer === null) {
      this.read();
      this.timer = setInterval(() => this.read(), READ_INTERVAL_MS);
    } else if (!run && this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private read() {
    const viewport = this.viewport()?.getFrameInWindow();
    const now = Date.now();
    for (const entry of this.entries) {
      const frame = entry.view()?.getFrameInWindow();
      const step = dwellStep(entry.state, {
        visibleRatio:
          frame === undefined || viewport === undefined ? 0 : visibleRatio(frame, viewport),
        canSee: this.readable,
        now,
        dwellMs: entry.dwellMs,
      });
      entry.state = step.state;
      if (step.event === "start") entry.onStart(entry.dwellMs);
      else if (step.event === "stop") entry.onStop();
      else if (step.event === "seen") {
        this.entries.delete(entry);
        entry.onSeen();
      }
    }
    if (this.entries.size === 0) this.schedule();
  }
}

export const SeenTrackerContext = createContext<SeenTracker | null>(null);

export const METER_WIDTH = 40;

/**
 * Registers a card with its list's tracker while `active`, and fills its meter over the dwell:
 * one native animation per start, reset when the card leaves the screen.
 */
export function useSeenDwell(input: {
  readonly active: boolean;
  readonly dwellMs: number;
  readonly onSeen: () => void;
}) {
  const tracker = useContext(SeenTrackerContext);
  const cardRef = useRef<ViewRef | null>(null);
  const fillRef = useRef<ViewRef | null>(null);
  const onSeen = useRef(input.onSeen);
  useLayoutEffect(() => {
    onSeen.current = input.onSeen;
  });
  const { active, dwellMs } = input;
  // The tracker and the meter's native view are outside React.
  useEffect(() => {
    if (tracker === null || !active) return;
    let animator: ReturnType<ViewRef["animate"]> | null = null;
    const reset = () => {
      animator?.stopAnimation(true);
      animator = null;
      fillRef.current?.setTranslation(-METER_WIDTH, 0, 0);
    };
    reset();
    const unregister = tracker.register({
      view: () => cardRef.current,
      dwellMs,
      onStart: (remainingMs) => {
        const fill = fillRef.current;
        if (fill === null) return;
        reset();
        animator = fill.animate(remainingMs / 1000, AnimationCurve.Linear, () =>
          fill.setTranslation(0, 0, 0),
        );
      },
      onStop: reset,
      onSeen: () => onSeen.current(),
    });
    return () => {
      unregister();
      animator?.stopAnimation(true);
    };
  }, [tracker, active, dwellMs]);
  return { cardRef, fillRef };
}
