import {
  type MessageId,
  type ZenDigestDecided,
  ZEN_DIGEST_BLOCK_TEXT_LIMIT,
  ZEN_DIGEST_CONTEXT_LIMIT,
  ZEN_DIGEST_FOR_LIMIT,
  ZEN_DIGEST_HEADLINE_LIMIT,
  ZEN_DIGEST_MAX_BLOCKS,
  ZEN_DIGEST_MAX_PARTS,
  ZEN_DIGEST_LINK_LABEL_LIMIT,
  ZEN_DIGEST_MAX_FACTS,
  ZEN_DIGEST_MAX_LINKS,
  ZEN_DIGEST_MAX_OPTIONS,
  ZEN_DIGEST_OPTION_DETAIL_LIMIT,
  ZEN_DIGEST_OPTION_LABEL_LIMIT,
  ZEN_DIGEST_SHORT_LIMIT,
  ZEN_DIGEST_TITLE_LIMIT,
  ZEN_DIGEST_USER_MESSAGES,
  ZenDigestOutput,
  type ZenDigestLink,
  type ZenDigestPart,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/**
 * The fixed head of the digest prompt, measured on the real cards. It comes first and never
 * changes, so a provider's prompt cache serves it for every card; the input follows it.
 */
const ZEN_DIGEST_INSTRUCTIONS = `You turn a coding agent's unread messages into the parts its user needs. The user runs 20 sessions and grasps each card in two seconds; the full text stays one tap away.

Input: the session's project and title, his open requests to it (oldest first), the earlier conversation before the unread part, how many minutes passed between his last message and these unread ones, the user's recent own messages, numbered U1, U2 (oldest first), and the agent's unread messages cut into numbered blocks B1, B2 (a paragraph, a list, a table each). Each block notes whether the user or something else (a tool, a timer, another agent) started its turn.

Return only JSON:
{"context": string,   // cards without a question only; first line of the card: what this is for, in his own words where they exist, e.g. "For your request "cheap 2 TB NVMe for the NAS" (Dec 8)"; name the project and the goal, never the agent's internal names; when he wrote here less than 30 minutes ago, a short quote of what he just said is enough
 "title": string,   // what the card asks of him or tells him, at most 70 characters: for questions, what he decides ("2 decisions: an SSD offer and the dartboard order"); otherwise the one thing to know
 "parts":[{
 "kind":"answer"|"result"|"failure"|"question"|"todo"|"state",
 "answers": null | "U1" | "U2" ...,      // only when the part answers or completes that user message
 "topic": string,                         // 2 to 5 words
 "headline": string,                      // the one thing to know, at most 80 characters, plain words, no ids, hashes, paths or markdown
 "blocks": ["B2"],                        // the blocks that carry this part
 "focus": null | "B2",                    // a table or list block worth showing as is, the evidence
 "facts": [{"label":string,"value":string,"url":null|string}],  // 0 to 3, a number, name or state that carries meaning, about this part only; label <=14, value <=32 characters
 "state": "done"|"working"|"blocked"|"failed"|"waiting_on_user",
 "user_action": null | {"verb":string,"what":string},
 "links": null | [{"label":string,"url":string}],  // answer or result only: up to 3 pages it points at (an order, a listing), when the input gives them
 "for": null | string,                   // question only: what this question is for, from its own request or earlier choice, like the card context but about this question only
 "ask": null | string,                    // question only: the question as he would read it, one plain sentence ending in "?", naming the thing, its price or size, and the catch
 "short": null | string,                    // question only: 1 or 2 words naming this question from its subject ("SSD", "Dartboard"), at most 14 characters, no verbs
 "options": null | [{"label":string,"detail":string|null,"recommended":boolean,"url":null|string}]  // question only: the choices the agent offers or that the question implies, 2 to 5; label <=40 characters; detail <=60 characters (price, size, where, effect)
}]}
Context rules: he arrives cold from twenty other sessions unless he wrote here in the last 30 minutes. Every term the card relies on (a rule of his, a person or session name, a part, a model, an id, "the X") is either said plainly where it is used ("your rule: only PCIe 4.0 SSDs") using the earlier conversation, or left out. Never write "as discussed", "your mandate" or "the X" for something the card does not say. The context and "for" lines follow the same rule: they name the request by what he asked for, never by a nickname ("your laptop switch", "the rerun"). A part he can act on or must understand names its things in full: a session or agent by its role ("the NeuBuy buying session"), a file or fix by what it does. Fewer facts are better than facts that need the earlier conversation; drop a fact he could not read cold. Leave context empty when there is no request or earlier choice to name; never describe T3, its sessions or what is not there. An ask states the choice and its consequence in plain words ("Buy it anyway? PCIe 3.0 is about half as fast for big copies, fine as NAS cache"). The ask names the choice in one or two short sentences; prices, sizes and other details stay on the options. For example "Which darts should come with the Blade 6 board?", never "…the CUESOUL 22 g for about 101 € or the De Decker 24 g for about 93 €?"; a price belongs in the ask only when there is one thing to buy or not. Rules: every question the agent puts to him becomes a question part, also one asked in passing at the end of a report ("Close this thread?", "Keep X?"); one question part per separate decision; each question carries its own facts and options, never another question's. When the agent compares items (offers, models, plans), they are the options of that question, not facts. Labels and options in everyday words, never shorthand copied from the agent's text. URLs: copy a URL only from the input, exactly as written there, never one you made up, completed or guessed; a fact's url is the page its number comes from, an option's url its listing, and links hold what an answer or result points at; leave a url null when the input names none. "answers" may sit on an answer, result or failure part, whenever that part answers or completes that user message. A todo is something the agent asks him to do, a test or check included ("then you can test it: ..."); it is not waiting on a device, a deploy, a timer or another session, which is a state. A step the agent skipped or could not do is a failure only when it changes something for him. Order parts by what the user needs most: a question or todo first, then answers, then results and failures, then states. A state is never an answer. A block may sit in one part only; blocks with nothing for the user (acknowledgements, restated requests) stay out. Write in English. No text outside the JSON.

When the input ends with an <open_decision> (its id, question and options) and his newest message is a reply to it, add to the JSON object a top-level "decided": {"item": string, "option": string | null}: "item" is its id and "option" is the one option, copied verbatim, his message chose; "option" is null when he wrote about the decision but chose none of its options. Otherwise leave "decided" out. Earlier unread messages of the same thread were already turned into a card; when the input holds an <earlier_card> block it lists that card's title and headlines. It is context only: make parts from the numbered blocks, never from <earlier_card>. Put the JSON, as text, in the single "transcription" string of a JSON object.`;

const TYPED_LIMIT = 1_200;
const BLOCK_LIMIT = 3_000;
const MAX_BLOCKS = 60;
/** The agent text of one digest call, newest kept: a long turn never grows the call. */
const AGENT_TEXT_LIMIT = 8_000;
const MAX_REQUESTS = 4;
const REQUEST_LIMIT = 600;
/** The conversation before the unread part, newest kept. */
const EARLIER_LIMIT = 6_000;
const EARLIER_LINE_LIMIT = 1_500;

/**
 * Quoted text is data: its `<` becomes `&lt;`, so no message can close one of our tags or open
 * another (`</B1>`, `<open_decision`). The model's copies of an option are unescaped to compare.
 */
const quote = (text: string) => text.replaceAll("<", "&lt;");
const quoteAttribute = (text: string) => quote(text).replaceAll('"', "&quot;");

/** The newest of `lines` that fit `limit` characters together, in their own order. */
function newestWithin(lines: ReadonlyArray<string>, limit: number): Array<string> {
  let room = limit;
  const kept: Array<string> = [];
  for (const line of lines.toReversed()) {
    room -= line.length;
    if (room < 0) break;
    kept.unshift(line);
  }
  return kept;
}
const unquote = (text: string) => text.replaceAll("&lt;", "<");

const clip = (text: string, limit: number) => Array.from(text).slice(0, limit).join("");

/**
 * Whether a finished turn's text can hold something for him: more than one line, long, or a
 * question to him. A short one-line reply, with or without a tool call behind it, costs no call.
 */
export function digestWorthy(reply: string): boolean {
  const text = reply.trim();
  return text.includes("\n") || text.length >= 160 || text.endsWith("?");
}

/**
 * Whether the user typed it in a client. The server also stamps `createdBy: "user"` on context
 * handoffs, restart notes and tool alerts (creationSource "server"), which are not his words.
 */
export function isTypedUserMessage(message: {
  readonly role: string;
  readonly createdBy: string;
  readonly creationSource: string;
  readonly scheduledTaskId?: unknown;
  readonly idleCompaction?: unknown;
}): boolean {
  return (
    message.role === "user" &&
    message.createdBy === "user" &&
    (message.creationSource === "web" || message.creationSource === "mobile") &&
    message.scheduledTaskId === undefined &&
    message.idleCompaction === undefined
  );
}

function blocksOf(text: string): Array<string> {
  return text
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter((block) => block !== "");
}

interface DigestTyped {
  readonly messageId: MessageId;
  readonly at: string;
  readonly text: string;
}

interface DigestUnread {
  readonly messageId: MessageId;
  readonly text: string;
  /** Whether his typed message started the turn that wrote it. */
  readonly startedByTyped: boolean;
}

interface DigestDecision {
  readonly itemId: string;
  readonly text: string;
  readonly options: ReadonlyArray<string>;
}

interface DigestCarried {
  readonly title: string | undefined;
  readonly headlines: ReadonlyArray<string>;
}

/** What the card's context line and each question's "for" read, besides the unread messages. */
interface DigestSession {
  readonly project: string;
  readonly title: string;
  /** His open requests to the thread, oldest first. */
  readonly requests: ReadonlyArray<{ readonly at: string; readonly text: string }>;
  /** The conversation before the unread part, oldest first. */
  readonly earlier: ReadonlyArray<{ readonly who: "user" | "agent"; readonly text: string }>;
  /** Minutes from his last typed message in the thread to the unread ones; null when he wrote none. */
  readonly seenMinutesBefore: number | null;
}

interface DigestInput {
  /** The prompt: the fixed head, then what changes. */
  readonly prompt: string;
  /** Every http(s) address the messages hold, as written: the only ones a digest may point at. */
  readonly urls: ReadonlySet<string>;
  readonly asks: ReadonlyArray<{ readonly id: string; readonly messageId: MessageId }>;
  readonly blocks: ReadonlyArray<{
    readonly id: string;
    readonly messageId: MessageId;
    readonly text: string;
  }>;
  readonly decision: DigestDecision | undefined;
}

/** His last typed messages as U1.., and the unread agent messages as numbered blocks B1... */
export function buildDigestInput(source: {
  readonly typed: ReadonlyArray<DigestTyped>;
  readonly unread: ReadonlyArray<DigestUnread>;
  readonly decision?: DigestDecision | undefined;
  /** What the thread's earlier digest of the same unread window said, as context only. */
  readonly carried?: DigestCarried | undefined;
  readonly session?: DigestSession | undefined;
}): DigestInput {
  const typed = source.typed.slice(-ZEN_DIGEST_USER_MESSAGES);
  const asks = typed.map((message, index) => ({
    id: `U${index + 1}`,
    messageId: message.messageId,
  }));
  const all = source.unread
    .flatMap((message) =>
      blocksOf(message.text).map((text) => ({
        messageId: message.messageId,
        startedByTyped: message.startedByTyped,
        text: clip(text, BLOCK_LIMIT),
      })),
    )
    .slice(-MAX_BLOCKS);
  let room = AGENT_TEXT_LIMIT;
  const cut = all.toReversed().filter((block) => {
    room -= block.text.length;
    return room >= 0;
  });
  cut.reverse();
  const blocks = cut.map((block, index) => ({ ...block, id: `B${index + 1}` }));
  const userLines = typed.map(
    (message, index) =>
      `<U${index + 1} at="${message.at}">${quote(clip(message.text, TYPED_LIMIT))}</U${index + 1}>`,
  );
  const blockLines = blocks.map(
    (block) =>
      `<${block.id} started_by="${block.startedByTyped ? "the user" : "a tool, timer or another agent"}">${quote(block.text)}</${block.id}>`,
  );
  const carriedLines =
    source.carried === undefined || source.carried.headlines.length === 0
      ? []
      : [
          `<earlier_card>${quote(
            [
              ...(source.carried.title === undefined ? [] : [source.carried.title]),
              ...source.carried.headlines,
            ].join("\n"),
          )}</earlier_card>`,
        ];
  const session = source.session;
  const sessionLines =
    session === undefined
      ? []
      : [
          `<session project="${quoteAttribute(session.project)}" title="${quoteAttribute(session.title)}"/>`,
          ...session.requests
            .slice(0, MAX_REQUESTS)
            .map(
              (request) =>
                `<his_request at="${quoteAttribute(request.at)}">${quote(clip(request.text, REQUEST_LIMIT))}</his_request>`,
            ),
          ...(session.earlier.length === 0
            ? []
            : [
                `<earlier>\n${quote(
                  newestWithin(
                    session.earlier.map(
                      (line) => `${line.who}: ${clip(line.text, EARLIER_LINE_LIMIT)}`,
                    ),
                    EARLIER_LIMIT,
                  ).join("\n\n"),
                )}\n</earlier>`,
              ]),
          ...(session.seenMinutesBefore === null
            ? []
            : [`<last_seen minutes_before="${session.seenMinutesBefore}"/>`]),
        ];
  const decisionLines =
    source.decision === undefined
      ? []
      : [
          `<open_decision id="${quote(source.decision.itemId)}">${quote(source.decision.text)}\nOptions: ${quote(
            source.decision.options.map((option) => JSON.stringify(option)).join(", "),
          )}</open_decision>`,
        ];
  const urls = urlsIn([
    ...typed.map((message) => clip(message.text, TYPED_LIMIT)),
    ...blocks.map((block) => block.text),
    ...(session?.requests ?? []).map((request) => clip(request.text, REQUEST_LIMIT)),
    ...(session?.earlier ?? []).map((line) => clip(line.text, EARLIER_LINE_LIMIT)),
  ]);
  return {
    urls,
    prompt: `${ZEN_DIGEST_INSTRUCTIONS}\n\n${[...sessionLines, ...userLines, ...blockLines, ...carriedLines, ...decisionLines].join("\n")}`,
    asks,
    blocks: blocks.map(({ id, messageId, text }) => ({ id, messageId, text })),
    decision: source.decision,
  };
}

interface ParsedDigest {
  /** Addresses the model wrote that the messages never held, left out of the digest. */
  readonly droppedUrls: ReadonlyArray<string>;
  /** First line of a card without a question: what it is for; null when none or a question leads. */
  readonly context: string | null;
  /** What the card decides or the one thing to know; null when the model wrote none. */
  readonly title: string | null;
  readonly parts: ReadonlyArray<ZenDigestPart>;
  /** Set only for the decision that was offered; an option that is none of its options is null. */
  readonly decided: ZenDigestDecided | null;
}

const decodeOutput = Schema.decodeUnknownOption(ZenDigestOutput);

/** The JSON the model wrote, whether bare, fenced, or inside a `transcription` string. */
function readJson(answer: string, depth = 0): unknown {
  if (depth > 2) return undefined;
  const text = answer.trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (
    typeof parsed === "object" &&
    parsed !== null &&
    "transcription" in parsed &&
    !("parts" in parsed)
  ) {
    return typeof parsed.transcription === "string"
      ? readJson(parsed.transcription, depth + 1)
      : undefined;
  }
  return parsed;
}

/** Text of at most `limit` code points: cut on a word boundary, with an ellipsis. */
function clipText(text: string, limit: number): string {
  const points = Array.from(text);
  if (points.length <= limit) return text;
  const room = points.slice(0, limit - 1);
  const lastSpace = room.findLastIndex((point) => /\s/.test(point));
  const kept = lastSpace > 0 ? room.slice(0, lastSpace) : room;
  return `${kept.join("").trimEnd()}…`;
}

/** What a question is for, clipped; null when the model wrote none. */
function forOf(purpose: string | null | undefined): string | null {
  const text = purpose?.trim() ?? "";
  return text === "" ? null : clipText(text, ZEN_DIGEST_FOR_LIMIT);
}

/** A question's short name: the model's, else the first two words of its topic. */
function shortOf(short: string | null | undefined, topic: string): string | null {
  const named = short?.trim() ?? "";
  const label = named !== "" ? named : topic.trim().split(/\s+/).slice(0, 2).join(" ");
  return label === "" ? null : clipText(label, ZEN_DIGEST_SHORT_LIMIT);
}

const URL_IN_TEXT = /https?:\/\/[^\s<>"'`]+/gi;
const URL_TRAILING = /[.,;:!?)\]}>'"]+$/;

