/** Where a horizontal drag of `dx` pixels on a card `width` wide settles: past a third it moves on. */
export function zenSwipeResult(dx: number, width: number): -1 | 0 | 1 {
  if (width <= 0 || Math.abs(dx) < width / 3) return 0;
  return dx < 0 ? 1 : -1;
}
