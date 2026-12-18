import * as Schema from "effect/Schema";

import { NonNegativeInt, ThreadId } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";

/**
 * Instructions, calibrated examples and output format. T3 renders it as the system prompt, fixed
 * per pack version so the provider caches it; each example's input is already rendered.
 */
export const AgendaAssistantPack = Schema.Struct({
  version: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  instructions: Schema.String.check(Schema.isMaxLength(100_000)),
  examples: Schema.Array(
    Schema.Struct({
      note: Schema.optionalKey(Schema.String),
      input: Schema.String,
      output: Schema.Unknown,
    }),
  ).check(Schema.isMaxLength(200)),
  outputFormat: Schema.String.check(Schema.isMaxLength(20_000)),
});
export type AgendaAssistantPack = typeof AgendaAssistantPack.Type;

export const AgendaAssistantPass = Schema.Literals(["ask", "turn"]);
export type AgendaAssistantPass = typeof AgendaAssistantPass.Type;

/** `user` is the user's own words (typed, or an answer to a card); `other` is any other sender. */
export const AgendaAssistantAuthor = Schema.Literals(["user", "agent", "other"]);
export type AgendaAssistantAuthor = typeof AgendaAssistantAuthor.Type;

const Labelled = { id: Schema.String, quote: Schema.String };

/**
 * One call's input, as the model reads it. Messages, items, decisions, answers and facts carry
 * short labels (`m3`, `i2`, `c1`, `d1`, `a1`, `f1`); `labels` maps each back to its id.
 */
export const AgendaAssistantInput = Schema.Struct({
  pass: AgendaAssistantPass,
  items: Schema.Array(
    Schema.Struct({
      ...Labelled,
      lines: Schema.Array(Schema.String),
      asks: NonNegativeInt,
      state: Schema.String,
      /** The call's own thread asked it: shown with every line. */
      here: Schema.Boolean,
      /** Another thread's item sharing rare words with the new text: shown with every line. */
      likely: Schema.Boolean,
    }),
  ),
  closed: Schema.Array(
    Schema.Struct({ ...Labelled, closedAt: Schema.String, resolution: Schema.String }),
  ),
  thread: Schema.Struct({
    title: Schema.String,
    decisions: Schema.Array(
      Schema.Struct({
        ...Labelled,
        /** The choices the deciding message offered, shown under the decision. */
        options: Schema.optionalKey(
          Schema.Array(Schema.Struct({ id: Schema.String, label: Schema.String })),
        ),
        /** Another thread's decision like the user's new words: that thread's title. */
        elsewhere: Schema.optionalKey(Schema.String),
      }),
    ),
    answers: Schema.Array(Schema.Struct(Labelled)),
  }),
  facts: Schema.Array(Schema.Struct({ id: Schema.String, text: Schema.String })),
  messages: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      who: AgendaAssistantAuthor,
      at: Schema.String,
      context: Schema.Boolean,
      text: Schema.String,
    }),
  ),
  labels: Schema.Record(Schema.String, Schema.String),
});
export type AgendaAssistantInput = typeof AgendaAssistantInput.Type;

const Span = { messageId: Schema.String, start: NonNegativeInt, end: NonNegativeInt };

/** A choice a deciding message offered: its quote, and the link and certainty read from it. */
export const AgendaAssistantDecisionOption = Schema.Struct({
  /** `<messageId>:<start>`, stable while the message is. */
  id: Schema.String,
  start: NonNegativeInt,
  end: NonNegativeInt,
  label: Schema.String,
  /** What picking this choice changes. */
  description: Schema.optionalKey(Schema.String),
  href: Schema.optionalKey(Schema.String),
  /** Certainty in percent as written; null when unstated. */
  recommended: Schema.optionalKey(Schema.Struct({ certainty: Schema.NullOr(Schema.Number) })),
});
export type AgendaAssistantDecisionOption = typeof AgendaAssistantDecisionOption.Type;

export const AgendaAssistantWorkState = Schema.Literals(["needs_user", "in_progress", "blocked"]);
export type AgendaAssistantWorkState = typeof AgendaAssistantWorkState.Type;

export const AgendaAssistantLineVerdict = Schema.Literals([
  "done",
  "unverified",
  "failing",
  "deferred",
]);
export type AgendaAssistantLineVerdict = typeof AgendaAssistantLineVerdict.Type;

