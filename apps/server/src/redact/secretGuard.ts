/**
 * Keeps token-shaped strings in tool output out of history and off screens.
 * Matching works on shape alone; `t3 redact` removes a specific known value.
 */
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";

const REDACTED = "[redacted]";

/** Cheap test for "could any pattern match"; most output fails it. */
const ANCHOR =
  /sk-|gh[pousr]_|github_pat_|glpat-|xox|AKIA|ASIA|AIza|npm_|hf_|_live_|_test_|whsec_|ya29\.|eyJ|[Bb]earer|uthorization|:\/\/|PRIVATE KEY|TOKEN|SECRET|PASSW|API_?KEY|ACCESS_KEY|--(?:token|password|api-key|client-secret)/;

/** Capture group 1 is context that stays; group 2 is replaced. */
const PATTERNS: ReadonlyArray<RegExp> = [
  /()(-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|(?![\s\S])))/g,
  // Lengths are low so a value the provider cut short still matches.
  // After a slash, a bare sk- is a slug in a web address.
  /(^|[^A-Za-z0-9_-])((?:(?<!\/)sk-|sk-(?=ant-|proj-|or-v1-))(?=[A-Za-z_-]*\d)[A-Za-z0-9_-]{12,}|(?:gh[pousr]_|npm_|hf_)[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|glpat-[A-Za-z0-9_-]{10,}|xox[abeoprs]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[A-Za-z0-9_-]{20,}|(?:(?:sk|rk|pk)_(?:live|test)|whsec)_[A-Za-z0-9]{10,}|ya29\.[A-Za-z0-9_-]{10,})/g,
  /(^|[^A-Za-z0-9_-])(eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]*)?)/g,
  /(\b(?:[Bb]earer|[Aa]uthorization["']?[ \t]*[:=][ \t]*["']?(?:Basic|Token|token))[ \t]+)((?=[A-Za-z._~+/=-]*\d)[A-Za-z0-9._~+/=-]{12,})/g,
  /(\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s/:@"']*:)((?![$<{*[])[^\s/@"']{3,}(?=@))/g,
  /((?:\b[A-Z0-9_]{0,40}(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE_KEY|ACCESS_KEY)[A-Z0-9_]{0,20}["']?[ \t]*[=:]|--(?:token|password|api-key|client-secret)[ =])[ \t]*["']?)((?![$<{*[/.~])(?=[A-Za-z._~+/=-]*\d)(?=[0-9._~+/=-]*[A-Za-z])[A-Za-z0-9._~+/=-]{12,})/g,
];

const ESCAPES = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[ -/]*[0-~])/g;

type Range = readonly [start: number, end: number];

function matches(text: string): Array<Range> {
  if (!ANCHOR.test(text)) return [];
  const found: Array<Range> = [];
  for (const pattern of PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      const start = match.index + match[1]!.length;
      found.push([start, start + match[2]!.length]);
    }
  }
  return found;
}

/** A wrapped line, with the quoting, continuation and diff marks around the break. */
const BREAKS = /(?:["'`][ \t]*\+?|\\)?[ \t]*\r?\n[\s>|+-]*["'`]?/g;
/** GitHub tokens have a fixed length, so they can be matched across lines without overreaching. */
const WHOLE_SHAPES = /gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{82}/g;
const PARTIAL_SHAPE =
  /(?:g(?:h(?:[pousr](?:_[A-Za-z0-9]{0,35})?)?)?|g(?:i(?:t(?:h(?:u(?:b(?:_(?:p(?:a(?:t(?:_[A-Za-z0-9_]{0,81})?)?)?)?)?)?)?)?)?)?)$/;
/** Longer than the longest shape with its breaks. */
const PARTIAL_WINDOW = 600;

interface View {
  readonly plain: string;
  /** Maps a range of `plain` back to the original text. */
  readonly raw: (range: Range) => Range;
}

/** `text` with every match of `pattern` taken out. */
function without(text: string, pattern: RegExp): View {
  let plain = "";
  // Where each kept slice starts, in the plain and in the original text.
  const slices: Array<readonly [plain: number, raw: number]> = [];
  let from = 0;
  const keep = (to: number) => {
    slices.push([plain.length, from]);
    plain += text.slice(from, to);
  };
  for (const gap of text.matchAll(pattern)) {
    keep(gap.index);
    from = gap.index + gap[0].length;
  }
  keep(text.length);
  const toRaw = (at: number) => {
    const slice = slices.findLast(([start]) => start <= at)!;
    return slice[1] + at - slice[0];
  };
  return { plain, raw: ([start, end]) => [toRaw(start), toRaw(end - 1) + 1] };
}

function wholeShapes(escapeless: View): Array<Range> {
  if (!escapeless.plain.includes("\n") || !escapeless.plain.includes("_")) return [];
  const joined = without(escapeless.plain, BREAKS);
  const ranges = Array.from(joined.plain.matchAll(WHOLE_SHAPES), (match) =>
    joined.raw([match.index, match.index + match[0].length]),
  );
  // A match ending inside a word joined a cut-off token with the next line's text.
  return ranges
    .filter(([, end]) => !/[A-Za-z0-9_]/.test(escapeless.plain[end] ?? ""))
    .map(escapeless.raw);
}

/** Ranges of `text` to replace, matched with terminal escapes taken out. */
function secretRanges(text: string): Array<Range> {
  const escapeless = without(text, ESCAPES);
  return [...matches(escapeless.plain).map(escapeless.raw), ...wholeShapes(escapeless)];
}

/** Where a fixed-length token starts that reaches past `shown`, or may still be completed. */
function openShapeStart(text: string, shown: number): number {
  const escapeless = without(text, ESCAPES);
  const crossing = wholeShapes(escapeless).find(([start, end]) => start < shown && end > shown);
  if (crossing !== undefined) return crossing[0];
  const offset = Math.max(0, escapeless.plain.length - PARTIAL_WINDOW);
  const joined = without(escapeless.plain.slice(offset), BREAKS);
  // A closing quote or `+` may be the first half of the next break.
  const open = joined.plain.replace(/["'`]?[ \t]*\+?\\?[ \t\r]*$/, "");
  const partial = PARTIAL_SHAPE.exec(open);
  if (partial === null) return shown;
  const [local] = joined.raw([partial.index, open.length]);
  const [start] = escapeless.raw([offset + local, offset + local + 1]);
  return /[A-Za-z0-9_]/.test(text[start - 1] ?? "") ? shown : Math.min(shown, start);
}

/** Replaces the ranges within `text` from `offset` on, and returns that part. */
function cut(text: string, ranges: Array<Range>, offset = 0): string {
  let out = "";
  let at = offset;
  for (const [start, end] of ranges.toSorted((a, b) => a[0] - b[0])) {
    if (end <= at) continue;
    if (start >= at) out += text.slice(at, start) + REDACTED;
    else if (at === offset) out += REDACTED;
    at = end;
  }
  return out + text.slice(at);
}

export function scrubSecrets(text: string): string {
  const ranges = secretRanges(text);
  return ranges.length === 0 ? text : cut(text, ranges);
}

function scrubValue(value: unknown): unknown {
  if (typeof value === "string") return scrubSecrets(value);
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    const next = value.map(scrubValue);
    return next.some((entry, index) => entry !== value[index]) ? next : value;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  let changed: Record<string, unknown> | undefined;
  for (const [key, entry] of Object.entries(value)) {
    const next = scrubValue(entry);
    if (next !== entry) (changed ??= { ...(value as Record<string, unknown>) })[key] = next;
  }
  return changed ?? value;
}

/** Scrubs any value made of plain objects, such as a provider log record. */
export const scrubDeep = <A>(value: A): A => scrubValue(value) as A;

/** What the user and the agent wrote stays as written; tool records are scrubbed. */
function scrubEvent(event: OrchestrationV2DomainEvent): OrchestrationV2DomainEvent {
  switch (event.type) {
    case "turn-item.updated":
      switch (event.payload.type) {
        case "user_message":
        case "assistant_message":
        case "reasoning":
          return event;
        default:
          return scrubDeep(event);
      }
    case "node.updated":
    case "runtime-request.updated":
    case "subagent.updated":
      return scrubDeep(event);
    default:
      return event;
  }
}

export function scrubEvents(
  events: ReadonlyArray<OrchestrationV2DomainEvent>,
): ReadonlyArray<OrchestrationV2DomainEvent> {
  const next = events.map(scrubEvent);
  return next.some((event, index) => event !== events[index]) ? next : events;
}

/** Context kept so a pattern still sees what preceded a new chunk. */
const CONTEXT_CHARS = 256;
/** An unbroken run longer than this is shown without waiting for its end. */
const MAX_HELD_CHARS = 4096;
const KEY_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g;
const KEY_END = /-----END [A-Z0-9 ]*PRIVATE KEY-----/;

export interface SecretStreamState {
  readonly context: string;
  /** Not yet shown: the last word, which may still grow into a secret. */
  readonly held: string;
  readonly insideKey: boolean;
}

export const EMPTY_SECRET_STREAM: SecretStreamState = {
  context: "",
  held: "",
  insideKey: false,
};

/** Splits streamed output into the part that is safe to show and the part to wait on. */
export function pushSecretStream(
  state: SecretStreamState,
  chunk: string,
  end = false,
): { readonly state: SecretStreamState; readonly text: string } {
  let buffer = state.held + chunk;
  if (state.insideKey) {
    const closed = KEY_END.exec(buffer);
    if (closed === null) {
      return { state: { ...state, held: buffer.slice(-64) }, text: "" };
    }
    buffer = buffer.slice(closed.index + closed[0].length);
  }
  let length = buffer.length;
  if (!end) {
    while (length > 0 && !/\s/.test(buffer[length - 1]!)) length--;
    // Counters and progress dots have no letters and show at once.
    if (!/[A-Za-z]/.test(buffer.slice(length).replace(ESCAPES, ""))) length = buffer.length;
    if (buffer.length - length > MAX_HELD_CHARS) length = buffer.length - CONTEXT_CHARS;
    const open = openShapeStart(state.context + buffer, state.context.length + length);
    length = Math.max(0, open - state.context.length);
  }
  const shown = state.context + buffer.slice(0, length);
  const text = cut(shown, secretRanges(shown), state.context.length);
  const begin = [...shown.matchAll(KEY_BEGIN)].at(-1);
  const insideKey = begin !== undefined && !KEY_END.test(shown.slice(begin.index));
  return {
    state: {
      context: insideKey ? "" : shown.slice(-CONTEXT_CHARS),
      held: buffer.slice(length),
      insideKey,
    },
    text,
  };
}
