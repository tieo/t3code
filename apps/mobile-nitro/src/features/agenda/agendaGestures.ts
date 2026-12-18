/** A vertical or horizontal swipe on an opened item moves through the stream. */
export const ITEM_SWIPE_DP = 72;
export function itemSwipe(dx: number, dy: number): "next" | "previous" | null {
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  if (ax > ay) {
    if (ax < ITEM_SWIPE_DP || ax < ay * 1.5) return null;
    return dx < 0 ? "next" : "previous";
  }
  if (ay < ITEM_SWIPE_DP || ay < ax * 1.5) return null;
  return dy < 0 ? "next" : "previous";
}

/** The tick under a finger that rested on tick `anchor` and moved `translationY` since. */
export function scrubIndex(anchor: number, translationY: number, pitch: number, count: number) {
  if (count <= 0) return null;
  const moved = Math.round(translationY / Math.max(1, pitch));
  return Math.min(count - 1, Math.max(0, anchor + moved));
}

/** Pitch of the track's ticks so every tick fits the height beside the list. */
export function trackPitch(count: number, availableHeight: number) {
  if (count <= 0) return 8;
  return Math.min(8, Math.max(2, availableHeight / count));
}

const SECTION_HEAD_DP = 44;
const ROW_DP = 78;
export type ScrollRow = { readonly key: string; readonly head: boolean };

/**
 * The first row in view at a scroll offset, from estimated heights (a section head 44 dp, a row
 * 78 dp). The lit tick only follows this approximately, never a row's exact position.
 */
export function firstVisibleKey(rows: readonly ScrollRow[], offset: number) {
  let top = 0;
  let last: string | null = null;
  for (const row of rows) {
    const height = row.head ? SECTION_HEAD_DP : ROW_DP;
    if (!row.head) {
      last = row.key;
      if (top + height > offset) return row.key;
    }
    top += height;
  }
  return last;
}
