import {
  type MessageId,
  type ZenDigestDecided,
  ZEN_DIGEST_HEADLINE_LIMIT,
  ZEN_DIGEST_MAX_FACTS,
  ZEN_DIGEST_USER_MESSAGES,
  ZenDigestOutput,
  type ZenDigestPart,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/**
 * The fixed head of the digest prompt, measured on 59 real cards. It comes first and never
 * changes, so a provider's prompt cache serves it for every card; the input follows it.
 */
const ZEN_DIGEST_INSTRUCTIONS = `You turn a coding agent's unread messages into the parts its user needs. The user runs 20 sessions and grasps each card in two seconds; the full text stays one tap away.

Input: the user's recent own messages, numbered U1, U2 (oldest first), and the agent's unread messages cut into numbered blocks B1, B2 (a paragraph, a list, a table each). Each block notes whether the user or something else (a tool, a timer, another agent) started its turn. When the user has an open decision, it follows as <open_decision> with its id, question and options.

Cut the blocks into parts. A part is one thing the user takes in: an answer to one of his messages, a result he asked for, a failure, a question to him, a thing only he can do, or a state (what the agent is doing, started, or plans).
Return only JSON:
{"parts":[{
 "kind":"answer"|"result"|"failure"|"question"|"todo"|"state",
 "answers": null | "U1" | "U2" ...,      // only when the part answers or completes that user message
 "topic": string,                         // 2 to 5 words
 "headline": string,                      // the one thing to know, at most 80 characters, plain words, no ids, hashes, paths or markdown
 "blocks": ["B2"],                        // the blocks that carry this part
 "focus": null | "B2",                    // a table or list block worth showing as is, the evidence
 "facts": [{"label":string,"value":string}],  // 0 to 3, a number, name or state that carries meaning; label <=14, value <=32 characters
 "state": "done"|"working"|"blocked"|"failed"|"waiting_on_user",
 "user_action": null | {"verb":string,"what":string}
}],
"decided": null | {"item": string, "option": string | null}}
Rules: "answers" may sit on an answer, result or failure part, whenever that part answers or completes that user message. A todo is only something the agent asks him to do; waiting on a device, a deploy, a timer or another session is a state. A step the agent skipped or could not do is a failure only when it changes something for him. Order parts by what the user needs most: a question or todo first, then answers, then results and failures, then states. A state is never an answer. A block may sit in one part only; blocks with nothing for the user (acknowledgements, restated requests) stay out. "decided" is null unless an <open_decision> is given and his newest message is a reply to it: then "item" is its id and "option" is the one option, copied verbatim, his message chose; "option" is null when he wrote about the decision but chose none of its options. Write in English. Put the JSON, as text, in the single "transcription" string of a JSON object. No text outside it.`;

const TYPED_LIMIT = 1_200;
const BLOCK_LIMIT = 3_000;
const MAX_BLOCKS = 60;
const FOCUS_TEXT_LIMIT = 6_000;

const clip = (text: string, limit: number) => Array.from(text).slice(0, limit).join("");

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

interface DigestInput {
  /** The prompt: the fixed head, then what changes. */
  readonly prompt: string;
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
}): DigestInput {
  const typed = source.typed.slice(-ZEN_DIGEST_USER_MESSAGES);
  const asks = typed.map((message, index) => ({
    id: `U${index + 1}`,
    messageId: message.messageId,
  }));
  const cut = source.unread
    .flatMap((message) =>
      blocksOf(message.text).map((text) => ({
        messageId: message.messageId,
        startedByTyped: message.startedByTyped,
        text: clip(text, BLOCK_LIMIT),
      })),
    )
    .slice(-MAX_BLOCKS);
  const blocks = cut.map((block, index) => ({ ...block, id: `B${index + 1}` }));
  const userLines = typed.map(
    (message, index) =>
      `<U${index + 1} at="${message.at}">${clip(message.text, TYPED_LIMIT)}</U${index + 1}>`,
  );
  const blockLines = blocks.map(
    (block) =>
      `<${block.id} started_by="${block.startedByTyped ? "the user" : "a tool, timer or another agent"}">${block.text}</${block.id}>`,
  );
  const decisionLines =
    source.decision === undefined
      ? []
      : [
          `<open_decision id="${source.decision.itemId}">${source.decision.text}\nOptions: ${source.decision.options
            .map((option) => JSON.stringify(option))
            .join(", ")}</open_decision>`,
        ];
  return {
    prompt: `${ZEN_DIGEST_INSTRUCTIONS}\n\n${[...userLines, ...blockLines, ...decisionLines].join("\n")}`,
    asks,
    blocks: blocks.map(({ id, messageId, text }) => ({ id, messageId, text })),
    decision: source.decision,
  };
}

interface ParsedDigest {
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

/** A headline of at most the limit in code points: cut on a word boundary, with an ellipsis. */
function clipHeadline(headline: string): string {
  const points = Array.from(headline);
  if (points.length <= ZEN_DIGEST_HEADLINE_LIMIT) return headline;
  const room = points.slice(0, ZEN_DIGEST_HEADLINE_LIMIT - 1);
  const lastSpace = room.findLastIndex((point) => /\s/.test(point));
  const kept = lastSpace > 0 ? room.slice(0, lastSpace) : room;
  return `${kept.join("").trimEnd()}…`;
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
            said.option !== null && decision.options.includes(said.option.trim())
              ? said.option.trim()
              : null,
        };
  const parts = decoded.value.parts.map((part) => ({
    ...part,
    headline: clipHeadline(part.headline),
    facts: part.facts.slice(0, ZEN_DIGEST_MAX_FACTS),
  }));
  return { parts, decided };
}

/** The blocks parts name as `focus`: the only block text a digest carries. */
export function focusBlocks(
  parts: ReadonlyArray<ZenDigestPart>,
  blocks: DigestInput["blocks"],
): DigestInput["blocks"] {
  const wanted = new Set(parts.flatMap((part) => (part.focus === null ? [] : [part.focus])));
  return blocks
    .filter((block) => wanted.has(block.id))
    .map((block) => ({ ...block, text: clip(block.text, FOCUS_TEXT_LIMIT) }));
}
