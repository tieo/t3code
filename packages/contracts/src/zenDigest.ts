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
const ZEN_DIGEST_HEADLINE_LIMIT = 80;
const ZEN_DIGEST_MAX_FACTS = 3;

export const ZenDigestPart = Schema.Struct({
  kind: ZenDigestPartKind,
  /** The user message (`U1`..) this part answers or completes. */
  answers: Schema.NullOr(Schema.String),
  topic: Schema.String,
  headline: Schema.String.check(Schema.isMaxLength(ZEN_DIGEST_HEADLINE_LIMIT)),
  /** The agent's blocks (`B1`..) that carry this part. */
  blocks: Schema.Array(Schema.String),
  /** A table or list block worth showing as is. */
  focus: Schema.NullOr(Schema.String),
  facts: Schema.Array(Schema.Struct({ label: Schema.String, value: Schema.String })).check(
    Schema.isMaxLength(ZEN_DIGEST_MAX_FACTS),
  ),
  state: ZenDigestPartState,
  user_action: Schema.NullOr(Schema.Struct({ verb: Schema.String, what: Schema.String })),
});
export type ZenDigestPart = typeof ZenDigestPart.Type;

/** Whether his reply answered the open decision, and with which of its options. */
export const ZenDigestDecided = Schema.Struct({
  item: Schema.String,
  option: Schema.NullOr(Schema.String),
});
export type ZenDigestDecided = typeof ZenDigestDecided.Type;

/** What the model returns. */
export const ZenDigestOutput = Schema.Struct({
  parts: Schema.Array(ZenDigestPart),
  decided: Schema.optionalKey(Schema.NullOr(ZenDigestDecided)),
});
export type ZenDigestOutput = typeof ZenDigestOutput.Type;

/**
 * pending: its run completed and the model has not answered. ready: parsed. failed: the model
 * never answered or answered in no known form; the client shows the message's first line with an
 * unknown mark, never a guessed digest.
 */
export const ThreadDigestStatus = Schema.Literals(["pending", "ready", "failed"]);
export type ThreadDigestStatus = typeof ThreadDigestStatus.Type;

export const ThreadDigest = Schema.Struct({
  threadId: ThreadId,
  /** The completed run the digest belongs to; a newer run's digest replaces it. */
  runId: RunId,
  status: ThreadDigestStatus,
  /** The agent messages the digest covers, oldest first. */
  messageIds: Schema.Array(MessageId),
  /** The user's typed messages as the model named them, so `answers` resolves. */
  asks: Schema.Array(Schema.Struct({ id: Schema.String, messageId: MessageId })),
  parts: Schema.Array(ZenDigestPart),
  /** The text of the blocks a part names as its `focus`, to show as is. */
  blocks: Schema.Array(
    Schema.Struct({ id: Schema.String, messageId: MessageId, text: Schema.String }),
  ),
  decided: Schema.optional(ZenDigestDecided),
  /** The model that wrote it, once known. */
  model: Schema.optional(Schema.String),
  createdAt: IsoDateTime,
});
export type ThreadDigest = typeof ThreadDigest.Type;
