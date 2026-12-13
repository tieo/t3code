import type { ZenOverviewRow } from "@t3tools/client-runtime/state/zen-overview";

export function zenViewKey(row: ZenOverviewRow) {
  return JSON.stringify([row.key, row.top?.at]);
}

export const sectionOrder = [
  "need",
  "later",
  "res",
  "updates",
  "answers",
  "viewed",
  "unknown",
  "owed",
  "run",
  "quiet",
] as const;
export type Section = (typeof sectionOrder)[number];

export function groupZenTopics(
  topics: readonly ZenOverviewRow[],
  later: ReadonlySet<string>,
  viewed: ReadonlySet<string>,
) {
  const groups = new Map<Section, ZenOverviewRow[]>();
  for (const row of topics) {
    const item = row.top;
    const result = item?.type === "result" || item?.type === "failure";
    const section: Section =
      item?.tick === "answered"
        ? "answers"
        : later.has(row.key)
          ? "later"
          : result && viewed.has(zenViewKey(row))
            ? "viewed"
            : result && item.tick === "seen"
              ? "unknown"
              : item?.type === "result" && row.section === "quiet"
                ? "updates"
                : row.section;
    const rows = groups.get(section);
    if (rows) rows.push(row);
    else groups.set(section, [row]);
  }
  return groups;
}
