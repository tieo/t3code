import * as Schema from "effect/Schema";
import { IsoDateTime, NonNegativeInt, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const SessionEditorEntryKind = Schema.Literals([
  "user",
  "assistant",
  "tool_call",
  "tool_result",
  "compaction",
  "reasoning",
]);
export type SessionEditorEntryKind = typeof SessionEditorEntryKind.Type;

export const SessionEditorRow = Schema.Struct({
  uuid: Schema.String,
  fingerprint: Schema.optional(Schema.String),
  messageId: Schema.optional(Schema.String),
  itemId: Schema.optional(Schema.String),
  delivery: Schema.optional(
    Schema.Struct({
      direction: Schema.Literals(["sent", "received"]),
      at: IsoDateTime,
      title: Schema.optional(Schema.String),
    }),
  ),
  writes: Schema.optional(
    Schema.Struct({
      at: IsoDateTime,
      provider: Schema.NullOr(Schema.String),
      paths: Schema.Array(Schema.String),
    }),
  ),
  itemOrdinal: Schema.optional(NonNegativeInt),
  portable: Schema.optional(Schema.Boolean),
  editable: Schema.optional(Schema.Boolean),
  kind: SessionEditorEntryKind,
  /** At most 1,500 characters; the whole text comes from `sessionEditor.readEntry`. */
  text: Schema.String,
  textTruncated: Schema.Boolean,
  toolName: Schema.NullOr(Schema.String),
  /** The result of a tool call, or the call of a result: deleting one deletes the other. */
  pairUuid: Schema.NullOr(Schema.String),
});
export type SessionEditorRow = typeof SessionEditorRow.Type;

/** A message counted by role in conversation order ("Reply 2"); other entries count as steps. */
export const SessionEditorChangePlace = Schema.Struct({
  role: Schema.Literals(["user", "assistant", "activity"]),
  number: NonNegativeInt,
});
export type SessionEditorChangePlace = typeof SessionEditorChangePlace.Type;

/** What one Apply or Put back changed, kept beside the copy taken before it. Texts are cut short. */
export const SessionEditorCopyChange = Schema.Union([
  Schema.TaggedStruct("edited", {
    place: SessionEditorChangePlace,
    before: Schema.String,
    after: Schema.String,
  }),
  Schema.TaggedStruct("deleted", { place: SessionEditorChangePlace, before: Schema.String }),
  Schema.TaggedStruct("inserted", {
    role: Schema.Literals(["user", "assistant"]),
    anchor: Schema.NullOr(SessionEditorChangePlace),
    after: Schema.String,
  }),
  Schema.TaggedStruct("putBack", { to: IsoDateTime }),
]);
export type SessionEditorCopyChange = typeof SessionEditorCopyChange.Type;

export const SessionEditorCopy = Schema.Struct({
  id: TrimmedNonEmptyString,
  sizeBytes: NonNegativeInt,
  createdAt: IsoDateTime,
  /** Absent for a copy saved before changes were kept with it. */
  changes: Schema.optional(Schema.Array(SessionEditorCopyChange)),
});
export type SessionEditorCopy = typeof SessionEditorCopy.Type;

export const SessionEditorOperation = Schema.Union([
  Schema.TaggedStruct("edit", {
    expected: Schema.optional(Schema.String),
    uuid: Schema.String,
    text: Schema.String,
  }),
  Schema.TaggedStruct("delete", {
    expected: Schema.optional(Schema.String),
    uuid: Schema.String,
    /** Go back to here: entries written after the read that follow this one go as well. */
    andLater: Schema.optional(Schema.Boolean),
  }),
  Schema.TaggedStruct("insert", {
    afterUuid: Schema.String,
    expected: Schema.optional(Schema.String),
    role: Schema.Literals(["user", "assistant"]),
    text: Schema.String,
  }),
]);
export type SessionEditorOperation = typeof SessionEditorOperation.Type;

export const SessionEditorReadInput = Schema.Struct({
  threadId: ThreadId,
  /** Line cursor from the previous page; absent reads the newest entries. */
  before: Schema.optional(NonNegativeInt),
});
export type SessionEditorReadInput = typeof SessionEditorReadInput.Type;

export const SessionEditorReadResult = Schema.Struct({
  /** Changes with every write to the file; `apply` refuses a different one. */
  revision: Schema.String,
  route: Schema.optional(Schema.Literals(["in_place", "fallback"])),
  /** Newest first. */
  rows: Schema.Array(SessionEditorRow),
  nextBefore: Schema.NullOr(NonNegativeInt),
  unparseableLines: NonNegativeInt,
  copies: Schema.Array(SessionEditorCopy),
});
export type SessionEditorReadResult = typeof SessionEditorReadResult.Type;

export const SessionEditorReadEntryInput = Schema.Struct({
  threadId: ThreadId,
  uuid: Schema.String,
  reviewFile: Schema.optional(NonNegativeInt),
});
export type SessionEditorReadEntryInput = typeof SessionEditorReadEntryInput.Type;

export const SessionFileReview = Schema.Union([
  Schema.TaggedStruct("ready", {
    proof: TrimmedNonEmptyString,
    memory: Schema.Boolean,
    diff: Schema.String,
  }),
  Schema.TaggedStruct("unavailable", {
    reason: Schema.Literals(["changed", "missing", "outside"]),
  }),
]);
export type SessionFileReview = typeof SessionFileReview.Type;
export const SessionEditorReadEntryResult = Schema.Struct({
  text: Schema.String,
  file: Schema.optional(SessionFileReview),
});
export type SessionEditorReadEntryResult = typeof SessionEditorReadEntryResult.Type;

export const SessionEditorApplyInput = Schema.Struct({
  threadId: ThreadId,
  revision: Schema.String,
  operations: Schema.Array(SessionEditorOperation),
  restoreFiles: Schema.optional(
    Schema.Array(
      Schema.Struct({
        itemId: TrimmedNonEmptyString,
        index: NonNegativeInt,
        proof: TrimmedNonEmptyString,
      }),
    ).check(Schema.isMaxLength(32)),
  ),
});
export type SessionEditorApplyInput = typeof SessionEditorApplyInput.Type;

export const SessionEditorApplyResult = Schema.Struct({
  revision: Schema.String,
  copy: SessionEditorCopy,
});
export type SessionEditorApplyResult = typeof SessionEditorApplyResult.Type;

export const SessionEditorPutBackInput = Schema.Struct({
  threadId: ThreadId,
  copyId: TrimmedNonEmptyString,
  revision: Schema.optional(Schema.String),
});
export type SessionEditorPutBackInput = typeof SessionEditorPutBackInput.Type;

export const SessionEditorPutBackResult = Schema.Struct({ revision: Schema.String });
export type SessionEditorPutBackResult = typeof SessionEditorPutBackResult.Type;

export const SessionEditorErrorReason = Schema.Literals([
  "unsupported-provider",
  "no-transcript",
  "running",
  "conflict",
  "disk-space",
  "over-budget",
  "unknown-entry",
  "broken-chain",
  "not-editable",
  "failed",
]);
export type SessionEditorErrorReason = typeof SessionEditorErrorReason.Type;

export class SessionEditorError extends Schema.TaggedError<SessionEditorError>()(
  "SessionEditorError",
  {
    reason: SessionEditorErrorReason,
    detail: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}
