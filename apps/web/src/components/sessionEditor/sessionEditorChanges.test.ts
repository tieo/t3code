import { describe, expect, it } from "vite-plus/test";

import {
  changeCount,
  goingUuids,
  NO_CHANGES,
  guardedOperations,
  restoreChanges,
  toOperations,
} from "@t3tools/client-runtime/state/sessionEditorChanges";
import type { SessionEditorRow } from "@t3tools/contracts/sessionEditor";

const row = (uuid: string, pairUuid: string | null = null): SessionEditorRow => ({
  uuid,
  kind: pairUuid ? "tool_call" : "user",
  text: "",
  textTruncated: false,
  toolName: null,
  pairUuid,
});

describe("session editor pending changes", () => {
  it("marks the pair of a deleted tool call as going", () => {
    const rows = [row("call", "result"), row("result", "call"), row("other")];
    const going = goingUuids(rows, { ...NO_CHANGES, deletes: new Set(["result"]) });
    expect([...going].toSorted()).toEqual(["call", "result"]);
  });

  it("restores a cancelled batch only against the entries it was armed on", () => {
    const rows = new Map(
      ["a", "b"].map((id) => [id, { ...row(id), fingerprint: "original-" + id }]),
    );
    const operations = guardedOperations(
      {
        edits: new Map([["a", "new"]]),
        deletes: new Set(["b"]),
        inserts: [{ key: "k", afterUuid: "a", role: "user", text: "hi" }],
      },
      rows,
    );
    const restored = restoreChanges(operations, rows);
    expect(restored && guardedOperations(restored, rows)).toEqual(operations);
    rows.set("b", { ...row("b"), fingerprint: "another version" });
    expect(restoreChanges(operations, rows)).toBeNull();
    rows.delete("b");
    expect(restoreChanges(operations, rows)).toBeNull();
  });

  it("turns pending changes into server operations and counts them", () => {
    const changes = {
      edits: new Map([["a", "new"]]),
      deletes: new Set(["b"]),
      inserts: [{ key: "k", afterUuid: "a", role: "user" as const, text: "hi" }],
    };
    expect(changeCount(changes)).toBe(3);
    expect(toOperations(changes).map((operation) => operation._tag)).toEqual([
      "edit",
      "delete",
      "insert",
    ]);
  });
});