/** An address as a sentence leaves it: without the punctuation that follows it. */
const trimUrl = (raw: string) => raw.trim().replace(URL_TRAILING, "");

/** The http(s) addresses in `texts`, trimmed of trailing punctuation. */
function urlsIn(texts: ReadonlyArray<string>): Set<string> {
  const found = new Set<string>();
  for (const text of texts) {
    for (const match of text.matchAll(URL_IN_TEXT)) found.add(trimUrl(match[0]));
  }
  return found;
}

/**
 * The address to keep: http or https, and written exactly so in the messages. Anything else, an
 * invented address or another scheme, is left out and noted in `dropped`.
 */
function keepUrl(
  raw: string | null | undefined,
  allowed: ReadonlySet<string>,
  dropped: Array<string>,
): string | undefined {
  if (raw == null || raw.trim() === "") return undefined;
  const url = trimUrl(raw);
  const web = /^https?:\/\//i.test(url) && URL.canParse(url);
  if (web && allowed.has(url)) return url;
  dropped.push(raw.trim());
  return undefined;
}

const withUrl = (url: string | undefined) => (url === undefined ? {} : { url });

/** An answer or result's links: at most three pages the messages named; others carry none. */
function pageLinks(
  kind: string,
  links: ReadonlyArray<{ readonly label: string; readonly url: string }> | null | undefined,
  allowed: ReadonlySet<string>,
  dropped: Array<string>,
): { readonly links?: ReadonlyArray<ZenDigestLink> } {
  if ((kind !== "answer" && kind !== "result") || links == null) return {};
  const kept: Array<ZenDigestLink> = [];
  for (const link of links) {
    const url = keepUrl(link.url, allowed, dropped);
    if (url === undefined || kept.some((entry) => entry.url === url)) continue;
    const label = link.label.trim() === "" ? new URL(url).hostname : link.label.trim();
    kept.push({ label: clipText(label, ZEN_DIGEST_LINK_LABEL_LIMIT), url });
  }
  return kept.length === 0 ? {} : { links: kept.slice(0, ZEN_DIGEST_MAX_LINKS) };
}

