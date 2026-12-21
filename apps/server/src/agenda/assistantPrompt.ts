// What the Agenda assistant's model reads and how its answer becomes a result. The layout is the
// pack's contract with Codeguard (codeguard agenda-assistant/eval/prompt.mjs and resolve.mjs): the
// pack's examples are rendered with it, so any change here changes what the pack was calibrated on.
import {
  type AgendaAssistantInput,
  AgendaAssistantLineVerdict,
  type AgendaAssistantPack,
  type AgendaAssistantResult,
} from "@t3tools/contracts";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { extractAgenda } from "./Extraction.ts";
import type { MatchHistory } from "./assistantHistory.ts";
import { cardAnswerTarget } from "./cardAnswer.ts";

const MESSAGE_LIMIT = 4_000;
const ASK_CONTEXT_LIMIT = 600;
const ASK_CONTEXT_MESSAGES = 2;
const QUOTE_LIMIT = 120;
const LINE_LIMIT = 300;
export const RECENTLY_CLOSED_LIMIT = 15;
const LIKELY_ITEMS = 5;
const MAX_PER_LIST = 16;
const ETA_HORIZON_MS = 60 * 24 * 60 * 60 * 1000;
const TURN_TEXT_LIMIT = 200_000;

/**
 * How many of a turn's messages, oldest first, one pass reads: up to TURN_TEXT_LIMIT characters,
 * so a larger run is read in consecutive passes, always at least one message. One message counts
 * at most what the prompt shows of it.
 */
export function turnSliceLength(messages: ReadonlyArray<StoredMessage>): number {
  let total = 0;
  let fit = 0;
  while (
    fit < messages.length &&
    (total += Math.min(messages[fit]!.text.length, MESSAGE_LIMIT)) <= TURN_TEXT_LIMIT
  ) {
    fit += 1;
  }
  return Math.max(fit, Math.min(1, messages.length));
}

/** An ISO date-time the model wrote; one without a zone is UTC. Anything else is no time. */
function isoTime(value: unknown): DateTime.Utc | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:?\d\d)?$/.test(text)) return null;
  const parsed = DateTime.make(/(Z|[+-]\d\d:?\d\d)$/.test(text) ? text : `${text}Z`);
  return Option.isSome(parsed) ? DateTime.toUtc(parsed.value) : null;
}
// A long message not the user's keeps its lead and what it waits on; the middle, mostly tables and
// logs, was most of what each turn pass wrote to the cache.
const AGENT_HEAD = 1_200;
const AGENT_TAIL = 800;

const day = (iso: string) => iso.slice(0, 16).replace("T", " ");
const quote = (text: string, limit = QUOTE_LIMIT) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return JSON.stringify(flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat);
};

/** The pack as one system prompt: instructions, then the output format, then the examples. */
export function renderSystem(pack: AgendaAssistantPack): string {
  const parts = [
    pack.instructions.trim(),
    "# Output format",
    pack.outputFormat.trim(),
    "# Examples",
  ];
  pack.examples.forEach((example, index) => {
    parts.push(
      `## Example ${index + 1}${example.note ? `: ${example.note}` : ""}\nInput:\n${example.input.trimEnd()}\nOutput:\n${JSON.stringify(example.output)}`,
    );
  });
  return `${parts.join("\n\n")}\n`;
}

/**
 * One call's input, slowest-changing block first so a call shares the longest prefix with the one
 * before it: every open item's first line, the items like the new text and the thread's own items
 * with every line, recently closed matches, the thread's open entries, code facts, the messages.
 */
const minute = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`;

/**
 * An item's state as the model reads it: what the owning session last said of it and its
 * estimate; an item nobody reported on is `open` (or waiting until a time).
 */
/** An item the agent promised unasked reads "promised, …", so its own "done" can settle it. */
export function itemStateText(
  item: {
    readonly origin?: string;
    readonly asks?: number;
    readonly workState: string | null;
    readonly blockedOn: string | null;
    readonly waitUntil: string | null;
    readonly etaAt: string | null;
    readonly etaStatus: string;
    readonly etaSince: string | null;
  },
  at: string,
): string {
  const text = workStateText(item, at);
  return item.origin === "promise" && !item.asks ? `promised, ${text}` : text;
}

function workStateText(item: Parameters<typeof itemStateText>[0], at: string): string {
  if (item.workState === null) {
    return item.waitUntil !== null && item.waitUntil > at
      ? `waiting until ${minute(item.waitUntil)}`
      : "open";
  }
  if (item.workState === "needs_user") return "needs you";
  const head =
    item.workState === "blocked" ? `blocked on ${item.blockedOn ?? "something"}` : "in progress";
  const passed = item.etaAt !== null && item.etaAt <= at;
  if (item.etaStatus === "stated" && item.etaAt !== null && !passed) {
    return `${head}, eta ${minute(item.etaAt)}`;
  }
  if ((item.etaStatus === "stated" && passed) || item.etaStatus === "overdue") {
    return `${head}, eta overdue since ${minute(item.etaSince ?? item.etaAt ?? at)}`;
  }
  return item.etaStatus === "asked" ? `${head}, eta asked` : `${head}, no eta`;
}

/** Every open item's first line: changes only when an item is made or closed. */
function renderOpenItems(input: Pick<AgendaAssistantInput, "items">): string {
  const out = ["OPEN ITEMS"];
  if (input.items.length === 0) out.push("(none)");
  for (const item of input.items) {
    out.push(
      `${item.id} · ${quote(item.lines[0] ?? item.quote)} · asks ${item.asks} · ${item.state}`,
    );
  }
  return `${out.join("\n")}\n`;
}

/**
 * One live call as the provider caches it: the pack and then the open items in the system prompt,
 * everything that changes per call in the message, so calls between two item changes read both
 * from the cache.
 */
export function renderCall(
  pack: AgendaAssistantPack,
  input: AgendaAssistantInput,
  context?: { readonly images: ReadonlySet<string> },
) {
  return {
    system: `${renderSystem(pack)}\n# The open items now\n\n${renderOpenItems(input)}`,
    user: renderInput(input, { withItems: false, context }),
  };
}

export function renderInput(
  input: AgendaAssistantInput,
  {
    withItems = true,
    context,
  }: {
    readonly withItems?: boolean;
    readonly context?: { readonly images: ReadonlySet<string> } | undefined;
  } = {},
): string {
  const out: string[] = [];
  const none = (list: ReadonlyArray<unknown>) => {
    if (list.length === 0) out.push("(none)");
  };
  const everyLine = (items: AgendaAssistantInput["items"]) => {
    none(items);
    for (const item of items) {
      (item.lines.length > 0 ? item.lines : [item.quote]).forEach((line, index) =>
        out.push(`${item.id}.${index + 1} · ${quote(line, LINE_LIMIT)}`),
      );
    }
  };
  if (withItems) out.push(renderOpenItems(input).trimEnd(), "");
  out.push("OPEN ITEMS LIKE THE NEW TEXT, every line");
  everyLine(input.items.filter((item) => item.likely));
  out.push("", "RECENTLY CLOSED");
  none(input.closed);
  for (const item of input.closed) {
    out.push(
      `${item.id} · ${quote(item.quote)} · ${item.resolution} ${day(item.closedAt).slice(0, 10)}`,
    );
  }
  out.push("", `THREAD ${input.thread.title}`.trimEnd());
  out.push("its open items, every line:");
  everyLine(input.items.filter((item) => item.here));
  const renderDecision = (decision: AgendaAssistantInput["thread"]["decisions"][number]) => {
    out.push(`${decision.id} · ${quote(decision.quote, LINE_LIMIT)}`);
    (decision.options ?? []).forEach((option, index) => {
      out.push(`  ${decision.id}.${index + 1} · ${quote(option.label, 200)}`);
    });
  };
  const own = input.thread.decisions.filter((decision) => decision.elsewhere === undefined);
  const elsewhere = input.thread.decisions.filter((decision) => decision.elsewhere !== undefined);
  out.push("pending decisions:");
  none(own);
  own.forEach(renderDecision);
  // Only when there are any, so a call without them reads as the pack was calibrated on.
  if (elsewhere.length > 0) {
    out.push("pending decisions of other threads like the new text:");
    for (const decision of elsewhere) {
      renderDecision(decision);
      out.push(`  in ${quote(decision.elsewhere ?? "", 120)}`);
    }
  }
  out.push("answers waiting to be read:");
  none(input.thread.answers);
  for (const answer of input.thread.answers) {
    out.push(`${answer.id} · ${quote(answer.quote, LINE_LIMIT)}`);
  }
  out.push("", "CODE FACTS");
  none(input.facts);
  for (const fact of input.facts) out.push(`${fact.id} · ${fact.text}`);
  out.push("", `PASS ${input.pass}`, "", "MESSAGES");
  for (const message of input.messages) {
    const limit = message.context && input.pass === "ask" ? ASK_CONTEXT_LIMIT : MESSAGE_LIMIT;
    out.push(
      `[${message.id}] ${message.who}${context?.images.has(message.id) ? " (image attached)" : ""} · ${day(message.at)}${message.context ? " (context)" : ""}`,
    );
    const text = message.text;
    if (context && input.pass === "ask" && message.context) {
      out.push(text.length > 2000 ? text.slice(0, 500) + " … " + text.slice(-1500) : text, "");
      continue;
    }
    const long =
      message.who !== "user" && !message.context && text.length > AGENT_HEAD + AGENT_TAIL + 200;
    out.push(
      long
        ? `${text.slice(0, AGENT_HEAD)} … ${text.slice(-AGENT_TAIL)}`
        : text.length > limit
          ? `${text.slice(0, limit)}…`
          : text,
      "",
    );
  }
  return `${out.join("\n").trimEnd()}\n`;
}

export const wordsOf = (text: string) =>
  new Set(
    (text.toLowerCase().match(/[a-zäöüß0-9]{4,}/g) ?? []).map((word) => word.replace(/s$/, "")),
  );

