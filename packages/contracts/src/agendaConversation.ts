import * as Schema from "effect/Schema";

import { NonBlankString, ThreadId } from "./baseSchemas.ts";
import { InfoItemId } from "./infoItems.ts";

/**
 * What the Agenda assistant reads to talk a user through his open items. It carries each item
 * as a spoken-sized record: the text is cut, the questions and their options keep the ids `agenda_answer` takes.
 */
export const AgendaConversationItem = Schema.Struct({
  itemId: InfoItemId,
  kind: Schema.Literals(["request", "decide", "act", "result", "failure", "status", "held"]),
  /** The thread that asked or owns the item; an answer is delivered there. */
  threadId: Schema.NullOr(ThreadId),
  title: Schema.NullOr(Schema.String),
  text: Schema.String,
  at: Schema.String,
  decisionState: Schema.optional(Schema.Literals(["open", "answered", "acted"])),
  /** On decisions: the questions still open, in the order the message asked them. */
  questions: Schema.optional(
    Schema.Array(
      Schema.Struct({
        /** The id `agenda_answer` takes as `questionId`. */
        id: Schema.String,
        text: Schema.String,
        options: Schema.Array(
          Schema.Struct({
            id: Schema.String,
            label: Schema.String,
            certainty: Schema.optional(Schema.NullOr(Schema.Number)),
          }),
        ),
      }),
    ),
  ),
});
export type AgendaConversationItem = typeof AgendaConversationItem.Type;

export const AgendaConversationReadInput = Schema.Struct({
  limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
});
export type AgendaConversationReadInput = typeof AgendaConversationReadInput.Type;

export const AgendaConversationReadResult = Schema.Struct({
  /** Items waiting on the user, decisions first, then the oldest. */
  items: Schema.Array(AgendaConversationItem),
  /** All open items, including those cut by `limit`. */
  total: Schema.Number,
});
export type AgendaConversationReadResult = typeof AgendaConversationReadResult.Type;

/**
 * One question of a decision is answered by one of its option ids, with an optional note, or by
 * a free reply. Without `questionId` the first open question is answered.
 */
export const AgendaConversationAnswerInput = Schema.Struct({
  itemId: InfoItemId,
  questionId: Schema.optional(Schema.String),
  optionId: Schema.optional(Schema.String),
  note: Schema.optional(NonBlankString.check(Schema.isMaxLength(4_000))),
  reply: Schema.optional(NonBlankString.check(Schema.isMaxLength(4_000))),
});
export type AgendaConversationAnswerInput = typeof AgendaConversationAnswerInput.Type;

export const AgendaConversationAnswerResult = Schema.Struct({
  itemId: InfoItemId,
  /** The deciding thread the answer was sent to as a chat message. */
  threadId: Schema.NullOr(ThreadId),
  /** What the thread was told, in the user's words. */
  words: Schema.String,
});
export type AgendaConversationAnswerResult = typeof AgendaConversationAnswerResult.Type;

/** The assistant names the item it is discussing; the call's screen shows it. */
export const AgendaConversationFocusInput = Schema.Struct({
  itemId: InfoItemId,
  /** Place in the order it was read, 1-based, with the count of items. */
  position: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  total: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  /** The item's short title as the call row shows it. */
  title: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
});
export type AgendaConversationFocusInput = typeof AgendaConversationFocusInput.Type;

export const AgendaConversationFocusResult = Schema.Struct({
  itemId: InfoItemId,
  position: Schema.NullOr(Schema.Number),
  total: Schema.NullOr(Schema.Number),
  title: Schema.NullOr(Schema.String),
});
export type AgendaConversationFocusResult = typeof AgendaConversationFocusResult.Type;

/**
 * A watcher finding the workspace assistant files for Codeguard: a session drifting from its
 * request, repeating work, or claiming done without evidence. Written as one spool file
 * (`~/.local/state/codeguard/<kind>/<id>.json`, the bug-report/waste-report shape) that
 * Codeguard's spool push takes to its `data-<host>` branch; override the spool root with
 * `T3_CODEGUARD_REPORTS_PATH`. T3 does not interpret the findings.
 */
export const AgendaConversationReportInput = Schema.Struct({
  kind: Schema.Literals(["drift", "waste", "duplication", "other"]),
  /** The thread the finding is about, when one session is responsible. */
  threadId: Schema.optional(ThreadId),
  /** One plain sentence: what happened, in terms a reader can check. */
  summary: NonBlankString.check(Schema.isMaxLength(2_000)),
  /** The exact words from the session that prove it (a quote, a repeated command, a claim). */
  evidence: Schema.optional(NonBlankString.check(Schema.isMaxLength(4_000))),
});
export type AgendaConversationReportInput = typeof AgendaConversationReportInput.Type;

export const AgendaConversationReportResult = Schema.Struct({
  /** The spool file the report was written to. */
  path: Schema.String,
  /** When the report was filed, ISO date-time. */
  at: Schema.String,
});
export type AgendaConversationReportResult = typeof AgendaConversationReportResult.Type;
