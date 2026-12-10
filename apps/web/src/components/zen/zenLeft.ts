/**
 * How many cards are still to come: the queue without the card in view. With none in view yet,
 * the first is about to be, so the count is the same as the moment after. A card that left the
 * queue while shown is no part of it, so every item is still to come.
 */
export function zenLeft(
  items: ReadonlyArray<{ readonly key: string }>,
  currentKey: string | null,
): number {
  if (items.length === 0) return 0;
  const shown = currentKey === null ? items[0]!.key : currentKey;
  return items.some((item) => item.key === shown) ? items.length - 1 : items.length;
}
