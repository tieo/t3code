import { describe, expect, it } from "vite-plus/test";
import type { SessionEditorRow } from "@t3tools/contracts";

import { changeCount, goingUuids, NO_CHANGES, toOperations } from "./sessionEditorChanges";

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
