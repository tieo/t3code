import { SEEN_VISIBLE_RATIO } from "@t3tools/client-runtime/state/info-items";

export interface DwellState {
  /** When the card last came on screen far enough, or null while it is not. */
  readonly since: number | null;
  readonly seen: boolean;
}

export type DwellEvent = "start" | "stop" | "seen" | null;

export const DWELL_IDLE: DwellState = { since: null, seen: false };

/**
 * One reading of a card: how much of it is on screen and whether the screen can be read. A card
 * counts as seen once it stays visible enough for its whole dwell; any break starts it over.
 */
export function dwellStep(
  state: DwellState,
  reading: {
    readonly visibleRatio: number;
    readonly canSee: boolean;
    readonly now: number;
    readonly dwellMs: number;
  },
): { readonly state: DwellState; readonly event: DwellEvent } {
  if (state.seen) return { state, event: null };
  if (!reading.canSee || reading.visibleRatio < SEEN_VISIBLE_RATIO) {
    return state.since === null ? { state, event: null } : { state: DWELL_IDLE, event: "stop" };
  }
  if (state.since === null) {
    return { state: { since: reading.now, seen: false }, event: "start" };
  }
  if (reading.now - state.since >= reading.dwellMs) {
    return { state: { since: state.since, seen: true }, event: "seen" };
  }
  return { state, event: null };
}

/** How much of `item` lies inside `viewport`, from 0 to 1, along the vertical axis. */
export function visibleRatio(
  item: { readonly y: number; readonly height: number },
  viewport: { readonly y: number; readonly height: number },
): number {
  if (item.height <= 0) return 0;
  const top = Math.max(item.y, viewport.y);
  const bottom = Math.min(item.y + item.height, viewport.y + viewport.height);
  return Math.max(0, bottom - top) / item.height;
}