/**
 * The candidates whose lines share the most rare words with `text`: each shared word weighs
 * log(texts / texts having it), over the candidates and the background, and one needs a score
 * over `min`.
 */
export function likelyItems<T extends { readonly lines: ReadonlyArray<string> }>(
  items: ReadonlyArray<T>,
  text: string,
  limit = LIKELY_ITEMS,
  min = 2,
  /** More texts that count toward how rare a word is, so a short candidate list still ranks. */
  background: ReadonlyArray<string> = [],
): ReadonlyArray<T> {
  const want = wordsOf(text);
  const bags = items.map((item) => wordsOf(item.lines.join(" ")));
  const df = new Map<string, number>();
  for (const bag of [...bags, ...background.map(wordsOf)]) {
    for (const word of bag) df.set(word, (df.get(word) ?? 0) + 1);
  }
  const documents = items.length + background.length;
  return items
    .map((item, index) => ({
      item,
      score: [...bags[index]!]
        .filter((word) => want.has(word))
        .reduce((sum, word) => sum + Math.log(documents / df.get(word)!), 0),
    }))
    .filter((entry) => entry.score > min)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((entry) => entry.item);
}

/** The model's JSON: the object itself, or the outermost object of a fenced or wrapped answer. */
export function parseAnswer(text: string): unknown {
  const raw = text.trim();
  try {
    return JSON.parse(raw);
  } catch {
    const start = raw.indexOf("{");
    const end = raw.lastIndexOf("}");
    if (start < 0 || end <= start) throw new Error("no JSON object in the answer");
    return JSON.parse(raw.slice(start, end + 1));
  }
}

const fold = (text: string) => text.replace(/[’‘]/g, "'").replace(/[“”]/g, '"');

/**
 * Where `quote` stands in `text`: exactly, else with runs of whitespace, typographic quotes and
 * letter case made equal, else word by word allowing a dropped or retyped word. The offsets are
 * always the original text's, so what the Agenda shows is still the author's words.
 */
export function locate(
  text: string,
  wanted: unknown,
): { start: number; end: number; how: "exact" | "normalized" | "fuzzy" } | null {
  if (typeof wanted !== "string" || wanted.trim() === "") return null;
  const at = text.indexOf(wanted);
  if (at >= 0) return { start: at, end: at + wanted.length, how: "exact" };
  const map: number[] = [];
  let flat = "";
  for (let index = 0; index < text.length; index++) {
    const char = fold(text[index]!);
    if (/\s/.test(char)) {
      if (flat.endsWith(" ")) continue;
      flat += " ";
    } else {
      flat += char;
    }
    map.push(index);
  }
  const want = fold(wanted).replace(/\s+/g, " ").trim();
  let found = flat.indexOf(want);
  if (found < 0) found = flat.toLowerCase().indexOf(want.toLowerCase());
  if (found < 0) return fuzzy(text, wanted);
  return { start: map[found]!, end: map[found + want.length - 1]! + 1, how: "normalized" };
}

const MARKDOWN_LINK = /\[[^\]]*\]\(\s*<?([^)\s>]+)>?[^)]*\)/;
const BARE_URL = /(?:https?|file):\/\/[^\s)\]>"'`]+/;
const BARE_PATH = /(?<![\w:/.])(?:[A-Za-z]:[\\/]|~\/|\.{1,2}\/|\/)[\w.~@%+-]+(?:[\\/][\w.~@%+-]+)*/;

/**
 * The first link target in text[start, end), else in the rest of that line up to `limit` (the
 * next option's start): a markdown target, a bare URL or a bare path, as written.
 */
export function hrefIn(
  text: string,
  start: number,
  end: number,
  limit = text.length,
): string | undefined {
  const first = (part: string) => {
    let best: { readonly index: number; readonly href: string } | null = null;
    for (const [pattern, group] of [
      [MARKDOWN_LINK, 1],
      [BARE_URL, 0],
      [BARE_PATH, 0],
    ] as const) {
      const match = pattern.exec(part);
      const href = match?.[group];
      if (match !== null && href !== undefined && (best === null || match.index < best.index)) {
        best = { index: match.index, href };
      }
    }
    return best?.href.replace(/[.,;:!?)]+$/, "");
  };
  const inside = first(text.slice(start, end));
  if (inside) return inside;
  const eol = text.indexOf("\n", end);
  return first(text.slice(end, Math.min(limit, eol < 0 ? text.length : eol))) || undefined;
}

/** `{ certainty }` in percent when the label says Recommended, null without a number. */
export function recommendedIn(label: string): { readonly certainty: number | null } | undefined {
  if (!/recommended/i.test(label)) return undefined;
  const match = /(\d{1,3}(?:[.,]\d+)?)\s?%/.exec(label);
  return { certainty: match?.[1] === undefined ? null : Number(match[1].replace(",", ".")) };
}

const ORDINALS: Readonly<Record<string, number>> = {
  first: 0,
  "1st": 0,
  erste: 0,
  ersten: 0,
  erster: 0,
  second: 1,
  "2nd": 1,
  zweite: 1,
  zweiten: 1,
  zweiter: 1,
  third: 2,
  "3rd": 2,
  dritte: 2,
  dritten: 2,
  dritter: 2,
  fourth: 3,
  "4th": 3,
  vierte: 3,
  vierten: 3,
  fifth: 4,
  "5th": 4,
  fünfte: 4,
  fünften: 4,
};
const optionCore = (label: string) =>
  fold(label)
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\([^)]*\)/g, " ")
    .replace(/^\s*[A-Za-z0-9][).:]\s+/, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
const contentWords = (text: string) => new Set(text.match(/[\p{L}\p{N}]{4,}/gu) ?? []);

/**
 * The option the user's words pick: words of its label, or a position ("the second", "option 3",
 * "B"); null when nothing resolves to exactly one option.
 */
