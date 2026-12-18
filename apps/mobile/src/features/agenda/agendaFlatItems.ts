import type {
  AgendaRowViewV3,
  AgendaSectionIdV3,
  AgendaSectionV3,
} from "@t3tools/client-runtime/state/agenda-v3";

export type AgendaListItem =
  | { readonly type: "head"; readonly key: string; readonly section: AgendaSectionV3 }
  | {
      readonly type: "row";
      readonly key: string;
      readonly section: AgendaSectionIdV3;
      readonly row: AgendaRowViewV3;
    }
  | {
      readonly type: "more";
      readonly key: string;
      readonly section: AgendaSectionIdV3;
      readonly more: number;
      readonly loaded: number;
    }
  | { readonly type: "undo"; readonly key: string };

/**
 * The four sections as one list: a head, its loaded rows, then "n more" while rows remain. Empty
 * sections show no head. `undo` stands among the answers where a dismissed answer row was.
 */
export function agendaFlatItems(
  sections: readonly AgendaSectionV3[],
  undo: { readonly after: string | null } | null = null,
): AgendaListItem[] {
  const items: AgendaListItem[] = [];
  const undoItem = { type: "undo", key: "undo:answers" } as const;
  for (const section of sections) {
    const holdsUndo = section.id === "answers" && undo !== null;
    if (section.total === 0 && !holdsUndo) continue;
    items.push({ type: "head", key: `head:${section.id}`, section });
    if (holdsUndo && undo.after === null) items.push(undoItem);
    for (const row of section.rows) {
      items.push({ type: "row", key: row.key, section: section.id, row });
      if (holdsUndo && undo.after === row.key) items.push(undoItem);
    }
    if (section.more > 0) {
      items.push({
        type: "more",
        key: `more:${section.id}`,
        section: section.id,
        more: section.more,
        loaded: section.rows.length,
      });
    }
  }
  return items;
}

/** Every loaded row in list order: the stream an opened item steps through. */
export function agendaStreamKeys(sections: readonly AgendaSectionV3[]) {
  return sections.flatMap((section) => section.rows.map((row) => row.key));
}
