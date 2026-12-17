// What the Agenda assistant's model reads and how its answer becomes a result. The layout is the
// pack's contract with Codeguard (codeguard agenda-assistant/eval/prompt.mjs and resolve.mjs): the
// pack's examples are rendered with it, so any change here changes what the pack was calibrated on.
import type {
  AgendaAssistantInput,
  AgendaAssistantPack,
  AgendaAssistantResult,
} from "@t3tools/contracts";

const MESSAGE_LIMIT = 4_000;
const ASK_CONTEXT_LIMIT = 600;
const ASK_CONTEXT_MESSAGES = 2;
const QUOTE_LIMIT = 120;
const LINE_LIMIT = 300;
export const RECENTLY_CLOSED_LIMIT = 15;
const LIKELY_ITEMS = 5;
const MAX_PER_LIST = 16;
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
export function renderCall(pack: AgendaAssistantPack, input: AgendaAssistantInput) {
  return {
    system: `${renderSystem(pack)}\n# The open items now\n\n${renderOpenItems(input)}`,
    user: renderInput(input, { withItems: false }),
  };
}

export function renderInput(
  input: AgendaAssistantInput,
  { withItems = true }: { readonly withItems?: boolean } = {},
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
  out.push("pending decisions:");
  none(input.thread.decisions);
  for (const decision of input.thread.decisions) {
    out.push(`${decision.id} · ${quote(decision.quote, LINE_LIMIT)}`);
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
      `[${message.id}] ${message.who} · ${day(message.at)}${message.context ? " (context)" : ""}`,
    );
    const text = message.text;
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

const wordsOf = (text: string) =>
  new Set(
    (text.toLowerCase().match(/[a-zäöüß0-9]{4,}/g) ?? []).map((word) => word.replace(/s$/, "")),
  );

/**
 * The open items whose lines share the most rare words with `text`: each shared word weighs
 * log(items / items having it), and an item needs a score over 2.
 */
export function likelyItems<T extends { readonly lines: ReadonlyArray<string> }>(
  items: ReadonlyArray<T>,
  text: string,
  limit = LIKELY_ITEMS,
  min = 2,
): ReadonlyArray<T> {
  const want = wordsOf(text);
  const bags = items.map((item) => wordsOf(item.lines.join(" ")));
  const df = new Map<string, number>();
  for (const bag of bags) for (const word of bag) df.set(word, (df.get(word) ?? 0) + 1);
  return items
    .map((item, index) => ({
      item,
      score: [...bags[index]!]
        .filter((word) => want.has(word))
        .reduce((sum, word) => sum + Math.log(items.length / df.get(word)!), 0),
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
  readonly pass: "ask" | "turn";
  readonly messages: ReadonlyMap<
    string,
    { readonly id: string; readonly text: string; readonly who: string }
  >;
  readonly items: ReadonlyMap<string, string>;
  readonly decisions: ReadonlyMap<string, string>;
  readonly answers: ReadonlyMap<string, string>;
  readonly facts: ReadonlyMap<string, string>;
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
] as const;

type Loose = Record<string, unknown>;
const entries = (value: unknown): ReadonlyArray<Loose> =>
  Array.isArray(value)
    ? value.map((entry) => (typeof entry === "object" && entry !== null ? (entry as Loose) : {}))
    : [];
const str = (value: unknown) => (typeof value === "string" ? value : undefined);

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
  const cut = (
    from: { readonly id: string; readonly text: string } | undefined,
    wanted: unknown,
    where: string,
  ) => {
    if (from === undefined) return { start: 0, end: 0 };
    const hit = locate(from.text, wanted);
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
    outcome: null,
    ends: [],
    waits: [],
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
    out.requests.push({
      match:
        match === null || onClosed
          ? null
          : {
              itemId: id(ctx.items, match.item, where, "item"),
              relation: relation === "refines" || relation === "reopen" ? relation : "repeat",
            },
      kind: kind === "question" ? "question" : "work",
      messageId: from?.id ?? "",
      lines: lines.map((line, at) => cut(from, line, `${where}.lines[${at}]`)),
    });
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
    out.waives.push({
      itemId: id(ctx.items, waive.item, where, "item"),
      lineId: typeof waive.line === "number" ? waive.line : String(waive.line),
      messageId: from?.id ?? "",
      ...cut(from, waive.quote, where),
    });
  });
  entries(body.answers).forEach((entry, index) => {
    const where = `answers[${index}]`;
    const from = message(entry.message, where);
    if (from !== undefined && from.who !== "user") {
      errors.push(`${where}: ${String(entry.message)} is not the user's own words`);
    }
    const verdict = entry.verdict;
    if (verdict !== "go" && verdict !== "no" && verdict !== "other") {
      errors.push(`${where}: verdict ${String(verdict)}`);
    }
    out.answers.push({
      decisionId: id(ctx.decisions, entry.decision, where, "decision"),
      messageId: from?.id ?? "",
      ...cut(from, entry.quote, where),
      verdict: verdict === "go" || verdict === "no" ? verdict : "other",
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
    const options = Array.isArray(entry.options)
      ? entry.options.filter((option): option is string => typeof option === "string")
      : [];
    out.pending.push({
      kind: entry.kind === "act" ? "act" : "decide",
      messageId: from?.id ?? "",
      ...cut(from, entry.quote, where),
      ...(options.length > 0 ? { options } : {}),
      ...about(entry.about, where),
    });
  });
  entries(body.done).forEach((entry, index) => {
    const where = `done[${index}]`;
    out.done.push({
      decisionId: id(ctx.decisions, entry.decision, where, "decision"),
      messageId: message(entry.message, where)?.id ?? "",
    });
  });
  entries(body.evidence).forEach((entry, index) => {
    const where = `evidence[${index}]`;
    const itemId = id(ctx.items, entry.item, where, "item");
    const lineId = typeof entry.line === "number" ? entry.line : String(entry.line);
    if (entry.fact !== undefined && entry.fact !== null) {
      out.evidence.push({ itemId, lineId, factRef: id(ctx.facts, entry.fact, where, "fact") });
    } else {
      const from = message(entry.message, where);
      out.evidence.push({
        itemId,
        lineId,
        messageId: from?.id ?? "",
        ...cut(from, entry.quote, where),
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
    if (asked !== undefined && asked.who !== "user") {
      errors.push(`outcome.question: ${String(question.message)} is not the user's own words`);
    }
    out.outcome = {
      kind: "answer",
      messageId: from?.id ?? "",
      ...cut(from, entry.quote, "outcome"),
      question: { messageId: asked?.id ?? "", ...cut(asked, question.quote, "outcome.question") },
    };
  }
  return { result: errors.length > 0 ? null : out, errors, warnings, normalized, deferred };
}

export interface StoredMessage {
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
 * the offset. Only turn passes move the offset, so they see the user's steers.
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
    const read = ordered.slice(offset + 1, index + 1);
    passes.push({
      pass: "turn",
      fromSequence: read[0]!.sequence,
      uptoSequence: message.sequence,
      messages: read.map((entry) => ({ ...entry, context: false })),
      since,
      at: message.at,
    });
    offset = index;
    since = message.at;
  });
  return passes;
}

/** An item the match step may offer: open or recently closed, with every line. */
export interface PoolItem {
  readonly ref: string;
  readonly lines: ReadonlyArray<string>;
  readonly thread: string;
  readonly firstAt: string;
  readonly state: string;
}

export interface MatchInput {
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
  out.push("", "ITEMS THAT SHARE HIS WORDS, every line");
  if (input.candidates.length === 0) out.push("(none)");
  for (const candidate of input.candidates) {
    out.push(
      `${candidate.id} · thread ${candidate.thread} · first asked ${day(candidate.firstAt).slice(0, 10)} · ${candidate.state}`,
    );
    candidate.lines.forEach((line, index) =>
      out.push(`  ${index + 1}. ${quote(line, LINE_LIMIT)}`),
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

/** A live match call: the match pack and the open items in the system prompt, like the ask pass. */
export function renderMatchCall(pack: AgendaAssistantPack, input: MatchInput) {
  return {
    system: `${renderSystem(pack)}\n# The open items now\n\n${renderOpenItems(input)}`,
    user: renderMatchInput(input, { withItems: false }),
  };
}

/**
 * The match step after an ask pass: the user's message of four words or more that the pass left
 * unlinked gets one more call, "is this one of the tracked items?", with the three items sharing
 * most of his rare words. Null when no call is due.
 */
export function matchInputFor(
  input: AgendaAssistantInput,
  pool: ReadonlyArray<PoolItem>,
  result: AgendaAssistantResult | null,
  message: { readonly id: string; readonly text: string; readonly at: string },
): MatchInput | null {
  if (result === null || input.pass !== "ask") return null;
  const mine = result.requests.filter((request) => request.messageId === message.id);
  if (mine.some((request) => request.match !== null)) return null;
  if ((message.text.match(/[\p{L}\p{N}]+/gu) ?? []).length < MATCH_MIN_WORDS) return null;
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
  return {
    items: input.items,
    thread: input.thread.title,
    at: message.at,
    message: message.text,
    lines,
    candidates,
    closed: input.closed,
  };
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
): MatchOutcome {
  const body = typeof answer === "object" && answer !== null ? (answer as Loose) : {};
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
