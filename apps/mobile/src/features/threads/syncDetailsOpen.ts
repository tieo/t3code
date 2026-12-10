/**
 * Which thread's sync details sheet is open. It stays open only while that thread's sync row is
 * shown; once the row goes (the thread is live) or another thread is on screen, it closes, so a
 * later sync never reopens it by itself.
 */
export function syncDetailsOpenFor(
  openFor: string | null,
  threadKey: string,
  rowShown: boolean,
): string | null {
  return openFor === threadKey && rowShown ? openFor : null;
}