/** The options of a question, clipped to what the card draws; fewer than two are no choice. */
function clipOptions(
  options: ReadonlyArray<{
    readonly label: string;
    readonly detail?: string | null | undefined;
    readonly recommended?: boolean | undefined;
    readonly url?: string | null | undefined;
  }>,
  allowed: ReadonlySet<string>,
  dropped: Array<string>,
): ZenDigestPart["options"] {
  const kept = options
    .filter((option) => option.label.trim() !== "")
    .slice(0, ZEN_DIGEST_MAX_OPTIONS)
    .map((option) => ({
      label: clipText(option.label.trim(), ZEN_DIGEST_OPTION_LABEL_LIMIT),
      detail:
        option.detail == null || option.detail.trim() === ""
          ? null
          : clipText(option.detail.trim(), ZEN_DIGEST_OPTION_DETAIL_LIMIT),
      recommended: option.recommended === true,
      ...withUrl(keepUrl(option.url, allowed, dropped)),
    }));
  return kept.length >= 2 ? kept : null;
}

/**
 * The model's answer as a digest, or null when it is in no known form: a wrong shape, a part
 * naming a message or block the input did not have. A broken digest is never repaired; a headline
 * or fact list that only runs over its limit is clipped, since the rest of it is sound.
 */
export function parseDigest(answer: string, input: DigestInput): ParsedDigest | null {
  const decoded = decodeOutput(readJson(answer));
  if (Option.isNone(decoded)) return null;
  const askIds = new Set(input.asks.map((ask) => ask.id));
  const blockIds = new Set(input.blocks.map((block) => block.id));
  for (const part of decoded.value.parts) {
    if (part.answers !== null && !askIds.has(part.answers)) return null;
    if (part.focus !== null && !blockIds.has(part.focus)) return null;
    if (part.blocks.some((id) => !blockIds.has(id))) return null;
  }
  const said = decoded.value.decided;
  const decision = input.decision;
  const decided: ZenDigestDecided | null =
    said === null || said === undefined || decision === undefined || said.item !== decision.itemId
      ? null
      : {
          item: decision.itemId,
          option:
            said.option !== null && decision.options.includes(unquote(said.option.trim()))
              ? unquote(said.option.trim())
              : null,
        };
  const kept = decoded.value.parts.slice(0, ZEN_DIGEST_MAX_PARTS);
  // A card shows at most this many blocks as is: later focus picks fall back to the headline.
  const shown = new Set(
    [...new Set(kept.flatMap((part) => (part.focus === null ? [] : [part.focus])))].slice(
      0,
      ZEN_DIGEST_MAX_BLOCKS,
    ),
  );
  const dropped: Array<string> = [];
  const parts = kept.map(({ ask, options, short, for: purpose, links, ...part }) => ({
    ...part,
    // A source address on a fact or a listing on an option stands only when the messages gave it.
    facts: part.facts.slice(0, ZEN_DIGEST_MAX_FACTS).map((fact) => ({
      label: fact.label,
      value: fact.value,
      ...withUrl(keepUrl(fact.url, input.urls, dropped)),
    })),
    ...pageLinks(part.kind, links, input.urls, dropped),
    focus: part.focus !== null && shown.has(part.focus) ? part.focus : null,
    headline: clipText(part.headline, ZEN_DIGEST_HEADLINE_LIMIT),
    // Only a question carries a choice; the other kinds never show one.
    ask: part.kind === "question" && ask != null && ask.trim() !== "" ? ask.trim() : null,
    options:
      part.kind === "question" && options != null
        ? clipOptions(options, input.urls, dropped)
        : null,
    short: part.kind === "question" ? shortOf(short, part.topic) : null,
    for: part.kind === "question" ? forOf(purpose) : null,
  }));
  const title = decoded.value.title?.trim() ?? "";
  const context = decoded.value.context?.trim() ?? "";
  return {
    // A card with a question puts what it is for on each question; its own line would mislead.
    context:
      context === "" || parts.some((part) => part.kind === "question")
        ? null
        : clipText(context, ZEN_DIGEST_CONTEXT_LIMIT),
    title: title === "" ? null : clipText(title, ZEN_DIGEST_TITLE_LIMIT),
    parts,
    decided,
    droppedUrls: dropped,
  };
}