/** The model's answer resolved: labels back to ids, every quote to its span in the original text. */
export const AgendaAssistantResult = Schema.Struct({
  requests: Schema.Array(
    Schema.Struct({
      match: Schema.NullOr(
        Schema.Struct({
          itemId: Schema.String,
          relation: Schema.Literals(["repeat", "refines", "reopen"]),
        }),
      ),
      kind: Schema.Literals(["work", "question"]),
      messageId: Schema.String,
      lines: Schema.Array(Schema.Struct({ start: NonNegativeInt, end: NonNegativeInt })),
    }),
  ),
  drops: Schema.Array(Schema.Struct({ itemId: Schema.String, ...Span })),
  waives: Schema.Array(
    Schema.Struct({
      itemId: Schema.String,
      lineId: Schema.Union([Schema.Number, Schema.String]),
      ...Span,
    }),
  ),
  answers: Schema.Array(
    Schema.Struct({
      decisionId: Schema.String,
      ...Span,
      /** "partial" settles part of the decision: it is kept and the decision stays open. */
      verdict: Schema.Literals(["go", "no", "other", "partial"]),
      /** The option his reply picks; null when it names one that matches none. */
      option: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }),
  ),
  pending: Schema.Array(
    Schema.Struct({
      kind: Schema.Literals(["decide", "act"]),
      ...Span,
      /** Standalone plain-word heading or question (up to ~140 chars). */
      summary: Schema.optionalKey(Schema.String),
      /** Short standalone brief naming the topic/workflow and why it matters now. */
      context: Schema.optionalKey(Schema.String),
      /** Each choice as quoted, with the link and recommendation code read from its words. */
      options: Schema.optionalKey(Schema.Array(AgendaAssistantDecisionOption)),
      about: Schema.optionalKey(Schema.String),
    }),
  ),
  done: Schema.Array(Schema.Struct({ decisionId: Schema.String, messageId: Schema.String })),
  evidence: Schema.Array(
    Schema.Struct({
      itemId: Schema.String,
      lineId: Schema.Union([Schema.Number, Schema.String]),
      factRef: Schema.optionalKey(Schema.String),
      messageId: Schema.optionalKey(Schema.String),
      start: Schema.optionalKey(NonNegativeInt),
      end: Schema.optionalKey(NonNegativeInt),
      /** What the session says of the line; absent is "done". */
      verdict: Schema.optionalKey(AgendaAssistantLineVerdict),
    }),
  ),
  /** What the agent said it would do that no item holds yet (turn passes only). */
  promises: Schema.Array(Schema.Struct(Span)),
  /**
   * Concrete results the agent reported that answer none of his questions (turn passes only):
   * Agenda entries like answers, never progress talk.
   */
  findings: Schema.Array(Schema.Struct(Span)),
  /** An answer to a question the user asked. */
  outcome: Schema.NullOr(
    Schema.Struct({
      kind: Schema.Literal("answer"),
      ...Span,
      question: Schema.Struct(Span),
    }),
  ),
  /** Answer entries the user no longer needs. */
  ends: Schema.Array(
    Schema.Struct({ entryId: Schema.String, why: Schema.Literals(["overtaken", "responded"]) }),
  ),
  waits: Schema.Array(
    Schema.Struct({
      itemId: Schema.String,
      until: Schema.NullOr(Schema.String),
      on: Schema.NullOr(Schema.String),
      messageId: Schema.String,
    }),
  ),
  /** What the owning session's messages say about an item it works on (turn passes only). */
  states: Schema.Array(
    Schema.Struct({
      itemId: Schema.String,
      state: AgendaAssistantWorkState,
      blockedOn: Schema.NullOr(
        Schema.Struct({
          kind: Schema.Literals(["user", "session", "external", "job"]),
          ref: Schema.NullOr(Schema.String),
          ...Span,
        }),
      ),
    }),
  ),
  /** Estimates the owning session stated, as absolute times (turn passes only). */
  etas: Schema.Array(Schema.Struct({ itemId: Schema.String, at: Schema.String, ...Span })),
});
export type AgendaAssistantResult = typeof AgendaAssistantResult.Type;

export const AGENDA_ASSISTANT_REPLAY_MAX_PASSES = 100;

