import { describe, expect, it } from "vite-plus/test";

import { changeCount } from "@t3tools/client-runtime/state/sessionEditorChanges";
import {
  editorReducer,
  matchesFilter,
  NO_EDITOR_CHANGES,
  unreadUuids,
  uuidsAfter,
  uuidsBetween,
} from "@t3tools/client-runtime/state/sessionEditorModel";
import type { SessionEditorRow } from "@t3tools/contracts/sessionEditor";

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

  it("rewinds a mixed conversation once, keeping the anchor and avoiding provider-only duplicates", () => {
    const timeline = [
      { ...row("a"), itemId: "first" },
      row("native-tool", "tool_call"),
      { ...row("activity", "tool_call"), portable: true, itemId: "activity" },
      { ...row("b"), itemId: "last" },
    ];
    const uuids = uuidsAfter(timeline, "a");
    expect(uuids).toEqual(["activity", "b"]);
    expect(uuidsBetween(timeline, "b", "a")).toEqual(["a", "activity", "b"]);
    const state = editorReducer(NO_EDITOR_CHANGES, { type: "rewind", anchor: "a", uuids });
    expect(editorReducer(state, { type: "rewind", anchor: "a", uuids })).toBe(state);
    expect([...state.current.deletes]).toEqual(uuids);
    expect(editorReducer(state, { type: "undo" }).current.deletes.size).toBe(0);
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

it("rewinds staged inserts after the anchor in the same undoable action", () => {
  const withDraft = editorReducer(NO_EDITOR_CHANGES, {
    type: "insert",
    afterUuid: "b",
    role: "assistant",
    text: "draft",
  });
  const result = editorReducer(withDraft, { type: "rewind", anchor: "a", uuids: ["b", "c"] });
  expect(result.current.inserts).toEqual([]);
  expect([...result.current.deletes]).toEqual(["b", "c"]);
  expect(editorReducer(result, { type: "undo" }).current).toBe(withDraft.current);
});