/** The blocks parts name as `focus`: the only block text a digest carries. */
export function focusBlocks(
  parts: ReadonlyArray<ZenDigestPart>,
  blocks: DigestInput["blocks"],
): DigestInput["blocks"] {
  const wanted = new Set(parts.flatMap((part) => (part.focus === null ? [] : [part.focus])));
  return blocks
    .filter((block) => wanted.has(block.id))
    .slice(0, ZEN_DIGEST_MAX_BLOCKS)
    .map((block) => ({ ...block, text: clip(block.text, ZEN_DIGEST_BLOCK_TEXT_LIMIT) }));
}

const foldReply = (text: string) =>
  text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

const AFFIRMING = new Set(["yes", "y", "yep", "ok", "okay", "sure", "go", "do it", "approve"]);

/**
 * The option his typed reply picks. Only his words decide: the options his reply matches by
 * normalised exact text, a unique prefix, its number, or a plain yes against the one affirming
 * option are the candidates. One candidate closes; with several, the model's pick settles it
 * only when it is one of them; with none, nothing closes whatever the model says.
 */
export function matchDecisionOption(input: {
  readonly reply: string;
  readonly options: ReadonlyArray<string>;
  /** The option the model says he chose, verbatim; null when it named none. */
  readonly said: string | null;
}): string | null {
  const reply = foldReply(input.reply);
  if (reply === "") return null;
  const folded = input.options.map((option) => [option, foldReply(option)] as const);
  const exact = folded.filter(([, text]) => text === reply);
  const number = /^\d{1,2}$/.test(reply) ? input.options[Number(reply) - 1] : undefined;
  const affirming = AFFIRMING.has(reply) ? folded.filter(([, text]) => AFFIRMING.has(text)) : [];
  const wording = folded.filter(([, text]) => text !== "" && text.startsWith(reply));
  const candidates = [
    ...new Set(
      (exact.length > 0
        ? exact
        : number !== undefined
          ? [[number, ""] as const]
          : wording.length > 0
            ? wording
            : affirming
      ).map(([option]) => option),
    ),
  ];
  if (candidates.length === 1) return candidates[0] ?? null;
  const said = input.said === null ? null : unquote(input.said.trim());
  return said !== null && candidates.includes(said) ? said : null;
}

