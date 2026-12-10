import * as Schema from "effect/Schema";

import { IsoDateTime, MessageId, RunId, ThreadId } from "./baseSchemas.ts";

/**
 * A digest of a thread's unread agent messages, the content of a Zen card: the parts the user
 * takes in, each linked to the message of his own it answers. The model names his messages U1..U3
 * and the agent's blocks B1..Bn; the stored digest resolves them to message ids and text.
 */
export const ZenDigestPartKind = Schema.Literals([
  "answer",
  "result",
  "failure",
  "question",
  "todo",
  "state",
]);
export type ZenDigestPartKind = typeof ZenDigestPartKind.Type;

export const ZenDigestPartState = Schema.Literals([
  "done",
  "working",
  "blocked",
  "failed",
  "waiting_on_user",
]);
export type ZenDigestPartState = typeof ZenDigestPartState.Type;

/** The user's last typed messages the digest sees, oldest first. */
export const ZEN_DIGEST_USER_MESSAGES = 3;
export const ZEN_DIGEST_HEADLINE_LIMIT = 80;
export const ZEN_DIGEST_MAX_FACTS = 3;
/** What one card holds: parts, and the blocks it shows as is, each cut to a text size. */
export const ZEN_DIGEST_MAX_PARTS = 8;
export const ZEN_DIGEST_MAX_BLOCKS = 3;
export const ZEN_DIGEST_BLOCK_TEXT_LIMIT = 4_000;
export const ZEN_DIGEST_TITLE_LIMIT = 70;
export const ZEN_DIGEST_SHORT_LIMIT = 14;
export const ZEN_DIGEST_FOR_LIMIT = 200;
export const ZEN_DIGEST_MAX_MISSING = 8;
export const ZEN_DIGEST_RUN_FAILURE_MESSAGE_LIMIT = 300;
export const ZEN_DIGEST_MISSING_TERM_LIMIT = 80;
export const ZEN_DIGEST_CONTEXT_LIMIT = 240;
export const ZEN_DIGEST_MAX_OPTIONS = 5;
export const ZEN_DIGEST_OPTION_LABEL_LIMIT = 40;
export const ZEN_DIGEST_OPTION_DETAIL_LIMIT = 60;

export const ZEN_DIGEST_MAX_LINKS = 3;
export const ZEN_DIGEST_LINK_LABEL_LIMIT = 40;
export const ZEN_DIGEST_URL_LIMIT = 2_000;

/** An http or https address the server found verbatim in the messages the digest read. */
const ZenDigestUrl = Schema.String.check(Schema.isMaxLength(ZEN_DIGEST_URL_LIMIT));

/** `url` is the source behind the number, such as the sold list behind a median. */
const ZenDigestFact = Schema.Struct({
  label: Schema.String,
  value: Schema.String,
  url: Schema.optional(ZenDigestUrl),
});

/** What a fact looks like as the model writes it: a missing url may be null. */
const ZenDigestModelFact = Schema.Struct({
  label: Schema.String,
  value: Schema.String,
  url: Schema.optional(Schema.NullOr(Schema.String)),
});

/** A page an answer or result points at, such as the order it reports. */
export const ZenDigestLink = Schema.Struct({
  label: Schema.String.check(Schema.isMaxLength(ZEN_DIGEST_LINK_LABEL_LIMIT)),
  url: ZenDigestUrl,
});
export type ZenDigestLink = typeof ZenDigestLink.Type;

/** One choice of a question part: his pick sends its label as his reply to the thread. */
export const ZenDigestOption = Schema.Struct({
  label: Schema.String.check(Schema.isMaxLength(ZEN_DIGEST_OPTION_LABEL_LIMIT)),
  detail: Schema.NullOr(Schema.String.check(Schema.isMaxLength(ZEN_DIGEST_OPTION_DETAIL_LIMIT))),
  recommended: Schema.Boolean,
  /** The listing behind the choice, when the messages gave one. */
  url: Schema.optional(ZenDigestUrl),
});
export type ZenDigestOption = typeof ZenDigestOption.Type;

