import * as Schema from "effect/Schema";
import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

/** WebSocket methods of the session editor's Memory and Messages tabs. */
export const SESSION_EDITOR_TAB_METHODS = {
  sessionEditorMemoryList: "sessionEditor.memory.list",
  sessionEditorMemoryRead: "sessionEditor.memory.read",
  sessionEditorMemorySave: "sessionEditor.memory.save",
  sessionEditorMemoryDelete: "sessionEditor.memory.delete",
  sessionEditorMemoryRestore: "sessionEditor.memory.restore",
  sessionEditorMessagesList: "sessionEditor.messages.list",
} as const;

/** Largest memory file the tab reads or writes, and most files it lists per folder. */
export const MEMORY_FILE_MAX_BYTES = 52 * 1024;
export const MEMORY_FOLDER_MAX_FILES = 204;

export const MemoryScope = Schema.Literals(["project", "global", "rules"]);
export type MemoryScope = typeof MemoryScope.Type;

/** `scope/name`: the server resolves it to a path, a client never sends one. */
export const MemoryFileId = TrimmedNonEmptyString;
export type MemoryFileId = typeof MemoryFileId.Type;

export const MemoryFileEntry = Schema.Struct({
  id: MemoryFileId,
  scope: MemoryScope,
  name: Schema.String,
  bytes: NonNegativeInt,
  modifiedAt: Schema.NullOr(IsoDateTime),
  /** A file this thread's agent changed, found in the thread's file changes. */
  writtenByThread: Schema.Boolean,
  /** Rules only: the file's place, e.g. `~/.claude/CLAUDE.md`. */
  location: Schema.optional(Schema.String),
});
export type MemoryFileEntry = typeof MemoryFileEntry.Type;

export const MemoryGroup = Schema.Struct({
  scope: MemoryScope,
  folder: Schema.NullOr(Schema.String),
  files: Schema.Array(MemoryFileEntry),
  /** More files than the folder limit exist. */
  truncated: Schema.Boolean,
});
export type MemoryGroup = typeof MemoryGroup.Type;

const FileChangeCursor = Schema.Struct({
  at: IsoDateTime,
  itemId: Schema.String,
  index: NonNegativeInt,
});
export const SessionFileChange = Schema.Struct({
  ...FileChangeCursor.fields,
  path: Schema.String,
  previousPath: Schema.NullOr(Schema.String),
  operation: Schema.NullOr(Schema.String),
  provider: Schema.NullOr(Schema.String),
  fileId: Schema.NullOr(MemoryFileId),
});
export type SessionFileChange = typeof SessionFileChange.Type;
const fileActivity = {
  writes: Schema.optional(Schema.Array(SessionFileChange)),
  before: Schema.optional(Schema.NullOr(FileChangeCursor)),
};
export const MemoryListInput = Schema.Struct({
  threadId: ThreadId,
  before: Schema.optional(FileChangeCursor),
});
export type MemoryListInput = typeof MemoryListInput.Type;
export const MemoryListResult = Schema.Union([
  Schema.TaggedStruct("known", { groups: Schema.Array(MemoryGroup), ...fileActivity }),
  /** The thread's provider keeps no memory files T3 knows. */
  Schema.TaggedStruct("unknown", fileActivity),
]);
export type MemoryListResult = typeof MemoryListResult.Type;

export const MemoryReadInput = Schema.Struct({ threadId: ThreadId, fileId: MemoryFileId });
export const MemoryFileText = Schema.Struct({
  id: MemoryFileId,
  path: Schema.String,
  text: Schema.String,
  /** Hash of the bytes read; a save names it. */
  revision: Schema.String,
  bytes: NonNegativeInt,
  readOnly: Schema.Boolean,
});
export type MemoryFileText = typeof MemoryFileText.Type;

export const MemorySaveInput = Schema.Struct({
  threadId: ThreadId,
  fileId: MemoryFileId,
  text: Schema.String,
  /** The revision read; null adds a new file. */
  revision: Schema.NullOr(Schema.String),
});
export const MemorySaveResult = Schema.Struct({
  file: MemoryFileText,
  /** The copy made before the write; null for a new file. */
  copy: Schema.NullOr(Schema.Struct({ id: Schema.String, bytes: NonNegativeInt })),
  /** Index file lines changed by an add. */
  indexUpdated: Schema.Boolean,
});
export type MemorySaveResult = typeof MemorySaveResult.Type;

export const MemoryDeleteInput = Schema.Struct({
  threadId: ThreadId,
  fileId: MemoryFileId,
  revision: Schema.String,
});
export const MemoryDeleteResult = Schema.Struct({
  copy: Schema.Struct({ id: Schema.String, bytes: NonNegativeInt }),
  indexUpdated: Schema.Boolean,
});

export const MemoryRestoreInput = Schema.Struct({
  threadId: ThreadId,
  fileId: MemoryFileId,
  copyId: Schema.String,
  revision: Schema.optional(Schema.NullOr(Schema.String)),
});
export const MemoryRestoreResult = Schema.Struct({ file: MemoryFileText });

export class MemoryFileConflictError extends Schema.TaggedError<MemoryFileConflictError>()(
  "MemoryFileConflictError",
  {
    fileId: MemoryFileId,
    /** What is on disk now, and what the save would have written. */
    current: Schema.NullOr(MemoryFileText),
    attempted: Schema.String,
  },
) {
  override get message(): string {
    return `Memory file '${this.fileId}' changed since it was read.`;
  }
}

export class MemoryFileError extends Schema.TaggedError<MemoryFileError>()("MemoryFileError", {
  reason: Schema.Literals([
    "no-memory-files",
    "unknown-file",
    "too-large",
    "invalid-name",
    "already-exists",
    "read-only",
    "io",
  ]),
  fileId: Schema.optional(Schema.String),
  detail: Schema.optional(Schema.String),
}) {
  override get message(): string {
    return `Memory file operation failed: ${this.reason}${this.detail ? ` (${this.detail})` : ""}.`;
  }
}

export const MessageDirection = Schema.Literals(["sent", "received"]);
export type MessageDirection = typeof MessageDirection.Type;

export const ThreadMessageEntry = Schema.Struct({
  messageId: Schema.String,
  direction: MessageDirection,
  /** The thread the message went to (sent) or came from (received), as recorded. */
  otherThreadId: Schema.String,
  /** The other thread's title; null where T3 no longer has the thread or its environment is away. */
  otherThreadTitle: Schema.NullOr(Schema.String),
  /** A thread of a linked environment, which this server cannot read. */
  linkedEnvironmentId: Schema.optional(Schema.String),
  /** The thread the message was written in: this thread for received, the other one for sent. */
  hostThreadId: ThreadId,
  at: IsoDateTime,
  chars: NonNegativeInt,
  firstWords: Schema.String,
});
export type ThreadMessageEntry = typeof ThreadMessageEntry.Type;

export const MessagesListInput = Schema.Struct({
  threadId: ThreadId,
  direction: Schema.optional(MessageDirection),
  /** The `nextCursor` of the previous page. */
  cursor: Schema.optional(Schema.String),
  limit: Schema.optional(PositiveInt),
});
export const MessagesListResult = Schema.Struct({
  messages: Schema.Array(ThreadMessageEntry),
  nextCursor: Schema.NullOr(Schema.String),
});
export type MessagesListResult = typeof MessagesListResult.Type;

export class MessagesListError extends Schema.TaggedError<MessagesListError>()(
  "MessagesListError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Failed to list thread messages.";
  }
}