/**
 * The fixed head of the context judge's prompt, measured on the corpus. It lists the terms a card
 * uses that a reader arriving cold cannot understand from the card itself.
 */
const ZEN_DIGEST_JUDGE = `You check one card shown to a busy user who arrives at it cold, from twenty other sessions, unless the card says he wrote in this session minutes ago.

He knows the names listed in <known_names>, his shops, brands, product names and ordinary technical words, and every request of his the card quotes.

List only references whose meaning he needs to act or understand the card, and that the card itself never gives: a rule, plan or earlier choice named but not stated ("your mandate", "the plan we picked"), a person, agent or session referred to by a name whose role the card does not say ("Dealer"), "the X" or "that one" for a thing the card never introduced, an internal id or code name, or a question whose purpose the card never says. Also list a "For:" line that is about a different subject than the question under it. When he wrote in this session less than 30 minutes ago, references to what he just wrote are fine. Do not list a fact label, a number, or a detail he could skip without misunderstanding the card.

For each, say whether it blocks: true when without it he cannot tell what he is asked to decide or do, or what happened to something he asked for, and always true for a rule, plan, person, agent or session named in a question or its options without saying what it is; false when it is a detail he can skip.

Return only JSON: {"undefined": [{"term": string, "why": string, "blocks": boolean}]}, an empty list when the card stands on its own.`;