const ZenDigestModelOption = Schema.Struct({
  label: Schema.String,
  detail: Schema.optional(Schema.NullOr(Schema.String)),
  recommended: Schema.optional(Schema.Boolean),
  url: Schema.optional(Schema.NullOr(Schema.String)),
});

/** The fields of a part as the model writes them: its overruns are clipped, never rejected. */
const zenDigestPartFields = {
  kind: ZenDigestPartKind,
  /** The user message (`U1`..) this part answers or completes. */
  answers: Schema.NullOr(Schema.String),
  topic: Schema.String,
  headline: Schema.String,
  /** The agent's blocks (`B1`..) that carry this part. */
  blocks: Schema.Array(Schema.String),
  /** A table or list block worth showing as is. */
  focus: Schema.NullOr(Schema.String),
  facts: Schema.Array(ZenDigestFact),
  state: ZenDigestPartState,
  user_action: Schema.NullOr(Schema.Struct({ verb: Schema.String, what: Schema.String })),
};

const ZenDigestModelPart = Schema.Struct({
  ...zenDigestPartFields,
  facts: Schema.Array(ZenDigestModelFact),
  links: Schema.optional(
    Schema.NullOr(Schema.Array(Schema.Struct({ label: Schema.String, url: Schema.String }))),
  ),
  ask: Schema.optional(Schema.NullOr(Schema.String)),
  short: Schema.optional(Schema.NullOr(Schema.String)),
  for: Schema.optional(Schema.NullOr(Schema.String)),
  options: Schema.optional(Schema.NullOr(Schema.Array(ZenDigestModelOption))),
});

/** A stored part, within the limits the card is drawn for. */
export const ZenDigestPart = Schema.Struct({
  ...zenDigestPartFields,
  headline: Schema.String.check(Schema.isMaxLength(ZEN_DIGEST_HEADLINE_LIMIT)),
  facts: Schema.Array(ZenDigestFact).check(Schema.isMaxLength(ZEN_DIGEST_MAX_FACTS)),
  /** Answer and result parts only: up to three pages they point at. Absent when none. */
  links: Schema.optional(
    Schema.Array(ZenDigestLink).check(Schema.isMaxLength(ZEN_DIGEST_MAX_LINKS)),
  ),
  /** Question parts only: the question as he reads it, one sentence ending in "?". */
  ask: Schema.optional(Schema.NullOr(Schema.String)),
  /** Question parts only: 1 or 2 words naming the question, for the card's "Next: <word>" line. */
  short: Schema.optional(
    Schema.NullOr(Schema.String.check(Schema.isMaxLength(ZEN_DIGEST_SHORT_LIMIT))),
  ),
  /** Question parts only: what this question is for, from its own request or earlier choice. */
  for: Schema.optional(
    Schema.NullOr(Schema.String.check(Schema.isMaxLength(ZEN_DIGEST_FOR_LIMIT))),
  ),
  /** Question parts only: the choices the card shows. Absent on digests made before v3. */
  options: Schema.optional(
    Schema.NullOr(Schema.Array(ZenDigestOption).check(Schema.isMaxLength(ZEN_DIGEST_MAX_OPTIONS))),
  ),
});
export type ZenDigestPart = typeof ZenDigestPart.Type;

/** Whether his reply answered the open decision, and with which of its options. */
export const ZenDigestDecided = Schema.Struct({
  item: Schema.String,
  option: Schema.NullOr(Schema.String),
});
export type ZenDigestDecided = typeof ZenDigestDecided.Type;

/** What the model returns, before the server clips it to the stored limits. */
export const ZenDigestOutput = Schema.Struct({
  context: Schema.optional(Schema.NullOr(Schema.String)),
  title: Schema.optional(Schema.NullOr(Schema.String)),
  parts: Schema.Array(ZenDigestModelPart),
  decided: Schema.optionalKey(Schema.NullOr(ZenDigestDecided)),
});
export type ZenDigestOutput = typeof ZenDigestOutput.Type;

/**
 * pending: the model has not answered. ready: parsed. failed: no answer in a known form, shown
 * with an unknown mark. skipped: not digested on purpose, shown as the message's first line.
 */
