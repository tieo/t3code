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
