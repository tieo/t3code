import { formatEta } from "@t3tools/client-runtime/state/info-items";
import type {
  ZenItemType,
  ZenOverviewRow,
  ZenRowItem,
  ZenSectionId,
  ZenTick,
} from "@t3tools/client-runtime/state/zen-overview";
import { msg } from "gt-i18n";

import type { MessageResolver } from "../../i18n/messages.ts";

/** Each item type's symbol, as the mock's TY table names them. */
export const TYPE_ICON: Readonly<Record<ZenItemType, string>> = {
  question: "questionmark.bubble",
  approval: "exclamationmark.shield",
  secret: "key",
  decide: "signpost.right",
  act: "cursorarrow.click",
  result: "flag",
  failure: "exclamationmark.triangle",
  owed: "quote.opening",
  status: "clock",
};

export const SECTION_ICON: Readonly<Record<ZenSectionId, string>> = {
  need: "hand.raised",
  res: "flag",
  owed: "quote.opening",
  run: "clock",
  quiet: "circle.dashed.inset.filled",
};

export const TICK_ICON: Readonly<Record<ZenTick, string>> = {
  stored: "checkmark",
  delivered: "checkmark.double",
  seen: "checkmark.double",
  answered: "checkmark.double",
  done: "checkmark.circle",
};

export function typeLabel(type: ZenItemType, m: MessageResolver): string {
  switch (type) {
    case "question":
      return m(msg({ context: "Zen overview item type: the agent asks a question" })`Question`);
    case "approval":
      return m(
        msg({ context: "Zen overview item type: the agent asks to run something" })`Approval`,
      );
    case "secret":
      return m(msg({ context: "Zen overview item type: a sign-in waits on the user" })`Sign-in`);
    case "decide":
      return m(msg({ context: "Zen overview item type: the user picks an option" })`Decide`);
    case "act":
      return m(msg({ context: "Zen overview item type: the user does a step" })`Act`);
    case "result":
      return m(msg({ context: "Zen overview item type: the agent finished something" })`Result`);
    case "failure":
      return m(msg({ context: "Zen overview item type: something the agent did failed" })`Failed`);
    case "owed":
      return m(msg({ context: "Zen overview item type: the agent owes the user an answer" })`Owed`);
    case "status":
      return m(msg({ context: "Zen overview item type: what the agent is doing now" })`Status`);
  }
}

export function sectionTitle(section: ZenSectionId, m: MessageResolver): string {
  switch (section) {
    case "need":
      return m(msg({ context: "Zen overview section: sessions waiting on the user" })`Needs you`);
    case "res":
      return m(msg({ context: "Zen overview section: results not read yet" })`New results`);
    case "owed":
      return m(msg({ context: "Zen overview section: answers agents owe the user" })`Owed you`);
    case "run":
      return m(msg({ context: "Zen overview section: sessions at work or with an eta" })`Running`);
    case "quiet":
      return m(msg({ context: "Zen overview section: sessions with nothing new" })`Quiet`);
  }
}

/** A span of minutes the short way a row reads it: 4m, 6h, 3d. */
export function formatAge(minutes: number, m: MessageResolver): string {
  const value = Math.max(0, minutes);
  if (value < 60)
    return m(msg({ context: "a duration in minutes, very short" })`${{ count: value }}m`);
  if (value < 48 * 60) {
    return m(
      msg({ context: "a duration in hours, very short" })`${{ count: Math.floor(value / 60) }}h`,
    );
  }
  return m(
    msg({ context: "a duration in days, very short" })`${{ count: Math.floor(value / 1440) }}d`,
  );
}

export const minutesSince = (at: string, now: number) =>
  Math.floor((now - Date.parse(at)) / 60_000);

/** A clock time today, else a day and time, as every row's time reads. */
export const formatAt = (at: string, now: number, locale: string) =>
  formatEta({ eta: at, etaKind: "known", now, locale });

export const isUnreadResult = (item: ZenRowItem) =>
  (item.type === "result" || item.type === "failure") &&
  (item.tick === "stored" || item.tick === "delivered");

/** Everything a row draws, so the native list redraws a cell only when it changed. */
export function rowVersion(row: ZenOverviewRow, kept: boolean): string {
  return JSON.stringify([
    row.section,
    row.title,
    row.projectId,
    row.marks,
    row.top?.sourceText,
    row.top?.infoItem?.about,
    row.top?.infoItem?.earlier,
    row.top?.infoItem?.answer,
    row.top?.text,
    row.history?.map((item) => [item.key, item.text, item.infoItem?.answer, item.infoItem?.about]),
    row.activity,
    kept,
    row.items.map((item) => [
      item.key,
      item.infoItem?.about,
      item.text,
      item.tick,
      item.open,
      item.options,
      item.eta,
      item.etaKind,
      item.overdueMinutes,
      item.progress,
      item.owedMinutes,
      item.stale,
      item.infoItem?.answer,
    ]),
  ]);
}
