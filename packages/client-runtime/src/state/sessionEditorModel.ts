import { NO_CHANGES, type PendingChanges } from "./sessionEditorChanges.ts";
import type { SessionEditorRow } from "@t3tools/contracts/sessionEditor";

export type KindFilter = "all" | "messages" | "tools" | "errors";

const ERROR_TEXT = /^\s*(error|failed|usage limit|rate limit|api error|exception|traceback)/i;

const isErrorRow = (row: SessionEditorRow) =>
  (row.kind === "tool_result" || row.kind === "assistant") && ERROR_TEXT.test(row.text);

/** The server pages newest first; the view reads oldest first. */
export const oldestFirst = (rows: ReadonlyArray<SessionEditorRow>) => [...rows].reverse();

export function matchesFilter(row: SessionEditorRow, filter: KindFilter, query: string) {
  if (filter === "messages" && row.kind !== "user" && row.kind !== "assistant") return false;
  if (filter === "tools" && row.kind !== "tool_call" && row.kind !== "tool_result") return false;
  if (filter === "errors" && row.toolName !== "Error" && !isErrorRow(row)) return false;
  const needle = query.trim().toLowerCase();
  if (needle === "") return true;
  return (
    row.text.toLowerCase().includes(needle) || (row.toolName ?? "").toLowerCase().includes(needle)
  );
}

/**
 * The agent reads from its last compaction summary on; every row before that summary is
 * history it no longer sees. Rows are oldest first.
 */
export function unreadUuids(rows: ReadonlyArray<SessionEditorRow>): ReadonlySet<string> {
  const last = rows.findLastIndex((row) => row.kind === "compaction");
  return new Set(last <= 0 ? [] : rows.slice(0, last).map((row) => row.uuid));
}

/** Rows oldest first. "Go back to here" removes everything after `uuid`. */
export const uuidsAfter = (rows: ReadonlyArray<SessionEditorRow>, uuid: string) => {
  const index = rows.findIndex((row) => row.uuid === uuid);
  if (index < 0) return [];
  // Native tool records duplicate T3 activity. A mixed rewind uses the
  // timeline handoff and must never submit unbound provider rows with it.
  const timeline = rows[index]!.itemId !== undefined;
  return rows
    .slice(index + 1)
    .filter((row) => timeline === (row.itemId !== undefined))
    .map((row) => row.uuid);
};

/** Rows oldest first; both ends included, in either order. */
export const uuidsBetween = (rows: ReadonlyArray<SessionEditorRow>, a: string, b: string) => {
  const from = rows.findIndex((row) => row.uuid === a);
  const to = rows.findIndex((row) => row.uuid === b);
  if (from < 0 || to < 0) return [];
  const timeline = rows[from]!.itemId !== undefined && rows[to]!.itemId !== undefined;
  return rows
    .slice(Math.min(from, to), Math.max(from, to) + 1)
    .filter((row) => !timeline || row.itemId !== undefined)
    .map((row) => row.uuid);
};

export interface EditorChanges {
  readonly current: PendingChanges;
  /** Earlier states, newest last; Ctrl+Z pops one. */
  readonly past: ReadonlyArray<PendingChanges>;
  /** Counts every transition; a virtualized list re-renders its rows when it changes. */
  readonly version: number;
}

export const NO_EDITOR_CHANGES: EditorChanges = { current: NO_CHANGES, past: [], version: 0 };

export type EditorAction =
  | {
      readonly type: "edit";
      readonly uuid: string;
      readonly text: string;
      readonly original: string | null;
    }
  | { readonly type: "delete"; readonly uuids: ReadonlyArray<string> }
  | { readonly type: "rewind"; readonly uuids: ReadonlyArray<string>; readonly anchor: string }
  | {
      readonly type: "insert";
      readonly afterUuid: string;
      readonly role: "user" | "assistant";
      readonly text: string;
    }
  | {
      readonly type: "reviseInsert";
      readonly key: string;
      readonly role: "user" | "assistant";
      readonly text: string;
    }
  | { readonly type: "undoRow"; readonly uuid: string; readonly pairUuid: string | null }
  | { readonly type: "undoInsert"; readonly key: string }
  | { readonly type: "undo" }
  | { readonly type: "undoAll" }
  | { readonly type: "restore"; readonly changes: PendingChanges }
  | { readonly type: "clear" };

const PAST_LIMIT = 200;

/** A row kept back inside a cut makes the cut a list of single deletes again. */
const withoutCut = ({ cutFrom: _, ...changes }: PendingChanges): PendingChanges => changes;

export function editorReducer(state: EditorChanges, action: EditorAction): EditorChanges {
  const push = (current: PendingChanges): EditorChanges => ({
    current,
    past: [...state.past.slice(-(PAST_LIMIT - 1)), state.current],
    version: state.version + 1,
  });
  const { current } = state;
  switch (action.type) {
    case "edit": {
      const edits = new Map(current.edits);
      // A text equal to the original is no change.
      if (action.original !== null && action.original === action.text) edits.delete(action.uuid);
      else edits.set(action.uuid, action.text);
      return push({ ...current, edits });
    }
    case "rewind": {
      const after = new Set(action.uuids);
      const inserts = current.inserts.filter(
        ({ afterUuid }) => afterUuid !== action.anchor && !after.has(afterUuid),
      );
      if (
        inserts.length === current.inserts.length &&
        action.uuids.every((id) => current.deletes.has(id))
      )
        return state;
      const cutFrom = action.uuids[0];
      return push({
        ...current,
        inserts,
        deletes: new Set([...current.deletes, ...after]),
        ...(cutFrom === undefined ? {} : { cutFrom }),
      });
    }
    case "delete": {
      // Every picked row is going, or, when all of them already are, none is.
      const anchors = new Set(current.inserts.map((insert) => insert.afterUuid));
      const targets = action.uuids.filter((id) => !anchors.has(id));
      if (!targets.length) return state;
      const allGoing = targets.every((uuid) => current.deletes.has(uuid));
      const deletes = new Set(current.deletes);
      for (const uuid of targets) {
        if (allGoing) deletes.delete(uuid);
        else deletes.add(uuid);
      }
      return push(allGoing ? { ...withoutCut(current), deletes } : { ...current, deletes });
    }
    case "insert":
      if (current.deletes.has(action.afterUuid)) return state;
      return push({
        ...current,
        inserts: [
          ...current.inserts,
          {
            key: `insert-${state.version}`,
            afterUuid: action.afterUuid,
            role: action.role,
            text: action.text,
          },
        ],
      });
    case "reviseInsert":
      return push({
        ...current,
        inserts: current.inserts.map((insert) =>
          insert.key === action.key ? { ...insert, role: action.role, text: action.text } : insert,
        ),
      });
    case "undoRow": {
      const edits = new Map(current.edits);
      edits.delete(action.uuid);
      const deletes = new Set(current.deletes);
      deletes.delete(action.uuid);
      if (action.pairUuid) deletes.delete(action.pairUuid);
      return push({ ...withoutCut(current), edits, deletes });
    }
    case "undoInsert":
      return push({
        ...current,
        inserts: current.inserts.filter((insert) => insert.key !== action.key),
      });
    case "undo": {
      const previous = state.past.at(-1);
      return previous === undefined
        ? state
        : { current: previous, past: state.past.slice(0, -1), version: state.version + 1 };
    }
    case "undoAll":
      return state.current === NO_CHANGES ? state : push(NO_CHANGES);
    case "restore":
      return push(action.changes);
    case "clear":
      return { ...NO_EDITOR_CHANGES, version: state.version + 1 };
  }
}
