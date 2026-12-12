import { describe, expect, it } from "vite-plus/test";
import type { SessionEditorRow } from "@t3tools/contracts";

import { changeCount } from "@t3tools/client-runtime/state/sessionEditorChanges";
import {
  editorReducer,
  matchesFilter,
  NO_EDITOR_CHANGES,
  unreadUuids,
  uuidsAfter,
  uuidsBetween,
} from "@t3tools/client-runtime/state/sessionEditorModel";

const row = (
  uuid: string,
  kind: SessionEditorRow["kind"] = "user",
  text = uuid,
): SessionEditorRow => ({ uuid, kind, text, textTruncated: false, toolName: null, pairUuid: null });

const rows = ["a", "b", "c", "d"].map((uuid) => row(uuid));

describe("sessionEditorModel", () => {
  it("marks rows before the last compaction as not read", () => {
    const list = [row("a"), row("b", "compaction"), row("c"), row("d", "compaction"), row("e")];
    expect([...unreadUuids(list)]).toEqual(["a", "b", "c"]);
    expect(unreadUuids(rows).size).toBe(0);
  });

  it("goes back to a row by deleting everything after it", () => {
    expect(uuidsAfter(rows, "b")).toEqual(["c", "d"]);
    expect(uuidsBetween(rows, "d", "b")).toEqual(["b", "c", "d"]);
  });

  it("filters by kind and by text", () => {
    const tool = row("t", "tool_result", "Error: boom");
    expect(matchesFilter(tool, "tools", "")).toBe(true);
    expect(matchesFilter(tool, "messages", "")).toBe(false);
    expect(matchesFilter(tool, "errors", "")).toBe(true);
    expect(matchesFilter(row("a", "user", "hello World"), "all", "world")).toBe(true);
    expect(matchesFilter(row("a", "user", "hello"), "all", "world")).toBe(false);
  });

  it("collects changes and undoes them one by one, as a row, and all", () => {
    let state = editorReducer(NO_EDITOR_CHANGES, {
      type: "edit",
      uuid: "a",
      text: "A",
      original: "a",
    });
    state = editorReducer(state, { type: "delete", uuids: ["b", "c"] });
    expect(changeCount(state.current)).toBe(3);
    state = editorReducer(state, { type: "undo" });
    expect(changeCount(state.current)).toBe(1);
    state = editorReducer(state, { type: "delete", uuids: ["b"] });
    state = editorReducer(state, { type: "undoRow", uuid: "a", pairUuid: null });
    expect([...state.current.edits.keys()]).toEqual([]);
    expect([...state.current.deletes]).toEqual(["b"]);
    state = editorReducer(state, { type: "undoAll" });
    expect(changeCount(state.current)).toBe(0);
    state = editorReducer(state, { type: "undo" });
    expect([...state.current.deletes]).toEqual(["b"]);
  });

  it("treats an edit back to the original text as no change", () => {
    const state = editorReducer(NO_EDITOR_CHANGES, {
      type: "edit",
      uuid: "a",
      text: "a",
      original: "a",
    });
    expect(changeCount(state.current)).toBe(0);
  });

  it("puts back picked rows that are all going", () => {
    let state = editorReducer(NO_EDITOR_CHANGES, { type: "delete", uuids: ["a", "b"] });
    state = editorReducer(state, { type: "delete", uuids: ["a", "b"] });
    expect(changeCount(state.current)).toBe(0);
  });
});

it("keeps an insertion anchored until it is undone", () => {
  const added = editorReducer(NO_EDITOR_CHANGES, {
    type: "insert",
    afterUuid: "a",
    role: "assistant",
    text: "keep this reply",
  });
  const removed = editorReducer(added, { type: "delete", uuids: ["a", "b"] });
  expect([...removed.current.deletes]).toEqual(["b"]);
  expect(removed.current.inserts[0]?.text).toBe("keep this reply");
});
