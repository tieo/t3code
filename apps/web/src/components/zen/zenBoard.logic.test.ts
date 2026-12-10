import type { ZenBoard, ZenBoardRow } from "@t3tools/client-runtime/state/zen-board";
import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { zenBoardKeyRows, zenBoardMoveSelection, zenBoardVisible } from "./zenBoard.logic";

const row = (key: string, section: ZenBoardRow["section"]): ZenBoardRow => ({
  key,
  environmentId: EnvironmentId.make("e"),
  projectId: null,
  section,
  rank: null,
  card: null,
  latest: null,
  headline: { kind: "none" },
  ask: null,
  topic: null,
  at: null,
  sessions: [],
  working: 0,
  requests: [],
  requestsQuietSince: null,
  updatedAt: null,
  limitLines: [],
  quiet: [],
  answered: null,
});
const board: ZenBoard = {
  sections: [
    { id: "answered", rows: [] },
    { id: "need", rows: [row("a", "need"), row("b", "need")] },
    { id: "new", rows: [row("c", "new")] },
    { id: "working", rows: [row("d", "working")] },
    { id: "quiet", rows: [row("e", "quiet")] },
  ],
  counts: { all: 5, need: 2, new: 1, working: 1 },
  usage: { seats: [], firstBack: null },
};

describe("zen board tabs and keys", () => {
  it("shows every non-empty section on All and only its own on a tab", () => {
    expect(zenBoardVisible(board, "all").map((section) => section.id)).toEqual([
      "need",
      "new",
      "working",
      "quiet",
    ]);
    expect(zenBoardVisible(board, "need").map((section) => section.id)).toEqual(["need"]);
  });

  it("walks the rows top to bottom, leaving Quiet to its own buttons", () => {
    expect(zenBoardKeyRows(board.sections).map((entry) => entry.key)).toEqual(["a", "b", "c", "d"]);
  });

  it("moves the selection by one and holds at the ends", () => {
    const rows = zenBoardKeyRows(board.sections);
    expect(zenBoardMoveSelection(rows, "a", 1)).toBe("b");
    expect(zenBoardMoveSelection(rows, "a", -1)).toBe("a");
    expect(zenBoardMoveSelection(rows, "d", 1)).toBe("d");
    expect(zenBoardMoveSelection(rows, null, 1)).toBe("a");
    expect(zenBoardMoveSelection(rows, null, -1)).toBe("d");
    expect(zenBoardMoveSelection([], "a", 1)).toBeNull();
  });
});