export const ThreadDigestStatus = Schema.Literals(["pending", "ready", "failed", "skipped"]);
export type ThreadDigestStatus = typeof ThreadDigestStatus.Type;

/**
 * Why a run that ended without a reply left no digest: a usage limit (with its reset when known),
 * an error of the provider (with its own message), or an interruption. The card and board say it
 * in plain words; no model reads the run.
 */
export const ZenDigestRunFailure = Schema.Struct({
  kind: Schema.Literals(["usageLimit", "providerError", "interrupted"]),
  resetsAt: Schema.optional(IsoDateTime),
  message: Schema.optional(
    Schema.String.check(Schema.isMaxLength(ZEN_DIGEST_RUN_FAILURE_MESSAGE_LIMIT)),
  ),
});
export type ZenDigestRunFailure = typeof ZenDigestRunFailure.Type;

export const ZenDigestFollowUpOf = Schema.Struct({
  runId: RunId,
  title: Schema.optional(Schema.String.check(Schema.isMaxLength(ZEN_DIGEST_TITLE_LIMIT))),
  headlines: Schema.Array(Schema.String.check(Schema.isMaxLength(ZEN_DIGEST_HEADLINE_LIMIT))).check(
    Schema.isMaxLength(6),
  ),
});
export type ZenDigestFollowUpOf = typeof ZenDigestFollowUpOf.Type;

export const ThreadDigest = Schema.Struct({
  threadId: ThreadId,
  /** What the card decides or the one thing to know; absent on digests made before v3. */
  title: Schema.optional(Schema.String.check(Schema.isMaxLength(ZEN_DIGEST_TITLE_LIMIT))),
  /**
   * Set when the run was started by a follow-up asked from a card: the card's own run and what it
   * said, so the card shows it above the answer. Absent on every other digest.
   */
  followUpOf: Schema.optional(ZenDigestFollowUpOf),
  /** Set with status failed when the run itself failed or was interrupted, not the digest. */
  runFailure: Schema.optional(ZenDigestRunFailure),
  /**
   * Terms a reader arriving cold still cannot understand after the digest was made once more;
   * the card shows a quiet mark. Absent when the card stands on its own or was never judged.
   */
  contextMissing: Schema.optional(
    Schema.Array(Schema.String.check(Schema.isMaxLength(ZEN_DIGEST_MISSING_TERM_LIMIT))).check(
      Schema.isMaxLength(ZEN_DIGEST_MAX_MISSING),
    ),
  ),
  /** First line of a card without a question: what it is for. Absent on a card with one. */
  context: Schema.optional(Schema.String.check(Schema.isMaxLength(ZEN_DIGEST_CONTEXT_LIMIT))),
  /**
   * Whether his own typed message started the run, read from the run and not from the model.
   * Absent on digests made before it existed; a card never reads that as "he did not start it".
   */
  startedByHim: Schema.optional(Schema.Boolean),
  /** The completed run the digest belongs to; a newer run's digest replaces it. */
  runId: RunId,
  status: ThreadDigestStatus,
  /** The agent messages the digest covers, oldest first. */
  messageIds: Schema.Array(MessageId),
  /** The user's typed messages as the model named them, so `answers` resolves. */
  asks: Schema.Array(Schema.Struct({ id: Schema.String, messageId: MessageId })),
  parts: Schema.Array(ZenDigestPart).check(Schema.isMaxLength(ZEN_DIGEST_MAX_PARTS)),
  /** The text of the blocks a part names as its `focus`, to show as is. */
  blocks: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      messageId: MessageId,
      text: Schema.String.check(Schema.isMaxLength(ZEN_DIGEST_BLOCK_TEXT_LIMIT)),
    }),
  ).check(Schema.isMaxLength(ZEN_DIGEST_MAX_BLOCKS)),
  decided: Schema.optional(ZenDigestDecided),
  /** The model that wrote it, once known. */
  model: Schema.optional(Schema.String),
  createdAt: IsoDateTime,
});
export type ThreadDigest = typeof ThreadDigest.Type;