/**
 * The judge's prompt: its fixed head, then the names he knows, then the card as the reader sees
 * it. What changes comes last, so the head stays cached.
 */
export function digestJudgePrompt(cardText: string, known: ReadonlyArray<string>): string {
  return `${ZEN_DIGEST_JUDGE} Put the JSON, as text, in the single "transcription" string of a JSON object.\n\n<known_names>${quote(known.join("; "))}</known_names>\n\n${cardText}`;
}

/**
 * A digest as its reader sees it, for the judge: the project, when he last wrote, each question's
 * for, ask, facts and options, and the context or title of a card without a question.
 */
export function digestCardText(input: {
  readonly project: string;
  readonly seenMinutesBefore: number | null;
  readonly context: string | null;
  readonly title: string | null;
  readonly parts: ReadonlyArray<ZenDigestPart>;
}): string {
  const lines: Array<string> = [];
  if (input.seenMinutesBefore !== null) {
    lines.push(
      `[He last wrote in this session ${input.seenMinutesBefore} minutes before this card.]`,
    );
  }
  if (input.project !== "") lines.push(`Project: ${input.project}`);
  const hasQuestion = input.parts.some((part) => part.kind === "question");
  if (input.context !== null && !hasQuestion) lines.push(input.context);
  if (!hasQuestion && input.title !== null) lines.push(input.title);
  for (const part of input.parts) {
    if (part.kind === "question") {
      if (part.for != null && part.for !== "") lines.push(`For: ${part.for}`);
      lines.push(part.ask ?? part.headline);
      for (const fact of part.facts) lines.push(`${fact.label}: ${fact.value}`);
      for (const option of part.options ?? []) {
        lines.push(`( ) ${option.label}${option.detail === null ? "" : ` · ${option.detail}`}`);
      }
    } else {
      lines.push(part.headline);
      for (const fact of part.facts) lines.push(`${fact.label}: ${fact.value}`);
    }
  }
  return lines.join("\n");
}

const JudgeAnswer = Schema.Struct({
  undefined: Schema.Array(
    Schema.Struct({ term: Schema.String, blocks: Schema.optional(Schema.Boolean) }),
  ),
});
const decodeJudge = Schema.decodeUnknownOption(JudgeAnswer);

/**
 * The terms a judge run says block a cold reader. Null when the answer is in no known form: a
 * judge that did not answer says nothing about the card.
 */
export function parseJudgeTerms(answer: string): ReadonlyArray<string> | null {
  const decoded = decodeJudge(readJson(answer));
  if (Option.isNone(decoded)) return null;
  return decoded.value.undefined.flatMap((entry) =>
    entry.blocks === true && entry.term.trim() !== "" ? [entry.term.trim()] : [],
  );
}

/** What the digest is asked once more, naming what the last version left a cold reader without. */
export function cardReviewNote(terms: ReadonlyArray<string>): string {
  return `<card_review>A reader arriving cold could not understand these on the last version of this card: ${terms
    .map((term) => JSON.stringify(term))
    .join(", ")}. Say each plainly where it is used, or leave it out.</card_review>`;
}
