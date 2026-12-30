import { expect, it } from "vite-plus/test";

import { describeChange, describePutBack, textDifference } from "./sessionEditorHistory.ts";
import type { SessionEditorCopy } from "@t3tools/contracts/sessionEditor";

const at = (iso: string) => iso.slice(11, 16);
const copy = (createdAt: string, changes?: SessionEditorCopy["changes"]) =>
  ({
    id: createdAt,
    sizeBytes: 1,
    createdAt,
    ...(changes ? { changes } : {}),
  }) as SessionEditorCopy;

// Newest first, as the server lists them.
const copies = [
  copy("2026-12-17T13:53:00.000Z", [{ _tag: "putBack", to: "2026-12-17T13:49:00.000Z" }]),
  copy("2026-12-17T13:49:00.000Z", [
    { _tag: "deleted", place: { role: "assistant", number: 2 }, before: "done one" },
    {
      _tag: "inserted",
      role: "user",
      anchor: { role: "assistant", number: 1 },
      after: "tabs",
    },
  ]),
  copy("2026-12-17T13:46:00.000Z", [
    { _tag: "edited", place: { role: "assistant", number: 2 }, before: "a.", after: "a, b." },
  ]),
];

it("names each change of a History row", () => {
  expect(copies.flatMap((entry) => entry.changes!.map((c) => describeChange(c, at)))).toEqual([
    "Conversation put back to 13:49",
    "Reply 2 deleted",
    "Message inserted after Reply 1",
    "Reply 2 edited",
  ]);
});

it("says what a Put back restores: that change and every later one, newest first", () => {
  expect(describePutBack(copies, 1, at)).toEqual({
    title: "Puts the conversation back as it was before 13:49",
    undoes: ["The put back to 13:49 is undone", "Reply 2 comes back", "The inserted message goes"],
  });
  expect(describePutBack([copy("2026-12-17T13:40:00.000Z")], 0, at).undoes).toBeNull();
});

it("keeps what an edit left alone apart from what it changed", () => {
  expect(textDifference("done one. second", "done one, EDITED. second")).toEqual({
    prefix: "done one",
    removed: "",
    added: ", EDITED",
    suffix: ". second",
  });
});
