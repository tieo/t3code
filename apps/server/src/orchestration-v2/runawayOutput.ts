// A model can degenerate into emitting one short chunk forever ("<br>", "\n\n", "..."), which
// never ends the turn and keeps every client re-rendering the growing message. Prose, code and
// tables vary within this window; only such a loop repeats one unit for all of it.
const WINDOW = 1_600;
const MAX_UNIT = 24;

/** Whether the text ends in the same unit of at most 24 characters repeated over 1,600 characters, whitespace ignored, or in 1,600+ trailing whitespace characters. */
export function endsInRunawayRepetition(text: string): boolean {
  if (text.length < WINDOW) return false;
  const rawTail = text.slice(-WINDOW * 4);
  // Stripping whitespace below would erase a pure-whitespace loop, so check the trailing run first.
  if (rawTail.length - rawTail.replace(/\s+$/, "").length >= WINDOW) return true;
  const tail = rawTail.replace(/\s+/g, "");
  if (tail.length < WINDOW) return false;
  const window = tail.slice(-WINDOW);
  for (let unit = 1; unit <= MAX_UNIT; unit++) {
    let periodic = true;
    for (let i = unit; i < window.length; i++) {
      if (window.charCodeAt(i) !== window.charCodeAt(i - unit)) {
        periodic = false;
        break;
      }
    }
    if (periodic) return true;
  }
  return false;
}
