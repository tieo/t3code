import type {
  ZenBoard,
  ZenBoardAnswered,
  ZenBoardRow,
  ZenBoardSectionId,
} from "@t3tools/client-runtime/state/zen-board";
import type { ZenSentCard } from "./zenStore";

/** The tabs of the board's header: every project, or the ones in one section. */
export type ZenBoardTab = "all" | "need" | "new" | "working";

const TAB_SECTION: Record<Exclude<ZenBoardTab, "all">, ZenBoardSectionId> = {
  need: "need",
  new: "new",
  working: "working",
};

/** The sections a tab shows, in order; empty ones are left out. */
export function zenBoardVisible(board: ZenBoard, tab: ZenBoardTab): ZenBoard["sections"] {
  return board.sections.filter(
    (section) => section.rows.length > 0 && (tab === "all" || section.id === TAB_SECTION[tab]),
  );
}

/** The rows the keyboard walks, top to bottom: every section but Quiet, which is a line of names. */
export function zenBoardKeyRows(sections: ZenBoard["sections"]): ReadonlyArray<ZenBoardRow> {
  return sections.filter((section) => section.id !== "quiet").flatMap((section) => section.rows);
}

/** Up or Down from the selected row; the ends hold, and no selection starts at the first row. */
export function zenBoardMoveSelection(
  rows: ReadonlyArray<ZenBoardRow>,
  selected: string | null,
  delta: 1 | -1,
): string | null {
  if (rows.length === 0) return null;
  const index = rows.findIndex((row) => row.key === selected);
  if (index === -1) return rows[delta === 1 ? 0 : rows.length - 1]!.key;
  return rows[Math.min(rows.length - 1, Math.max(0, index + delta))]!.key;
}

/** The answers he gave in this session that the machine confirmed, as the board's "You answered" rows. */
export function zenAnsweredFromSent(
  sent: Readonly<Record<string, ZenSentCard>>,
): ReadonlyArray<ZenBoardAnswered> {
  return Object.values(sent).flatMap((card) =>
    card.at === null
      ? []
      : [
          {
            thread: card.item.thread,
            at: card.at,
            text: card.lines.map((line) => line.answer).join("; "),
          },
        ],
  );
}