/** Runs a pack over stored messages and returns what it would apply, applying nothing. */
export const AgendaAssistantReplayInput = Schema.Struct({
  /** The first committed position read; a thread's turn offset starts here. */
  fromSequence: NonNegativeInt,
  pack: AgendaAssistantPack,
  /** Runs the match step after each ask pass that left the user's message unlinked. */
  matchPack: Schema.optionalKey(AgendaAssistantPack),
  uptoSequence: Schema.optionalKey(NonNegativeInt),
  /**
   * Reads messages created in this window (ISO times), including those from before positions
   * were recorded, which count as sequence 0. Without `threadId`, picks the threads with
   * messages in it.
   */
  since: Schema.optionalKey(Schema.String),
  until: Schema.optionalKey(Schema.String),
  threadId: Schema.optionalKey(ThreadId),
  maxPasses: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: AGENDA_ASSISTANT_REPLAY_MAX_PASSES })),
  ),
  /** Build the prompts only, without a model call. */
  buildOnly: Schema.optionalKey(Schema.Boolean),
  /** Defaults to the assistant's model setting. */
  modelSelection: Schema.optionalKey(ModelSelection),
});
export type AgendaAssistantReplayInput = typeof AgendaAssistantReplayInput.Type;

export const AgendaAssistantReplayPass = Schema.Struct({
  threadId: ThreadId,
  pass: AgendaAssistantPass,
  fromSequence: NonNegativeInt,
  uptoSequence: NonNegativeInt,
  input: AgendaAssistantInput,
  /** The system prompt sent: the pack, then the open items. */
  system: Schema.String,
  /** The message sent after it. */
  prompt: Schema.String,
  ranOn: Schema.NullOr(ModelSelection),
  answer: Schema.NullOr(Schema.String),
  result: Schema.NullOr(AgendaAssistantResult),
  /** Why the answer was refused or the call failed; nothing of a refused answer would apply. */
  errors: Schema.Array(Schema.String),
  /** Optional links left out (an `about` naming no listed item). */
  warnings: Schema.Array(Schema.String),
  /** Quotes found only after folding spacing, quote marks, case or a word. */
  normalized: NonNegativeInt,
  /** New questions of an ask pass held for the turn pass, which makes them requests if unanswered. */
  deferred: NonNegativeInt,
  /** The match step, when the ask pass left the user's message unlinked. */
  match: Schema.NullOr(
    Schema.Struct({
      system: Schema.String,
      prompt: Schema.String,
      answer: Schema.NullOr(Schema.String),
      /** A related item kept for a "Same as …?" question, never applied. */
      suggested: Schema.NullOr(
        Schema.Struct({
          messageId: Schema.String,
          itemId: Schema.String,
          confidence: Schema.NullOr(Schema.Number),
        }),
      ),
      error: Schema.NullOr(Schema.String),
      durationMs: NonNegativeInt,
    }),
  ),
  durationMs: NonNegativeInt,
});
export type AgendaAssistantReplayPass = typeof AgendaAssistantReplayPass.Type;

export const AgendaAssistantReplayResult = Schema.Struct({
  passes: Schema.Array(AgendaAssistantReplayPass),
  /** More passes were due in the range than `maxPasses` allowed. */
  truncated: Schema.Boolean,
  /** Every pass due in the range, whatever `maxPasses` let through. */
  planned: Schema.Struct({ ask: NonNegativeInt, turn: NonNegativeInt }),
});
export type AgendaAssistantReplayResult = typeof AgendaAssistantReplayResult.Type;

/**
 * A scan reads every thread again for passes the assistant has not run, retries the failed
 * ones, and reports until none of them waits.
 */
export const AgendaAssistantScan = Schema.Struct({
  state: Schema.Literals(["running", "done", "failed"]),
  startedAt: Schema.String,
  endedAt: Schema.NullOr(Schema.String),
  /** Passes this scan queued or retried. */
  passes: NonNegativeInt,
  /** Of those, the ones read. */
  read: NonNegativeInt,
  /** Of those, the ones that failed for good. */
  failed: NonNegativeInt,
  /** Agenda rows that changed since the scan started. */
  changed: NonNegativeInt,
  /** Why the scan stopped short: the assistant is off, paused, or its model is down. */
  reason: Schema.NullOr(Schema.String),
});
export type AgendaAssistantScan = typeof AgendaAssistantScan.Type;

export class AgendaAssistantError extends Schema.TaggedError<AgendaAssistantError>()(
  "AgendaAssistantError",
  { message: Schema.String },
) {}
