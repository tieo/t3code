// A model that misses its end-of-turn token can go on writing the next conversation turn itself,
// in the envelope the provider uses for real user messages. That text is not an answer: if it
// stays in the transcript or the provider's history, the invented turn is read back as real.
const MARKER = /(?:\bclaude[ \t]+user[ \t]*)?<(?:USER_REQUEST|ADDITIONAL_METADATA)\b/g;
const FENCE_OPEN = /^[ ]{0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/;

const insideInlineCode = (line: string, index: number) =>
  (line.slice(0, index).match(/`/g)?.length ?? 0) % 2 === 1;

/** Offset of the first user-turn envelope marker outside fenced and inline code, or null. */
export function findFabricatedUserTurn(text: string): number | null {
  if (!text.includes("<")) return null;
  let fence: { readonly char: string; readonly length: number } | null = null;
  let lineStart = 0;
  for (const line of text.split("\n")) {
    const bare = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (fence !== null) {
      const close = FENCE_CLOSE.exec(bare);
      if (close !== null && close[1]![0] === fence.char && close[1]!.length >= fence.length) {
        fence = null;
      }
    } else {
      const open = FENCE_OPEN.exec(bare);
      if (open !== null) {
        fence = { char: open[1]![0]!, length: open[1]!.length };
      } else {
        for (const match of bare.matchAll(MARKER)) {
          const tag = match[0].lastIndexOf("<");
          if (!insideInlineCode(bare, match.index + tag)) return lineStart + match.index;
        }
      }
    }
    lineStart += line.length + 1;
  }
  return null;
}