export function pickOption<T extends { readonly label: string }>(
  said: unknown,
  options: ReadonlyArray<T> | undefined,
): T | null {
  const wanted = optionCore(String(said ?? "").replace(/^[\s"'`]+|[\s"'`.!?]+$/g, ""));
  if (!wanted || options === undefined || options.length === 0) return null;
  const labels = options.map((option) => optionCore(option.label));
  if (wanted.length >= 3) {
    const hit = options.filter(
      (_, index) =>
        labels[index]!.length >= 3 &&
        (labels[index]!.includes(wanted) || wanted.includes(labels[index]!)),
    );
    if (hit.length === 1) return hit[0]!;
    const want = contentWords(wanted);
    const score = labels.map((label) => {
      const words = contentWords(label);
      return want.size > 0 ? [...want].filter((word) => words.has(word)).length / want.size : 0;
    });
    const top = Math.max(...score);
    if (top >= 0.6 && score.filter((value) => value === top).length === 1) {
      return options[score.indexOf(top)]!;
    }
  }
  const words = wanted.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  // An ordinal names a position only in a short quote or beside option/one/variant/choice.
  const short = words.length <= 4;
  const beside = (index: number) =>
    /^(option|one|variant|choice)$/.test(words[index - 1] ?? "") ||
    /^(option|one|variant|choice|number)$/.test(words[index + 1] ?? "");
  const ordinal = words.findIndex(
    (word, index) => Object.hasOwn(ORDINALS, word) && (short || beside(index)),
  );
  const letter = (key: string) => {
    const marked = options.findIndex((option) =>
      new RegExp(`^\\s*${key}[).:]\\s`, "i").test(
        fold(option.label).replace(/^\[[^\]]*\]\([^)]*\)\s*/, ""),
      ),
    );
    return marked >= 0 ? marked : /\d/.test(key) ? Number(key) - 1 : key.charCodeAt(0) - 97;
  };
  let index: number | null = ordinal >= 0 ? (ORDINALS[words[ordinal]!] ?? null) : null;
  if (index === null) {
    const named =
      /^(?:(?:option|variant|variante|choice|number|nr|no|#)\s*)?([a-e]|[1-5])$/i.exec(wanted) ??
      /\b(?:option|variant|variante|choice|number|nr)\s*([a-e]|[1-5])\b/i.exec(wanted);
    // In a longer quote a capital letter at its end names the option ("..., then B").
    const tail = /(?:^|[\s,;:])([A-E])[.!?)]?\s*$/.exec(String(said ?? "").trim());
    const key = (named ?? tail)?.[1]?.toLowerCase();
    if (key !== undefined) index = letter(key);
  }
  return index !== null && options[index] !== undefined ? options[index]! : null;
}

const tokens = (text: string) =>
  [...text.matchAll(/[\p{L}\p{N}]+/gu)].map((match) => ({
    word: match[0].toLowerCase(),
    start: match.index,
    end: match.index + match[0].length,
  }));

/** Equal, or at most two letters apart for words of four letters or more. */
function near(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.min(a.length, b.length) < 4 || Math.abs(a.length - b.length) > 2) return false;
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(
        previous[j]! + 1,
        row[j - 1]! + 1,
        previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    previous = row;
  }
  return previous[b.length]! <= 2;
}

/** The span whose words match at least 80 % of the quote's words in order. */
function fuzzy(text: string, wanted: string) {
  const want = tokens(wanted);
  if (want.length < 3) return null;
  const have = tokens(text);
  let best: { score: number; start: number; end: number } | null = null;
  for (let i = 0; i < have.length; i++) {
    if (!near(have[i]!.word, want[0]!.word) && !near(have[i]!.word, want[1]!.word)) continue;
    for (
      let length = Math.max(1, want.length - 2);
      length <= want.length + 2 && i + length <= have.length;
      length++
    ) {
      const window = have.slice(i, i + length);
      const lcs = Array.from({ length: want.length + 1 }, () =>
        new Array<number>(length + 1).fill(0),
      );
      for (let a = 1; a <= want.length; a++) {
        for (let b = 1; b <= length; b++) {
          lcs[a]![b] = near(want[a - 1]!.word, window[b - 1]!.word)
            ? lcs[a - 1]![b - 1]! + 1
            : Math.max(lcs[a - 1]![b]!, lcs[a]![b - 1]!);
        }
      }
      const score = lcs[want.length]![length]! / Math.max(want.length, length);
      if (best === null || score > best.score) {
        best = { score, start: window[0]!.start, end: window.at(-1)!.end };
      }
    }
  }
  return best !== null && best.score >= 0.8
    ? { start: best.start, end: best.end, how: "fuzzy" as const }
    : null;
}

export interface ResolveContext {
  readonly pool?: ReadonlyArray<PoolItem>;
  readonly pass: "ask" | "turn";
  readonly messages: ReadonlyMap<
    string,
    {
      readonly id: string;
      readonly text: string;
      readonly who: string;
      readonly context?: boolean;
      readonly at?: string;
    }
  >;
  readonly items: ReadonlyMap<string, string>;
  readonly decisions: ReadonlyMap<string, string>;
  readonly answers: ReadonlyMap<string, string>;
  readonly facts: ReadonlyMap<string, string>;
  /** A decision label's options, for the option an answer picks. */
  readonly decisionOptions?: ReadonlyMap<
    string,
    ReadonlyArray<{ readonly id: string; readonly label: string }>
  >;
  /** Labels of RECENTLY CLOSED items: these take only a reopen. */
  readonly closed: ReadonlySet<string>;
}

export interface Resolved {
  readonly result: AgendaAssistantResult | null;
  readonly errors: ReadonlyArray<string>;
  readonly warnings: ReadonlyArray<string>;
  readonly normalized: number;
  readonly deferred: number;
}

const LISTS = [
  "requests",
  "drops",
  "waives",
  "answers",
  "pending",
  "done",
  "evidence",
  "ends",
  "waits",
  "states",
  "etas",
  "promises",
  "findings",
] as const;

const isLineVerdict = Schema.is(AgendaAssistantLineVerdict);

type Loose = Record<string, unknown>;
const entries = (value: unknown): ReadonlyArray<Loose> =>
  Array.isArray(value)
    ? value.map((entry) => (typeof entry === "object" && entry !== null ? (entry as Loose) : {}))
    : [];
const str = (value: unknown) => (typeof value === "string" ? value : undefined);

type AgendaRequest = AgendaAssistantResult["requests"][number];

const deadline =
  /^by (?:today|tomorrow|tonight|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|[0-9]{4}-[0-9]{2}-[0-9]{2})$/iu;

const platform = /^on (?:Linux|Windows|macOS|Android|iOS|FreeBSD)(?: [0-9]+(?:\.[0-9]+)*)?$/iu;

// Only recover an omitted deadline after every stored clause matches at its original offset.
export function groupedScope(
  request: AgendaRequest,
  source: string,
  pool: ReadonlyArray<PoolItem> | undefined,
): AgendaRequest | null {
  const { match, lines, kind } = request;
  if (kind !== "work" || !match || match.relation === "reopen" || lines.length < 2) return request;
  const old = pool?.find((item) => item.ref === match.itemId && item.state === "open")?.lines;
  if (!old || old.length < 2 || old.some((line) => !line)) return request;
  const extra = lines.length === old.length + 1;
  if (!extra && old.length !== lines.length) return request;
  const text = source.trim().replace(/[.]$/, "");
  const base = old.join(" and ");
  if (text !== base && !text.startsWith(base + " ")) return request;
  const offset = source.indexOf(text);
  let start = offset;
  for (const [i, line] of old.entries()) {
    const span = lines[i]!;
    if (span.start !== start || (i < old.length - 1 && span.end !== start + line.length))
      return request;
    start += line.length + " and ".length;
  }
  const last = lines[old.length - 1]!;
  const end = offset + text.length;
  const oldEnd = offset + base.length;
  if (last.end < oldEnd) return request;
  const tail = lines[old.length];
  if (tail && (last.end !== oldEnd || tail.start !== oldEnd + 1 || tail.end < end)) return request;
  if (text === base) return { ...request, match: { ...match, relation: "repeat" } };
  const quoted = !extra && match.relation === "refines" && last.end >= end;
  if (!quoted && !deadline.test(text.slice(base.length + 1))) return null;
  return {
    ...request,
    match: { ...match, relation: "refines" },
    lines: [{ start: quoted ? last.start : oldEnd + 1, end }],
  };
}

function joinSplitRepeat(requests: AgendaRequest[], ctx: ResolveContext): AgendaRequest[] {
  const first = requests[0];
  const match = first?.match;
  if (!first || match?.relation !== "repeat" || !ctx.pool) return requests;
  const owner = ctx.pool.find((item) => item.state === "open" && item.ref === match.itemId);
  if (!owner || owner.lines.length !== requests.length) return requests;
  const message = [...ctx.messages.values()].find((m) => m.id === first.messageId);
  if (!message) return requests;
  const base = owner.lines.join(" and ");
  const text = message.text.trim().replace(/[.]$/, "");
  const changed = text !== base;
  if (changed) {
    const tail = text.slice(base.length + 1);
    if (!text.startsWith(base + " ") || !(deadline.test(tail) || platform.test(tail)))
      return requests;
  }
  const offset = message.text.indexOf(text);
  let start = offset;
  for (const [i, line] of owner.lines.entries()) {
    const request = requests[i]!;
    if (
      request.kind !== "work" ||
      request.messageId !== first.messageId ||
      request.lines.length !== 1 ||
      (i > 0 && request.match)
    )
      return requests;
    const span = request.lines[0]!;
    const end =
      changed && i === owner.lines.length - 1 ? offset + text.length : start + line.length;
    if (!line || span.start !== start || span.end !== end) return requests;
    const quoted = message.text.slice(start, end);
    // A detached clause may belong to a different open request.
    if (
      i > 0 &&
      ctx.pool.some(
        (other) =>
          other !== owner &&
          other.state === "open" &&
          (other.lines.includes(line) || other.lines.includes(quoted)),
      )
    )
      return requests;
    start = span.end + " and ".length;
  }
  if (changed) {
    return [{ ...first, match: { ...match, relation: "refines" }, lines: requests.at(-1)!.lines }];
  }
  return [{ ...first, lines: requests.flatMap((request) => request.lines) }];
}

// Use the original spans throughout. Removing a duplicate must never create a new sole owner.
function separateRepeats(
  requests: AgendaAssistantResult["requests"],
  errors: string[],
  warnings: string[],
) {
  type Line = (typeof requests)[number]["lines"][number];
  const spans = new Map<string, Array<{ itemId: string; line: Line; sole: boolean }>>();
  for (const { match, messageId, lines } of requests) {
    if (match?.relation !== "repeat") continue;
    for (const line of lines) {
      const key = JSON.stringify([messageId, line.start, line.end]);
      const entries = spans.get(key) ?? [];
      entries.push({ itemId: match.itemId, line, sole: lines.length === 1 });
      spans.set(key, entries);
    }
  }
  const remove = new Set<Line>();
  for (const entries of spans.values()) {
    if (new Set(entries.map((entry) => entry.itemId)).size < 2) continue;
    const owners = entries.filter((entry) => entry.sole);
    if (owners.length !== 1) {
      errors.push("repeat clause has ambiguous ownership");
      continue;
    }
    for (const entry of entries) {
      if (entry.itemId !== owners[0]!.itemId) remove.add(entry.line);
    }
  }
  const starts = new Set<string>();
  const resolved = requests.map((request) => {
    if (request.match?.relation !== "repeat") return request;
    const lines = request.lines.filter((line) => !remove.has(line));
    const first = lines[0];
    if (!first) {
      errors.push("repeat has no independent clause");
      return request;
    }
    const key = JSON.stringify([request.messageId, first.start]);
    if (starts.has(key)) errors.push("repeat first offsets collide");
    starts.add(key);
    return { ...request, lines };
  });
  if (remove.size && !errors.length)
    warnings.push("duplicate repeat spans retained only on their sole owner");
  return resolved;
}

/**
 * The model's answer as a result: labels back to ids, every quote to offsets in its message. Any
 * unknown label, unfound quote, wrong author or list over MAX_PER_LIST refuses all of it.
 */
export function resolveAnswer(answer: unknown, ctx: ResolveContext): Resolved {
  const errors: string[] = [];
  const warnings: string[] = [];
  let normalized = 0;
  if (typeof answer !== "object" || answer === null || Array.isArray(answer)) {
    return { result: null, errors: ["answer is not an object"], warnings, normalized, deferred: 0 };
  }
  const body = answer as Loose;
  for (const key of LISTS) {
    const list = body[key] ?? [];
    if (!Array.isArray(list)) errors.push(`${key} is not a list`);
    else if (list.length > MAX_PER_LIST) {
      errors.push(`${key} has ${list.length} entries, more than ${MAX_PER_LIST}`);
    }
  }
  const sources = [...ctx.messages.values()];
  const internalTurn =
    ctx.pass === "turn" &&
    sources.some((source) => source.who === "other") &&
    !sources.some((source) => source.who === "user");
  const message = (label: unknown, where: string) => {
    const found = typeof label === "string" ? ctx.messages.get(label) : undefined;
    if (found === undefined) errors.push(`${where}: unknown message ${JSON.stringify(label)}`);
    return found;
  };
  // The input shows an item's lines as i4.2; the model sometimes names the line for the item.
  const id = (
    map: ReadonlyMap<string, string>,
    label: unknown,
    where: string,
    kind: string,
  ): string => {
    const key = String(label);
    const found =
      map.get(key) ?? (kind === "item" ? map.get(key.replace(/\.\d+$/, "")) : undefined);
    if (found === undefined) errors.push(`${where}: unknown ${kind} ${JSON.stringify(label)}`);
    return found ?? "";
  };
  // Prompt positions are contiguous. Stored IDs can have gaps after a
  // duplicate refinement, so resolve against the exact lines shown.
  const storedLine = (itemId: string, value: unknown, where: string) => {
    const ids = ctx.pool?.find((item) => item.ref === itemId)?.lineIds;
    if (!ids) return typeof value === "number" ? value : String(value);
    const position = typeof value === "string" && /^[1-9]\d*$/.test(value) ? Number(value) : value;
    const lineId =
      typeof position === "number" && Number.isSafeInteger(position)
        ? ids[position - 1]
        : undefined;
    if (lineId === undefined) errors.push(`${where}: unknown line position`);
    return lineId ?? 0;
  };
  const cut = (
    from: { readonly id: string; readonly text: string } | undefined,
    wanted: unknown,
    where: string,
    hit = from && locate(from.text, wanted),
  ) => {
    if (from === undefined || hit === undefined) return { start: 0, end: 0 };
    if (hit === null) {
      errors.push(
        `${where}: quote not in ${from.id}: ${JSON.stringify(String(wanted).slice(0, 80))}`,
      );
      return { start: 0, end: 0 };
    }
    if (hit.how !== "exact") normalized++;
    return { start: hit.start, end: hit.end };
  };
  const about = (label: unknown, where: string) => {
    if (label === undefined || label === null || label === "") return {};
    const key = String(label);
    const found = ctx.items.get(key) ?? ctx.items.get(key.replace(/\.\d+$/, ""));
    if (found === undefined) {
      warnings.push(`${where}: about ${JSON.stringify(label)} is no listed item, left out`);
      return {};
    }
    return { about: found };
  };

  const out: {
    -readonly [K in keyof AgendaAssistantResult]: K extends "outcome"
      ? AgendaAssistantResult[K]
      : Array<AgendaAssistantResult[K] extends ReadonlyArray<infer E> ? E : never>;
  } = {
    requests: [],
    drops: [],
    waives: [],
    answers: [],
    pending: [],
    done: [],
    evidence: [],
    promises: [],
    findings: [],
    outcome: null,
    ends: [],
    waits: [],
    states: [],
    etas: [],
  };
  let deferred = 0;
  entries(body.requests).forEach((request, index) => {
    const where = `requests[${index}]`;
    const kind = request.kind;
    if (kind !== "work" && kind !== "question") errors.push(`${where}: kind ${String(kind)}`);
    const match =
      typeof request.match === "object" && request.match !== null ? (request.match as Loose) : null;
    // A new question waits for the agent's turn: the turn pass makes it a request only if it stays
    // unanswered. One asked again about a listed item is a repeat and counts at once.
    if (ctx.pass === "ask" && kind === "question" && match === null) {
      deferred++;
      return;
    }
    if (internalTurn) {
      warnings.push(`${where}: no human request source, left out`);
      return;
    }
    const from = message(request.message, where);
    // Only the user's words make a request; one cut from a check or another session's send is
    // left out, as the rule it breaks says, instead of failing the whole answer.
    if (from !== undefined && from.who !== "user") {
      warnings.push(`${where}: ${String(request.message)} is not the user's own words, left out`);
      return;
    }
    // A slash command runs a tool in the session and is answered there.
    if (from !== undefined && /^\/[\w:-]+\s*$/.test(from.text)) {
      warnings.push(`${where}: ${String(request.message)} is a slash command, left out`);
      return;
    }
    const lines = Array.isArray(request.lines) ? request.lines : [];
    if (lines.length === 0) errors.push(`${where}: no lines`);
    const relation = match?.relation;
    if (
      match !== null &&
      relation !== "repeat" &&
      relation !== "refines" &&
      relation !== "reopen"
    ) {
      errors.push(`${where}: relation ${String(relation)}`);
    }
    // A closed item takes only a reopen; anything else asked about its subject is a new item.
    const closedLabel = match === null ? null : String(match.item).replace(/\.\d+$/, "");
    const onClosed = closedLabel !== null && ctx.closed.has(closedLabel) && relation !== "reopen";
    if (onClosed)
      warnings.push(
        `${where}: ${String(relation)} on closed ${String(match?.item)} made a new item`,
      );
    const itemId = match === null || onClosed ? null : id(ctx.items, match.item, where, "item");
    const references = from ? collectComposerContextReferences(from.text) : [];
    // A turn may group two user messages under one label. A quote already
    // stored on this item needs no new write. Never transfer its match to another message.
    const retained =
      ctx.pass === "turn" && kind === "work" && relation === "refines" && from && !from.context
        ? ctx.pool?.find((item) => item.ref === itemId && item.state === "open")?.sources
        : undefined;
    const fresh = lines.filter((line, index) => {
      if (!retained?.length || typeof line !== "string" || !line.trim() || !from) return true;
      const candidates = [...ctx.messages.values()].filter(
        (m) => m.who === "user" && m.text.includes(line),
      );
      const [source] = candidates;
      if (
        !source ||
        candidates.length !== 1 ||
        source.context ||
        source.text.indexOf(line) !== source.text.lastIndexOf(line)
      )
        return true;
      if (source.id === from.id && source.text.trim() !== line.trim()) return true;
      const start = source.text.indexOf(line);
      if (
        !retained.some(
          (r) =>
            r.messageId === source.id &&
            r.start === start &&
            r.end === start + r.quote.length &&
            source.text.slice(r.start, r.end) === r.quote &&
            (r.quote === line || r.quote === line + "."),
        )
      )
        return true;
      warnings.push(`${where}.lines[${index}]: already recorded on this item`);
      return false;
    });
    if (lines.length && !fresh.length) return;
    const spans = fresh
      .map((line, at) => cut(from, line, `${where}.lines[${at}]`))
      .filter((span) => !references.some((ref) => ref.start <= span.start && span.end <= ref.end));
    if (spans.length !== fresh.length) {
      warnings.push(`${where}: omitted lines quoting only attached context`);
      if (spans.length === 0) return;
    }
    const resolvedRequest: AgendaRequest = {
      match:
        itemId === null
          ? null
          : {
              itemId,
              relation: relation === "refines" || relation === "reopen" ? relation : "repeat",
            },
      kind: kind === "question" ? "question" : "work",
      messageId: from?.id ?? "",
      lines: spans,
    };
    const scoped =
      from && !errors.length ? groupedScope(resolvedRequest, from.text, ctx.pool) : resolvedRequest;
    if (scoped === null) errors.push(where + ": unquoted grouped scope");
    else out.requests.push(scoped);
  });
  entries(body.drops).forEach((drop, index) => {
    const where = `drops[${index}]`;
    const from = message(drop.message, where);
    out.drops.push({
      itemId: id(ctx.items, drop.item, where, "item"),
      messageId: from?.id ?? "",
      ...cut(from, drop.quote, where),
    });
  });
  entries(body.waives).forEach((waive, index) => {
    const where = `waives[${index}]`;
    const from = message(waive.message, where);
    const itemId = id(ctx.items, waive.item, where, "item");
    out.waives.push({
      itemId,
      lineId: storedLine(itemId, waive.line, where),
      messageId: from?.id ?? "",
      ...cut(from, waive.quote, where),
    });
  });
  const decisionFor = (messageId: string | undefined, label: unknown, where: string) => {
    const decision = id(ctx.decisions, label, where, "decision");
    const target = cardAnswerTarget(messageId ?? "");
    if (target !== null && (!target || target !== decision)) {
      errors.push(where + ": structured reply belongs to another card");
    }
    return decision;
  };
  entries(body.answers).forEach((entry, index) => {
    const where = `answers[${index}]`;
    const from = message(entry.message, where);
    if (from !== undefined && from.who !== "user") {
      errors.push(`${where}: ${String(entry.message)} is not the user's own words`);
    }
    const verdict = entry.verdict;
    if (verdict !== "go" && verdict !== "no" && verdict !== "other" && verdict !== "partial") {
      errors.push(`${where}: verdict ${String(verdict)}`);
    }
    // A pick that matches no option of the decision keeps the answer with the option unknown.
    const option = entry.option;
    const saidOption =
      typeof option === "string"
        ? option
        : typeof option === "object" && option !== null
          ? (option as Loose).quote
          : undefined;
    const picked =
      option === undefined || option === null
        ? {}
        : {
            option:
              pickOption(saidOption, ctx.decisionOptions?.get(String(entry.decision)))?.id ?? null,
          };
    if ("option" in picked && picked.option === null) {
      warnings.push(
        `${where}: option ${JSON.stringify(String(saidOption).slice(0, 60))} matches no option of ${String(entry.decision)}`,
      );
    }
    out.answers.push({
      decisionId: decisionFor(from?.id, entry.decision, where),
      messageId: from?.id ?? "",
      ...cut(from, entry.quote, where),
      verdict: verdict === "go" || verdict === "no" || verdict === "partial" ? verdict : "other",
      ...picked,
    });
  });
  entries(body.pending).forEach((entry, index) => {
    const where = `pending[${index}]`;
    const from = message(entry.message, where);
    if (from !== undefined && from.who !== "agent") {
      errors.push(`${where}: ${String(entry.message)} is not the agent's`);
    }
    if (entry.kind !== "decide" && entry.kind !== "act")
      errors.push(`${where}: kind ${String(entry.kind)}`);
    const trimmed = (value: unknown) => {
      const text = str(value)?.trim();
      return text && text.length > 0 ? text : undefined;
    };
    const quoted = Array.isArray(entry.options) ? (entry.options as ReadonlyArray<unknown>) : [];
    const spans =
      from === undefined
        ? []
        : quoted.map((option, optionIndex) => ({
            span: cut(
              from,
              typeof option === "object" && option !== null ? (option as Loose).quote : option,
              `${where}.options[${optionIndex}]`,
            ),
            description:
              typeof option === "object" && option !== null
                ? trimmed((option as Loose).description)
                : undefined,
          }));
    const starts = spans.map(({ span }) => span.start).toSorted((a, b) => a - b);
    const options =
      from === undefined
        ? []
        : spans
            .filter(({ span }) => span.end > span.start)
            .map(({ span, description }) => {
              const href = hrefIn(
                from.text,
                span.start,
                span.end,
                starts.find((start) => start >= span.end),
              );
              const label = from.text.slice(span.start, span.end);
              const recommended = recommendedIn(label);
              return {
                id: `${from.id}:${span.start}`,
                ...span,
                label,
                ...(description === undefined ? {} : { description }),
                ...(href === undefined ? {} : { href }),
                ...(recommended === undefined ? {} : { recommended }),
              };
            });
    const summary = trimmed(entry.summary);
    const context = trimmed(entry.context);
    const question = cut(from, entry.quote, where);
    const only = options.length === 1 ? options[0] : undefined;
    const actionOnly =
      entry.kind === "decide" &&
      from !== undefined &&
      only !== undefined &&
      !only.href &&
      only.start >= question.start &&
      only.end <= question.end &&
      /^should (?:I|we)\s+$/i.test(from.text.slice(question.start, only.start)) &&
      /^\s*\?$/.test(from.text.slice(only.end, question.end));
    out.pending.push({
      kind: entry.kind === "act" ? "act" : "decide",
      messageId: from?.id ?? "",
      ...question,
      ...(summary === undefined ? {} : { summary }),
      ...(context === undefined ? {} : { context }),
      ...(options.length > 0 && !actionOnly ? { options } : {}),
      ...about(entry.about, where),
    });
  });
  entries(body.done).forEach((entry, index) => {
    const where = `done[${index}]`;
    const from = message(entry.message, where);
    out.done.push({
      decisionId: decisionFor(from?.id, entry.decision, where),
      messageId: from?.id ?? "",
    });
  });
  entries(body.evidence).forEach((entry, index) => {
    const where = `evidence[${index}]`;
    if (entry.item === undefined || entry.item === null || entry.item === "") {
      warnings.push(`${where}: empty item, left out`);
      return;
    }
    const itemId = id(ctx.items, entry.item, where, "item");
    const lineId = storedLine(itemId, entry.line, where);
    const said = entry.verdict ?? "done";
    if (!isLineVerdict(said)) {
      warnings.push(`${where}: verdict ${JSON.stringify(said)}, left out`);
      return;
    }
    const verdict = said === "done" ? {} : { verdict: said };
    if (entry.fact !== undefined && entry.fact !== null) {
      out.evidence.push({
        itemId,
        lineId,
        factRef: id(ctx.facts, entry.fact, where, "fact"),
        ...verdict,
      });
    } else {
      const from = message(entry.message, where);
      out.evidence.push({
        itemId,
        lineId,
        messageId: from?.id ?? "",
        ...cut(from, entry.quote, where),
        ...verdict,
      });
    }
  });
  entries(body.ends).forEach((entry, index) => {
    const where = `ends[${index}]`;
    if (entry.why !== "overtaken" && entry.why !== "responded")
      errors.push(`${where}: why ${String(entry.why)}`);
    out.ends.push({
      entryId: id(ctx.answers, entry.entry, where, "answer entry"),
      why: entry.why === "responded" ? "responded" : "overtaken",
    });
  });
  entries(body.waits).forEach((entry, index) => {
    const where = `waits[${index}]`;
    out.waits.push({
      itemId: id(ctx.items, entry.item, where, "item"),
      until: str(entry.until) ?? null,
      on: str(entry.on) ?? null,
      messageId: message(entry.message, where)?.id ?? "",
    });
  });
  // States and estimates: what an agent's messages say of an open item it works on. A bad
  // optional part is left out with a warning and never costs the rest of the answer.
  const openItem = (label: unknown, where: string) => {
    const itemId = id(ctx.items, label, where, "item");
    if (itemId !== "" && ctx.closed.has(String(label).replace(/\.\d+$/, ""))) {
      warnings.push(`${where}: ${String(label)} is closed, left out`);
      return null;
    }
    return itemId === "" ? null : itemId;
  };
  const agentMessage = (label: unknown, where: string, quote: unknown) => {
    // A duplicated quote can replace a label only when the exact span independently
    // identifies a single current agent message across every speaker.
    if (typeof label === "string" && label === quote && label.trim() && !ctx.messages.has(label)) {
      const hits = sources.filter((source) => source.text.includes(label));
      const [hit] = hits;
      if (
        hits.length === 1 &&
        hit &&
        hit.who === "agent" &&
        !hit.context &&
        hit.text.indexOf(label) === hit.text.lastIndexOf(label)
      ) {
        warnings.push(`${where}: recovered a message label from its exact quote`);
        return hit;
      }
    }
    const from = message(label, where);
    if (from !== undefined && from.who !== "agent") {
      warnings.push(`${where}: ${String(label)} is not the agent's, left out`);
      return undefined;
    }
    return from;
  };
  entries(body.states).forEach((entry, index) => {
    const where = `states[${index}]`;
    if (ctx.pass === "ask") {
      warnings.push(`${where}: the ask pass returns no states, left out`);
      return;
    }
    const state = entry.state;
    if (state !== "needs_user" && state !== "in_progress" && state !== "blocked") {
      errors.push(`${where}: state ${String(state)}`);
      return;
    }
    const itemId = openItem(entry.item, where);
    let blockedOn: AgendaAssistantResult["states"][number]["blockedOn"] = null;
    if (state === "blocked") {
      const blocked =
        typeof entry.blocked === "object" && entry.blocked !== null
          ? (entry.blocked as Loose)
          : null;
      const kind = blocked?.on;
      if (
        blocked === null ||
        (kind !== "user" && kind !== "session" && kind !== "external" && kind !== "job")
      ) {
        errors.push(`${where}: blocked needs on user, session, external, job`);
      } else {
        const from = agentMessage(blocked.message, `${where}.blocked`, blocked.quote);
        if (from !== undefined) {
          let ref: string | null = null;
          if (kind === "job" && typeof blocked.ref === "string" && blocked.ref !== "") {
            ref = ctx.facts.get(blocked.ref) ?? null;
            if (ref === null) {
              warnings.push(
                `${where}: ref ${JSON.stringify(blocked.ref)} is no listed fact, left out`,
              );
            }
          }
          blockedOn = {
            kind,
            ref,
            messageId: from.id,
            ...cut(from, blocked.quote, `${where}.blocked`),
          };
        }
      }
    }
    if (itemId !== null && (state !== "blocked" || blockedOn !== null)) {
      out.states.push({ itemId, state, blockedOn });
    }
  });
  entries(body.etas).forEach((entry, index) => {
    const where = `etas[${index}]`;
    if (ctx.pass === "ask") {
      warnings.push(`${where}: the ask pass returns no etas, left out`);
      return;
    }
    const itemId = openItem(entry.item, where);
    const from = agentMessage(entry.message, where, entry.quote);
    if (from === undefined || itemId === null) return;
    const hit = cut(from, entry.quote, where);
    const at = isoTime(entry.at);
    const said = from.at === undefined ? Option.none() : DateTime.make(from.at);
    if (at === null) {
      warnings.push(`${where}: at ${JSON.stringify(entry.at)} is no ISO time, eta left out`);
      return;
    }
    if (Option.isNone(said)) {
      warnings.push(`${where}: ${String(entry.message)} has no time, eta left out`);
      return;
    }
    const after = DateTime.toEpochMillis(at) - DateTime.toEpochMillis(said.value);
    if (after <= 0 || after > ETA_HORIZON_MS) {
      warnings.push(
        `${where}: at ${String(entry.at)} is not within 60 days after ${String(entry.message)}, eta left out`,
      );
      return;
    }
    out.etas.push({ itemId, at: DateTime.formatIso(at), messageId: from.id, ...hit });
  });
  entries(body.promises).forEach((entry, index) => {
    const where = `promises[${index}]`;
    if (ctx.pass === "ask") {
      warnings.push(`${where}: the ask pass returns no promises, left out`);
      return;
    }
    const from = agentMessage(entry.message, where, entry.quote);
    if (from === undefined) return;
    out.promises.push({ messageId: from.id, ...cut(from, entry.quote, where) });
  });
  const uncited: { id: string; where: string }[] = [];
  entries(body.findings).forEach((entry, index) => {
    const where = `findings[${index}]`;
    if (ctx.pass === "ask") {
      warnings.push(`${where}: the ask pass returns no findings, left out`);
      return;
    }
    const from = agentMessage(entry.message, where, entry.quote);
    if (from === undefined) return;
    const hit = locate(from.text, entry.quote);
    if (internalTurn && typeof entry.quote === "string" && entry.quote.trim() && !hit) {
      uncited.push({ id: from.id, where });
      return;
    }
    out.findings.push({ messageId: from.id, ...cut(from, entry.quote, where, hit) });
  });
  // Findings are independent excerpts. Keep a retry when a source would disappear entirely.
  for (const { id, where } of uncited) {
    if (out.findings.some((finding) => finding.messageId === id)) {
      warnings.push(`${where}: internal quote absent, left out`);
    } else {
      errors.push(`${where}: quote not in ${id}`);
    }
  }
  const outcome = body.outcome;
  if (typeof outcome === "object" && outcome !== null) {
    const entry = outcome as Loose;
    if (entry.kind !== "answer") errors.push(`outcome: kind ${String(entry.kind)}`);
    const from = message(entry.message, "outcome");
    if (from !== undefined && from.who !== "agent") {
      errors.push(`outcome: ${String(entry.message)} is not the agent's`);
    }
    const question =
      typeof entry.question === "object" && entry.question !== null
        ? (entry.question as Loose)
        : {};
    const asked = message(question.message, "outcome.question");
    const answerSpan = cut(from, entry.quote, "outcome");
    // A retry cannot supply a human question in an automated exchange. Keep
    // the citation diagnostic without discarding independently verified findings.
    if (internalTurn && asked?.who === "other") {
      const reason = locate(asked.text, question.quote)
        ? "internal exchange"
        : "uncited internal question";
      warnings.push(`outcome.question: ${reason}, left out`);
    } else {
      const questionSpan = cut(asked, question.quote, "outcome.question");
      if (asked !== undefined && asked.who !== "user") {
        errors.push(`outcome.question: ${String(question.message)} is not the user's own words`);
      }
      out.outcome = {
        kind: "answer",
        messageId: from?.id ?? "",
        ...answerSpan,
        question: { messageId: asked?.id ?? "", ...questionSpan },
      };
    }
  }
  if (out.outcome) {
    const answered = out.outcome.question;
    out.requests = out.requests.flatMap((request) => {
      if (
        request.kind !== "question" ||
        request.match !== null ||
        request.messageId !== answered.messageId
      ) {
        return [request];
      }
      const lines = request.lines.filter(
        (line) => line.start !== answered.start || line.end !== answered.end,
      );
      return lines.length === 0 ? [] : [{ ...request, lines }];
    });
  }
  if (!errors.length && out.requests.length > 1) {
    out.requests = separateRepeats(joinSplitRepeat(out.requests, ctx), errors, warnings);
  }
  return { result: errors.length > 0 ? null : out, errors, warnings, normalized, deferred };
}

export interface StoredMessage {
  readonly forwarded?: boolean;
  readonly id: string;
  readonly who: "user" | "agent" | "other";
  readonly sequence: number;
  readonly runId: string | null;
  readonly at: string;
  readonly text: string;
}

export interface PlannedPass {
  readonly pass: "ask" | "turn";
  readonly fromSequence: number;
  readonly uptoSequence: number;
  /** In order; `context` marks the ones an ask pass reads before the new message. */
  readonly messages: ReadonlyArray<StoredMessage & { readonly context: boolean }>;
  /** Code facts count from here: the end of the thread's previous turn pass. */
  readonly since: string | null;
  readonly at: string;
}

/**
 * The live assistant's passes over one thread's messages in commit order: an ask pass per message
 * of the user (two before it as context), a turn pass when a run settles, reading everything after
 * the offset, in slices when it is larger than one pass reads. Only turn passes move the offset,
 * so they see the user's steers.
 */
export function planThreadPasses(
  ordered: ReadonlyArray<StoredMessage>,
  fromSequence: number,
): ReadonlyArray<PlannedPass> {
  const lastOfRun = new Map<string, number>();
  ordered.forEach((message, index) => {
    if (message.who === "agent" && message.runId !== null) lastOfRun.set(message.runId, index);
  });
  const passes: PlannedPass[] = [];
  let offset = -1;
  let since: string | null = null;
  ordered.forEach((message, index) => {
    if (message.sequence < fromSequence) {
      offset = index;
      return;
    }
    if (message.who === "user") {
      passes.push({
        pass: "ask",
        fromSequence: message.sequence,
        uptoSequence: message.sequence,
        messages: [
          ...ordered
            .slice(Math.max(0, index - ASK_CONTEXT_MESSAGES), index)
            .map((before) => ({ ...before, context: true })),
          { ...message, context: false },
        ],
        since: null,
        at: message.at,
      });
      return;
    }
    if (message.who !== "agent" || message.runId === null) return;
    if (lastOfRun.get(message.runId) !== index) return;
    let read = ordered.slice(offset + 1, index + 1);
    while (read.length > 0) {
      const slice = read.slice(0, turnSliceLength(read));
      const last = slice.at(-1)!;
      passes.push({
        pass: "turn",
        fromSequence: slice[0]!.sequence,
        uptoSequence: last.sequence,
        messages: slice.map((entry) => ({ ...entry, context: false })),
        since,
        at: last.at,
      });
      since = last.at;
      read = read.slice(slice.length);
    }
    offset = index;
  });
  return passes;
}

/** An item the match step may offer: open or recently closed, with every line. */
export interface PoolItem {
  readonly sources?: ReadonlyArray<{
    readonly messageId: string;
    readonly start: number;
    readonly end: number;
    readonly quote: string;
  }>;
  readonly lineIds?: ReadonlyArray<number>;
  readonly sourceMessageId?: string | null;
  readonly ref: string;
  readonly lines: ReadonlyArray<string>;
  readonly thread: string;
  readonly firstAt: string;
  readonly state: string;
}

export interface MatchInput {
  readonly groupedTarget?: string;
  readonly review?: boolean;
  readonly items: AgendaAssistantInput["items"];
  readonly thread: string;
  readonly at: string;
  readonly message: string;
  readonly lines: ReadonlyArray<string>;
  readonly candidates: ReadonlyArray<{
    readonly id: string;
    readonly thread: string;
    readonly firstAt: string;
    readonly state: string;
    readonly lines: ReadonlyArray<string>;
  }>;
  readonly closed: AgendaAssistantInput["closed"];
}

const MATCH_MIN_WORDS = 4;
const MATCH_CANDIDATES = 3;

function renderMatchInput(
  input: MatchInput,
  { withItems = true }: { readonly withItems?: boolean } = {},
): string {
  const out: string[] = [];
  if (withItems) out.push(renderOpenItems(input).trimEnd(), "");
  out.push(
    `MESSAGE (thread ${input.thread}, ${day(input.at)})`,
    input.message,
    "",
    "LINES CUT FROM IT",
  );
  if (input.lines.length === 0) out.push("(none)");
  input.lines.forEach((line, index) => out.push(`${index + 1}. ${JSON.stringify(line)}`));
  out.push(
    "",
    input.review
      ? "COMPETING ITEMS. Compare the whole message with each line independently. Later lines can describe a different part of the same request. Return null if neither or both fit."
      : "ITEMS THAT SHARE HIS WORDS, every line",
  );
  if (input.candidates.length === 0) out.push("(none)");
  for (const candidate of input.candidates) {
    out.push(
      `${candidate.id} · thread ${candidate.thread} · first asked ${day(candidate.firstAt).slice(0, 10)} · ${candidate.state}`,
    );
    candidate.lines.forEach((line, index) =>
      out.push(`  ${index + 1}. ${quote(line, input.review ? MESSAGE_LIMIT : LINE_LIMIT)}`),
    );
  }
  out.push("", "RECENTLY CLOSED");
  if (input.closed.length === 0) out.push("(none)");
  for (const item of input.closed) {
    out.push(
      `${item.id} · ${quote(item.quote)} · ${item.resolution} ${day(item.closedAt).slice(0, 10)}`,
    );
  }
  return `${out.join("\n")}\n`;
}

function compareClauses(input: MatchInput) {
  return input.review || input.candidates.some((c) => c.state === "open" && c.lines.length > 1);
}
export function renderMatchCall(pack: AgendaAssistantPack, input: MatchInput, paired = false) {
  if (paired && compareClauses(input)) {
    if (!input.review && !input.lines.length) {
      const system = `The first pass extracted no request. Read the original message for a reference to earlier work. Each item contains its original request and subsequent refinements in order. Compare the problem, proposed mechanism and intended result across the lines of ONE item. A reminder can describe an old proposal in new words or add a new use for its result. Link only when the message continues the same concrete work. Shared vocabulary, a shared tool, or a new independent task is insufficient. Never combine different items to infer a match. If no single item fits or several fit, return null. Cite supporting line numbers in reason.\n${pack.outputFormat.trim()}`;
      const histories = input.candidates.map((c) =>
        [
          `${c.id} · ${c.state} · first asked ${day(c.firstAt).slice(0, 10)}`,
          ...c.lines.map((l, n) => `  ${c.id}.${n + 1} ${quote(l, MESSAGE_LIMIT)}`),
        ].join("\n"),
      );
      return { system, user: [...histories, "MESSAGE", input.message].join("\n\n") };
    }
    const system = `Each numbered clause below is a separate deliverable, even inside a single request. Identify the concrete outcome or mechanism in the new message. For each clause, ask whether that clause alone already requests this outcome, proposes this mechanism for the same problem, or is being refined by this message. A change of interface or implementation question about an existing proposal can refine it. A common subject, technology or dependency alone is insufficient. If one item fits, return its item id, a relation and the supporting clause number in reason. If none or multiple items fit, return null.\n${pack.outputFormat.trim()}`;
    const rows = input.candidates.flatMap((c) =>
      c.lines.map(
        (l, n) =>
          `${c.id}.${n + 1} · ${c.state} · ${day(c.firstAt).slice(0, 10)} · ${quote(l, MESSAGE_LIMIT)}`,
      ),
    );
    const user = [
      "REQUEST CLAUSES",
      ...rows,
      "",
      "MESSAGE",
      input.message,
      "",
      "EXTRACTED LINES",
      ...input.lines.map((l) => quote(l, MESSAGE_LIMIT)),
    ].join("\n");
    return { system, user };
  }
  return {
    system: `${renderSystem(pack)}\n# The open items now\n\n${renderOpenItems(input)}`,
    user: renderMatchInput(input, { withItems: false }),
  };
}

/**
 * Compare an unlinked ask against likely items. A single link to a summary in another
 * thread also needs review when retrieval favors a different item shown in full.
 */
export function matchInputFor(
  input: AgendaAssistantInput,
  pool: ReadonlyArray<PoolItem>,
  result: AgendaAssistantResult | null,
  message: { readonly id: string; readonly text: string; readonly at: string },
  verifyGrouped = false,
): MatchInput | null {
  if (result === null || input.pass !== "ask") return null;
  if (input.items.length === 0 && input.closed.length === 0 && pool.length === 0) return null;
  const mine = result.requests.filter((request) => request.messageId === message.id);
  if (mine.length > 1) return null;
  let review: string | undefined;
  let groupedTarget: string | undefined;
  if (mine.some((request) => request.match !== null)) {
    const [request] = mine;
    if (request?.kind !== "work") return null;
    const chosen = input.items.find((item) => input.labels[item.id] === request.match?.itemId);
    if (!chosen || chosen.here) return null;
    if (chosen.likely) {
      if (
        !verifyGrouped ||
        chosen.asks !== 1 ||
        request.lines.length < 2 ||
        !request.match ||
        request.match.relation === "reopen"
      )
        return null;
      groupedTarget = request.match.itemId;
    } else review = chosen.id;
  }
  if (!groupedTarget && (message.text.match(/[\p{L}\p{N}]+/gu) ?? []).length < MATCH_MIN_WORDS)
    return null;
  const lines = mine.flatMap((request) =>
    request.lines.map((line) => message.text.slice(line.start, line.end)),
  );
  const labelOf = new Map(Object.entries(input.labels).map(([label, ref]) => [ref, label]));
  const candidates = likelyItems(
    pool,
    `${message.text}\n${lines.join("\n")}`,
    MATCH_CANDIDATES,
  ).flatMap((item) => {
    const id = labelOf.get(item.ref);
    return id === undefined
      ? []
      : [{ id, thread: item.thread, firstAt: item.firstAt, state: item.state, lines: item.lines }];
  });
  if (review) {
    const first = candidates[0];
    if (!first || !input.items.some((item) => item.id === first.id && item.likely)) return null;
    const original = pool.find(
      (item) => item.ref === input.labels[review] && item.state === "open",
    );
    candidates.length = 1;
    if (original)
      candidates.push({
        id: review,
        thread: original.thread,
        firstAt: original.firstAt,
        state: original.state,
        lines: original.lines,
      });
  }
  return {
    ...(review ? { review: true } : {}),
    ...(groupedTarget ? { groupedTarget } : {}),
    items: input.items,
    thread: input.thread.title,
    at: message.at,
    message: message.text,
    lines,
    candidates,
    closed: input.closed,
  };
}

export function confirmsCandidate(
  input: MatchInput,
  answer: unknown,
  result: AgendaAssistantResult,
  labels: AgendaAssistantInput["labels"],
  paired = false,
): boolean {
  if (paired && compareClauses(input) && answer && typeof answer === "object") {
    const { item, maybe } = answer as Loose;
    for (const value of [item, maybe && typeof maybe === "object" ? (maybe as Loose).item : null]) {
      if (value == null) continue;
      const token =
        typeof value === "string" ? /^([ic][0-9]+)(?:[.]([1-9][0-9]*))?$/.exec(value) : null;
      const selected = input.candidates.find((c) => c.id === token?.[1]);
      if (!selected || (token?.[2] && Number(token[2]) > selected.lines.length)) return false;
    }
  }
  if (input.groupedTarget) {
    if (!answer || typeof answer !== "object") return false;
    const { item, relation, maybe, reason } = answer as Loose;
    if (maybe != null || (relation != null && relation !== "repeat" && relation !== "refines"))
      return false;
    if (item === null) {
      if (
        maybe !== null ||
        typeof reason !== "string" ||
        !reason.trim() ||
        result.answers.length ||
        result.done.length ||
        result.ends.length
      )
        return false;
    } else {
      const id = paired && typeof item === "string" ? item.replace(/[.]\d+$/, "") : item;
      if (typeof id !== "string" || !relation || !input.items.some((entry) => entry.id === id))
        return false;
      if (labels[id] === input.groupedTarget) return true;
    }
    return !hasClaimsFor(result, input.groupedTarget);
  }
  if (!input.review) return true;
  if (input.candidates.length !== 2 || !answer || typeof answer !== "object") return false;
  const { item, relation, maybe } = answer as Loose;
  if (
    typeof item !== "string" ||
    maybe != null ||
    (relation !== "repeat" && relation !== "refines")
  )
    return false;
  const token = /^(i[0-9]+)(?:[.]([1-9][0-9]*))?$/.exec(item);
  const selected = input.candidates.find((candidate) => candidate.id === token?.[1]);
  if (!selected || (token?.[2] && Number(token[2]) > selected.lines.length)) return false;
  // A corrected link cannot transfer evidence or side effects from the rejected item.
  const rejected = input.candidates.find((candidate) => candidate !== selected)!;
  const ref = labels[rejected.id];
  return !!ref && !hasClaimsFor(result, ref);
}

// Retrieval scores the whole item. Ownership needs evidence within one retained
// clause, even when the match pass independently picked the same item.
function supportsLink(source: string, prior: readonly string[]) {
  const words = (text: string) => contentWords(text.toLowerCase());
  const current = words(source);
  return prior.some((line) => {
    const original = line.replace(/ \[(?:unverified|failing|deferred)\]$/, "");
    if (original === source && current.size) return true;
    if (original.length >= 12 && source.includes(original)) return true;
    if (source.length >= 12 && original.includes(source)) return true;
    const shared = [...words(original)].filter(
      (word) =>
        current.has(word) &&
        word.length >= 5 &&
        !/^(?:please|should|would|could|these|which|about|their|there|through|every|everything|something|other|really|still|again|before|after)$/.test(
          word,
        ),
    );
    if (shared.length !== 2) return shared.length > 2;
    // Two scattered words often describe how to work rather than the shared subject.
    const adjacent = (text: string) => {
      const tokens = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
      return new Set(
        tokens.flatMap((token, index) => {
          const next = tokens[index + 1];
          if (!next) return [];
          if (shared.includes(token) && next.length >= 4) return [next];
          if (shared.includes(next) && token.length >= 4) return [token];
          return [];
        }),
      );
    };
    const nearby = adjacent(original);
    return [...adjacent(source)].some((word) => nearby.has(word));
  });
}

// A repeat must name the retained wording itself. Broad word overlap is useful for refinements,
// but it can merge separate reports that happen to share words like release, test, or deploy.
function supportsRepeatLink(source: string, prior: readonly string[]) {
  const normalize = (text: string) => text.trim().replace(/\s+/g, " ").replace(/[.]$/, "");
  const current = normalize(source);
  return prior.some((line) => {
    const original = normalize(line.replace(/ \[(?:unverified|failing|deferred)\]$/, ""));
    return original === current || original.includes(current) || current.includes(original);
  });
}

export function checkRequestOwnership(
  input: AgendaAssistantInput,
  answer: Resolved,
  anchors?: ReadonlyMap<string, { readonly lines: readonly string[]; readonly delegated: boolean }>,
): Resolved {
  const result = answer.result;
  if (!result?.requests.length) return answer;
  const requests: AgendaRequest[] = [];
  let deferred = answer.deferred;
  for (const request of result.requests) {
    const { match, messageId, lines } = request;
    const target = match && input.items.find((item) => input.labels[item.id] === match.itemId);
    const message = input.messages.find((entry) => input.labels[entry.id] === messageId);
    if (!match || !target || target.here || !message) {
      requests.push(request);
      continue;
    }
    // A previous foreign match cannot independently confirm a new one.
    const anchor = anchors?.get(match.itemId);
    const prior = anchor?.lines ?? target.lines;
    const supported = lines.every(({ start, end }) => {
      const quote = message.text.slice(start, end);
      // Identical session and project commands have different targets across threads.
      if (/^\$(?:catch-up(?:\s+(?:continue|all))?|doner(?:\s+(?:on|off))?)$/i.test(quote.trim()))
        return false;
      // Grouped repeats retain only the new deadline or platform.
      const source = deadline.test(quote) || platform.test(quote) ? message.text : quote;
      // A third conversation cannot redirect delegated work based only on vocabulary.
      if (anchor?.delegated) return prior.some((line) => line.trim() === quote.trim());
      return match.relation === "repeat"
        ? supportsRepeatLink(source, prior)
        : supportsLink(source, prior);
    });
    if (supported) {
      requests.push(request);
      continue;
    }
    if (hasClaimsFor(result, match.itemId)) {
      return {
        ...answer,
        result: null,
        errors: [...answer.errors, "unsupported cross-thread claims"],
      };
    }
    if (request.kind === "question") {
      if (input.pass === "ask") {
        deferred++;
        continue;
      }
      const answered = result.outcome?.question;
      if (
        answered?.messageId === messageId &&
        lines.every((line) => line.start >= answered.start && line.end <= answered.end)
      )
        continue;
    }
    requests.push({ ...request, match: null });
  }
  if (input.pass === "ask") {
    const message = input.messages.find((entry) => !entry.context && entry.who === "user");
    const messageId = message && input.labels[message.id];
    const mine = requests.filter((request) => request.messageId === messageId);
    if (
      message &&
      messageId &&
      cardAnswerTarget(messageId) === null &&
      !result.answers.length &&
      !result.done.length &&
      mine.some((request) => request.kind === "work")
    ) {
      // Intake records candidate clauses. Recover omitted work only in a partial
      // extraction. New questions still wait for the turn that can answer them.
      const covered = [
        ...mine.flatMap((request) => request.lines),
        ...collectComposerContextReferences(message.text),
      ];
      const { spans, truncated } = extractAgenda("user", message.text);
      for (const { kind, start, end } of spans) {
        if (truncated || spans.length < 2 || requests.length >= MAX_PER_LIST) break;
        if (
          kind !== "request" ||
          message.text[end - 1] === "?" ||
          covered.some((span) => span.start < end && start < span.end)
        )
          continue;
        requests.push({ messageId, kind: "work", match: null, lines: [{ start, end }] });
      }
    }
  }
  return { ...answer, deferred, result: { ...result, requests } };
}

function hasClaimsFor(result: AgendaAssistantResult, ref: string) {
  return (
    [
      ...result.drops,
      ...result.waives,
      ...result.evidence,
      ...result.waits,
      ...result.states,
      ...result.etas,
    ].some((entry) => entry.itemId === ref) || result.pending.some((entry) => entry.about === ref)
  );
}

export function renderHistoryCall(history: MatchHistory) {
  return {
    system: `Determine whether this follow-up develops the earlier request. Read the original for motivation and the retained lines for scope. A new component or presentation of the requested analysis is a refinement if it implements that analysis. A reminder proposing the same delegation of work with a new destination refines it. Separate independent tasks, mere topic overlap, factual replies and decisions. Return JSON {"item":null} if unrelated or uncertain. Otherwise cite verbatim evidence {"item":"the supplied id","relation":"refines","prior":"distinctive exact phrase from one retained line","current":"distinctive exact phrase from the follow-up"}. Use repeat instead of refines only if unchanged.`,
    user: JSON.stringify({
      id: history.id,
      original: history.original.slice(0, 4000),
      retained: history.retained,
      ...(history.earlierQuestionsForContextOnly?.length
        ? {
            earlierQuestionsForContextOnly: history.earlierQuestionsForContextOnly.map((q) =>
              q.slice(0, 800),
            ),
          }
        : {}),
      followUp: history.followUp,
    }),
  };
}

interface CloseInput {
  readonly thread: string;
  readonly lines: ReadonlyArray<{ readonly line: number; readonly quote: string }>;
  readonly latestAsk: string;
  readonly evidence: ReadonlyArray<{
    readonly line: number;
    readonly named: string;
    readonly resolved: string;
  }>;
}

const decodeCloseLines = Schema.decodeUnknownOption(
  Schema.Struct({
    lines: Schema.Array(
      Schema.Struct({ line: Schema.Int, done: Schema.Boolean, reason: Schema.String }),
    ),
  }),
);

// A cached close check can evaluate a claim, but only the owner can verify a receipt.
export function replayCloseCheck(
  pack: AgendaAssistantPack,
  input: CloseInput,
  lookup: (call: { system: string; user: string }) => unknown,
) {
  const out = [`REQUEST (thread ${input.thread})`];
  for (const l of input.lines) out.push(`${l.line}. ${JSON.stringify(l.quote)}`);
  out.push("latest ask:", input.latestAsk, "", "EVIDENCE");
  if (!input.evidence.length) out.push("(none)");
  for (const e of input.evidence)
    out.push(`line ${e.line} · named: ${e.named}`, `  read back: ${e.resolved}`);
  const raw = lookup({ system: renderSystem(pack), user: out.join("\n") + "\n" });
  const lines = decodeCloseLines(raw);
  if (Option.isNone(lines)) return null;
  const remaining = new Set(input.lines.map((l) => l.line));
  if (!remaining.size || remaining.size !== input.lines.length) return null;
  for (const verdict of lines.value.lines) {
    if (!remaining.delete(verdict.line) || !verdict.reason.trim()) return null;
    if (
      verdict.done &&
      !input.evidence.some((e) => e.line === verdict.line && e.resolved.trim() && e.named.trim())
    )
      return null;
  }
  return remaining.size ? null : lines.value;
}

function renderReopenCall(
  messages: AgendaAssistantInput["messages"],
  current: string,
  completed: ReadonlyArray<string>,
  closedAt: string,
) {
  const system = `Compare the completed task with the current request. Return JSON {"completedOutcome":"...", "requestedOutcome":"...", "challengeQuote":null, "relation":"same"|"distinct"|"uncertain"}. Identify the affected object and when each problem occurs, including what caused what. Same means the identical failure persists or a delivered result is being challenged. Distinct means different results or failures, even if they involve one workflow. For same, set challengeQuote to exact words from current showing the earlier result failed, is missing or needs correction. For distinct or uncertain set it to null. A new deliverable, variation, or next step after completion is distinct even when it uses the same tool on the same object. For example, after a monthly report, asking for charts of the new figures is distinct. "The charts you sent are still blank" challenges the original charts. Treat history as context only. Judge the problem the current user identifies, including corrections to the agent's interpretation.`;
  const context = messages
    .filter((m) => m.context && (m.who === "user" || m.who === "agent"))
    .slice(-2)
    .map((m) => ({ who: m.who, at: m.at, text: m.text.slice(-1500) }));
  return { system, user: JSON.stringify({ completed, closedAt, context, current }) };
}

export type ReopenLookup = (call: ReturnType<typeof renderReopenCall>) => unknown;

export function verifyReplayReopen(
  input: AgendaAssistantInput,
  pool: ReadonlyArray<PoolItem>,
  message: Pick<StoredMessage, "id" | "text">,
  answer: Resolved,
  lookup?: ReopenLookup,
  beforeMatch?: AgendaAssistantResult,
): Resolved {
  const result = answer.result;
  if (!result || input.pass !== "ask") return answer;
  const mine = result.requests.filter((q) => q.messageId === message.id);
  const request = mine.find((q) => q.match?.relation === "reopen");
  const target = request?.match?.itemId;
  if (!target) return answer;
  const refuse = (reason: string) => ({
    ...answer,
    result: null,
    errors: [...answer.errors, reason],
  });
  if (mine.length !== 1 && !beforeMatch) return refuse("mixed reopen");
  const closed = input.closed.find((c) => input.labels[c.id] === target);
  const task = pool.find((t) => t.ref === target && t.state.startsWith("closed "));
  if (!closed || !task || !lookup || cardAnswerTarget(message.id))
    return refuse("unresolved reopen");
  const raw = lookup(renderReopenCall(input.messages, message.text, task.lines, closed.closedAt));
  if (raw && typeof raw === "object") {
    const { completedOutcome, requestedOutcome, relation, challengeQuote } = raw as Loose;
    if ([completedOutcome, requestedOutcome].every((x) => typeof x === "string" && x.trim())) {
      if (
        relation === "same" &&
        typeof challengeQuote === "string" &&
        challengeQuote.trim() &&
        message.text.includes(challengeQuote)
      )
        return answer;
      if (relation === "distinct") {
        if (beforeMatch) return { ...answer, result: beforeMatch };
        if (!hasClaimsFor(result, target))
          return {
            ...answer,
            result: {
              ...result,
              requests: result.requests.map((q) => (q === request ? { ...q, match: null } : q)),
            },
          };
      }
    }
  }
  return refuse("unresolved reopen");
}

export interface MatchOutcome {
  readonly result: AgendaAssistantResult;
  /** A related item the step would not call the same, kept for a "Same as …?" question. */
  readonly suggested: {
    readonly messageId: string;
    readonly itemId: string;
    readonly confidence: number | null;
  } | null;
}

/** The match answer applied: a link turns the new request into an ask, or adds the message as one. */
export function applyMatch(
  input: AgendaAssistantInput,
  result: AgendaAssistantResult,
  message: { readonly id: string; readonly text: string },
  answer: unknown,
  groupedTarget?: string,
): MatchOutcome {
  const body = typeof answer === "object" && answer !== null ? (answer as Loose) : {};
  if (groupedTarget && body.item === null) {
    return {
      result: {
        ...result,
        requests: result.requests.map((request) =>
          request.messageId === message.id && request.match?.itemId === groupedTarget
            ? { ...request, match: null }
            : request,
        ),
      },
      suggested: null,
    };
  }
  const labelOf = (value: unknown) =>
    typeof value === "string" ? value.replace(/\.\d+$/, "") : null;
  const known = (key: string | null) =>
    key !== null && (key.startsWith("i") || key.startsWith("c")) ? input.labels[key] : undefined;
  const label = labelOf(body.item);
  const ref = known(label);
  if (ref === undefined) {
    const maybe =
      typeof body.maybe === "object" && body.maybe !== null ? (body.maybe as Loose) : {};
    const maybeRef = known(labelOf(maybe.item));
    const confidence = Number(maybe.confidence);
    return {
      result,
      suggested:
        maybeRef === undefined
          ? null
          : {
              messageId: message.id,
              itemId: maybeRef,
              confidence: Number.isFinite(confidence) ? confidence : null,
            },
    };
  }
  const closed = input.closed.some((item) => item.id === label);
  const relation = closed ? "reopen" : body.relation === "refines" ? "refines" : "repeat";
  const match = { itemId: ref, relation } as const;
  const mine = result.requests.some((request) => request.messageId === message.id);
  return {
    result: {
      ...result,
      requests: mine
        ? result.requests.map((request) =>
            request.messageId === message.id ? { ...request, match } : request,
          )
        : [
            ...result.requests,
            {
              match,
              kind: "question",
              messageId: message.id,
              lines: [{ start: 0, end: message.text.length }],
            },
          ],
    },
    suggested: null,
  };
}

// An acknowledgement can precede a concrete deliverable. Only recover a genuinely
// empty extraction, never a partial, malformed or ambiguous model answer.
export function finishReplayAsk(
  input: AgendaAssistantInput,
  message: Pick<StoredMessage, "id" | "text">,
  raw: unknown,
  resolved: Resolved,
): Resolved {
  const { result } = resolved;
  if (!result || input.pass !== "ask") return resolved;
  const text = message.text.trim();
  if (
    !result.requests.length &&
    raw !== null &&
    typeof raw === "object" &&
    !Array.isArray(raw) &&
    !Object.keys(raw).length &&
    /^(?:(?:ok(?:ay)?|please|now|then)[, ]+)*(?:show|give) me [\p{L}\p{N}][^\n?!;]{1,199}$/iu.test(
      message.text,
    ) &&
    /\b(?:links?|renders?|drafts?|examples?|lists?|decisions?|images?|mock|context|gcode|qr code|visually)\b/i.test(
      text,
    ) &&
    !/\b(?:unless|if|instead|except|never|cancel|stop|don't|do not|not yet|later)\b/i.test(text)
  ) {
    return {
      ...resolved,
      result: {
        ...result,
        requests: [
          {
            kind: "work",
            match: null,
            messageId: message.id,
            lines: [{ start: 0, end: message.text.length }],
          },
        ],
      },
    };
  }
  const [q] = result.requests;
  if (
    result.requests.length !== 1 ||
    q?.kind !== "question" ||
    q.messageId !== message.id ||
    q.match?.relation !== "repeat"
  )
    return resolved;
  const item = input.items.find((entry) => input.labels[entry.id] === q.match?.itemId);
  if (!item) return resolved;
  const single = /^[\p{L}\p{N}]+$/u;
  const fragments = text
    .split("?")
    .slice(0, -1)
    .map((part) => part.split(/[.!]/).at(-1)?.trim() ?? "");
  const words = new Set(
    item.lines
      .join(" ")
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu),
  );
  const partial =
    fragments.length > 1 &&
    fragments.every((part) => single.test(part)) &&
    fragments.some((part) => !words.has(part.toLowerCase()));
  if (!text.endsWith("?") || !(partial || (!item.here && single.test(text.slice(0, -1)))))
    return resolved;
  return {
    ...resolved,
    result: { ...result, requests: [] },
    deferred: Math.max(resolved.deferred, 1),
  };
}
