import type {
  ZenEtaHistoryEntry,
  ZenOverview,
  ZenOverviewRow,
} from "@t3tools/client-runtime/state/zen-overview";
import { msg } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** Where the overview was opened from: a Zen card, or anywhere else when absent. */
export interface ZenOverviewSearch {
  readonly from?: "zen";
  readonly focus?: "search";
  readonly card?: string;
}

export const zenOverviewSearchFromUrl = (raw: Record<string, unknown>): ZenOverviewSearch =>
  raw.from !== "zen"
    ? {}
    : {
        from: "zen",
        ...(typeof raw.card === "string" && raw.card.length > 0 && raw.card.length <= 512
          ? { card: raw.card }
          : {}),
        ...(raw.focus === "search" ? { focus: "search" } : {}),
      };

/**
 * Closing the overview returns to where it was opened from: the same Zen card, Zen itself when
 * that card is gone, or the main app.
 */
export function zenOverviewCloseTarget(
  search: ZenOverviewSearch,
  cardKeys: ReadonlyArray<string>,
): { readonly to: "app" } | { readonly to: "zen"; readonly card: string | null } {
  if (search.from !== "zen") return { to: "app" };
  return {
    to: "zen",
    card: search.card !== undefined && cardKeys.includes(search.card) ? search.card : null,
  };
}

/**
 * A result the user saw while the overview is open stays among the new results until they leave,
 * so nothing jumps away under the eye. Rows that already wait on the user keep their place.
 */
export function keepSeenResults(overview: ZenOverview, openedAt: string): ZenOverview {
  const kept: ZenOverviewRow[] = [];
  const sections = overview.sections.map((section) => {
    if (section.id === "need" || section.id === "res") return section;
    const rows = section.rows.filter((row) => {
      const seen = row.items
        .filter(
          (item) =>
            (item.type === "result" || item.type === "failure") &&
            item.seenAt !== undefined &&
            item.seenAt >= openedAt,
        )
        .sort((left, right) => right.at.localeCompare(left.at))[0];
      if (seen === undefined) return true;
      kept.push({
        ...row,
        section: "res",
        top: seen,
        items: [seen, ...row.items.filter((item) => item !== seen)],
        marks: row.items.filter((item) => item !== seen).map((item) => item.type),
      });
      return false;
    });
    return rows.length === section.rows.length ? section : { ...section, rows };
  });
  if (kept.length === 0) return overview;
  const withKept = sections.map((section) =>
    section.id === "res"
      ? {
          ...section,
          rows: [...section.rows, ...kept].sort(
            (left, right) =>
              (right.top?.at ?? "").localeCompare(left.top?.at ?? "") ||
              left.key.localeCompare(right.key),
          ),
        }
      : section,
  );
  return {
    ...overview,
    sections: withKept,
    start: withKept
      .filter((section) => section.id === "need" || section.id === "res")
      .reduce((count, section) => count + section.rows.length, 0),
  };
}

/** A span of minutes as a row shows it: 4m, 6h, 2d. */
export function formatMinutes(minutes: number, resolve: MessageResolver): string {
  if (minutes < 60) {
    return resolve(msg({ context: "minutes, abbreviated" })`${{ count: Math.max(0, minutes) }}m`);
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return resolve(msg({ context: "hours, abbreviated" })`${{ count: hours }}h`);
  return resolve(msg({ context: "days, abbreviated" })`${{ count: Math.floor(hours / 24) }}d`);
}

export const minutesSince = (at: string | null, nowMs: number) =>
  at === null ? null : Math.max(0, Math.floor((nowMs - Date.parse(at)) / MINUTE));

interface EtaAxis {
  /** Each stated eta, oldest first, as a share of the axis (0 to 1). */
  readonly dots: ReadonlyArray<{
    readonly at: number;
    readonly outcome: ZenEtaHistoryEntry["outcome"];
  }>;
  readonly now: number;
  /** The stretch from the current eta to now once it passed. */
  readonly late: { readonly from: number; readonly to: number } | null;
  readonly ticks: ReadonlyArray<{ readonly at: number; readonly time: number }>;
}

/** Places an eta history on one time axis: when it was said, each eta, and now. */
export function etaAxis(entries: ReadonlyArray<ZenEtaHistoryEntry>, nowMs: number): EtaAxis {
  const withEta = entries.filter((entry) => entry.eta !== null);
  const times = [
    nowMs,
    ...entries.map((entry) => Date.parse(entry.at)),
    ...withEta.map((entry) => Date.parse(entry.eta!)),
  ].filter(Number.isFinite);
  const first = Math.min(...times);
  const last = Math.max(...times);
  const pad = Math.max((last - first) * 0.06, 5 * MINUTE);
  const start = first - pad;
  const span = last + pad - start;
  const share = (time: number) => (time - start) / span;
  const current = entries[0];
  const currentEta =
    current?.eta === null || current === undefined ? null : Date.parse(current.eta);
  const step = span <= 6 * HOUR ? HOUR : span <= 24 * HOUR ? 4 * HOUR : 24 * HOUR;
  const ticks: Array<{ at: number; time: number }> = [];
  for (let time = Math.ceil(start / step) * step; time <= start + span; time += step) {
    ticks.push({ at: share(time), time });
  }
  return {
    dots: [...withEta]
      .reverse()
      .map((entry) => ({ at: share(Date.parse(entry.eta!)), outcome: entry.outcome })),
    now: share(nowMs),
    late:
      currentEta !== null && currentEta < nowMs
        ? { from: share(currentEta), to: share(nowMs) }
        : null,
    ticks,
  };
}
