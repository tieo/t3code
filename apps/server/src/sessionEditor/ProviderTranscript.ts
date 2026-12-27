// provider-specific: only the codex and pi writers implement this interface; claude edits through SessionEditor and the other providers use the fallback route
/**
 * Provider-neutral shape of a transcript writer. A writer reads one provider's history file as
 * lines of bytes into editor rows, applies changes to the untouched original, and checks that the
 * provider can load the result. Lines a change does not touch are returned as the same bytes.
 */

export type TranscriptLine = Uint8Array;

export type RowKind =
  | "user"
  | "assistant"
  | "system"
  | "tool_call"
  | "tool_result"
  | "compaction"
  | "reasoning"
  | "other";

export interface EditorRow {
  /** Stable for one read of one file: `l<line index>`, plus `.<n>` inside a compaction's replacement history. */
  readonly id: string;
  readonly kind: RowKind;
  /** Line indexes the row owns; a delete drops all of them. */
  readonly lines: ReadonlyArray<number>;
  readonly text: string | null;
  /** Rows sharing a pairId go together on delete (tool call and its result). */
  readonly pairId: string | null;
  readonly canEditText: boolean;
  readonly canDelete: boolean;
  /** Signed or encrypted by the provider: delete only. */
  readonly signed: boolean;
}

export type TranscriptChange =
  | { readonly type: "edit"; readonly rowId: string; readonly text: string }
  | { readonly type: "delete"; readonly rowId: string }
  | {
      readonly type: "insert";
      /** Insert after this row; null appends at the end. */
      readonly afterRowId: string | null;
      readonly role: "user" | "assistant";
      readonly text: string;
    };

export interface ValidationIssue {
  /** Same key for the same fault, so faults already in the original are told from new ones. */
  readonly key: string;
  readonly line: number | null;
  readonly message: string;
}

export interface ReadRowsResult {
  readonly rows: ReadonlyArray<EditorRow>;
  /** Lines that are no JSON, counted and kept as they are. */
  readonly unreadableLines: number;
}

export type ApplyResult =
  | { readonly ok: true; readonly lines: ReadonlyArray<TranscriptLine> }
  | { readonly ok: false; readonly issues: ReadonlyArray<ValidationIssue> };

/** What an insert needs from the clock and the id source, supplied by the caller. */
export interface ApplyOptions {
  readonly nowMs: number;
  /** A fresh UUID per call. */
  readonly newId: () => string;
}

export interface ProviderTranscript {
  readonly provider: "codex" | "pi";
  readRecords(records: ReadonlyArray<Record<string, unknown> | null>): ReadRowsResult;
  projectRecord?(record: Record<string, unknown>): Record<string, unknown>;
  readRows(lines: ReadonlyArray<TranscriptLine>): ReadRowsResult;
  /** Refuses when the result has a fault the original did not have, naming it; nothing is returned then. */
  applyChanges(
    original: ReadonlyArray<TranscriptLine>,
    changes: ReadonlyArray<TranscriptChange>,
    options: ApplyOptions,
  ): ApplyResult;
  validate(lines: ReadonlyArray<TranscriptLine>): ReadonlyArray<ValidationIssue>;
}
