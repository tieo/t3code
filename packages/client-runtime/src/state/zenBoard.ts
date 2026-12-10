import * as DateTime from "effect/DateTime";

import type {
  EnvironmentId,
  ProjectId,
  ScopedThreadRef,
  ServerProviderUsageReading,
  ThreadDigest,
  ZenDigestPart,
} from "@t3tools/contracts";

import type { ZenOverview, ZenOverviewRow, ZenRowItem } from "./zenOverview.ts";
import type { ZenItem } from "./zenQueue.ts";

/**
 * The Zen board: one row per project, in the section by what the project needs from the user.
 * answered: his answer went out this session. need: a card that needs him. new: a card to read.
 * working: a session at work or a result already in. quiet: nothing to say.
 */
export type ZenBoardSectionId = "answered" | "need" | "new" | "working" | "quiet";

const ZEN_BOARD_SECTION_ORDER: ReadonlyArray<ZenBoardSectionId> = [
  "answered",
  "need",
  "new",
  "working",
  "quiet",
];

/** An answer the user gave in this session, as the "You answered" row names it. */
export interface ZenBoardAnswered {
  readonly thread: ScopedThreadRef;
  readonly at: string;
  readonly text: string;
}

/** What a row says in its first line. Never a guessed summary: no digest shows the agent's own line. */
export type ZenBoardHeadline =
  /** The digest's headline. */
  | { readonly kind: "digest"; readonly text: string }
  /** The agent's own first line: a progress note or request of the user, or a message with no digest. */
  | { readonly kind: "line"; readonly text: string; readonly pending: boolean }
  /** No message at all: what the session is doing. */
  | { readonly kind: "state"; readonly state: ZenBoardSessionState };

export type ZenBoardAsk =
  | { readonly kind: "approval" }
  | { readonly kind: "questions"; readonly count: number | null }
  | { readonly kind: "move" };

export type ZenBoardSessionState = "working" | "waiting" | "limited" | "snoozed" | "idle";

export interface ZenBoardSession {
  readonly thread: ScopedThreadRef;
  readonly title: string | null;
  readonly state: ZenBoardSessionState;
}

export interface ZenBoardRequest {
  readonly key: string;
  readonly thread: ScopedThreadRef;
  readonly text: string;
  readonly lastNote: string | null;
  readonly lastProgressAt: string;
  /** The row item, which opens the history of its expected time. */
  readonly item: ZenRowItem;
}

/** A provider seat and the state of its usage reading, as the server reports it. */
export interface ZenBoardSeat {
  readonly environmentId: EnvironmentId;
  readonly instanceId: string;
  readonly name: string;
  readonly reading: ServerProviderUsageReading;
}

/** A thread a usage limit holds that continues by itself: a quiet clock line, never a card. */
export interface ZenBoardLimitLine {
  readonly thread: ScopedThreadRef;
  readonly title: string | null;
  /** When the limit lifts; null when no source says. */
  readonly resumesAt: string | null;
  /** The thread continues by itself at that time. */
  readonly resumes: boolean;
}

/** A reply the queue holds back because it only reports work in progress. */
export interface ZenBoardQuiet {
  readonly key: string;
  readonly thread: ScopedThreadRef;
  readonly headline: ZenBoardHeadline;
}

export interface ZenBoardRow {
  /** `environmentId:projectId`; `environmentId:-` for sessions that name no project. */
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly section: ZenBoardSectionId;
  /** The place of the project's best card in the queue, from 1. Null with no card. */
  readonly rank: number | null;
  /** The card a click on the headline opens; null opens the project's latest session. */
  readonly card: ZenItem | null;
  /** The session a click on the headline opens when there is no card. */
  readonly latest: ScopedThreadRef | null;
  readonly headline: ZenBoardHeadline;
  readonly ask: ZenBoardAsk | null;
  readonly topic: string | null;
  /** When the headline's item arrived. */
  readonly at: string | null;
  readonly sessions: ReadonlyArray<ZenBoardSession>;
  readonly working: number;
  readonly requests: ReadonlyArray<ZenBoardRequest>;
  /** The oldest last progress among the open requests: how long the quietest has been quiet. */
  readonly requestsQuietSince: string | null;
  readonly updatedAt: string | null;
  readonly limitLines: ReadonlyArray<ZenBoardLimitLine>;
  /** Replies the queue holds back as only reporting state, each with its headline. */
  readonly quiet: ReadonlyArray<ZenBoardQuiet>;
  readonly answered: ZenBoardAnswered | null;
}

export interface ZenBoard {
  readonly sections: ReadonlyArray<{
    readonly id: ZenBoardSectionId;
    readonly rows: ReadonlyArray<ZenBoardRow>;
  }>;
  readonly counts: {
    readonly all: number;
    readonly need: number;
    readonly new: number;
    readonly working: number;
  };
  readonly usage: {
    /** Every seat with the state of its usage reading. */
    readonly seats: ReadonlyArray<ZenBoardSeat>;
    /** The seats read and limited now. */
    readonly limited: ReadonlyArray<ZenBoardSeat>;
    /** When the first limited seat is back; null when none is limited or none says. */
    readonly firstBack: string | null;
    /** A seat that reports usage has not been read: not yet, failed or waiting for access. */
    readonly attention: boolean;
  };
}

/** The count Zen shows beside its grid control: the cards after the one in view. */
export const zenLeftAfterThis = (cards: number) => Math.max(0, cards - 1);

const threadKey = (ref: ScopedThreadRef) => `${ref.environmentId}:${ref.threadId}`;

const firstLine = (text: string) => text.trim().split(/\r?\n/, 1)[0]?.trim() ?? "";

/** The part a card leads with: what asks of him, then what answers him, then the first told. */
function leadPart(digest: ThreadDigest): ZenDigestPart | null {
  const parts = digest.parts;
  return (
    parts.find((part) => part.kind === "question" || part.kind === "todo") ??
    parts.find((part) => part.answers !== null) ??
    parts.find((part) => part.kind !== "state") ??
    null
  );
}

function askOf(item: ZenItem, digest: ThreadDigest | null): ZenBoardAsk | null {
  if (item.rank !== 1) return null;
  if (item.kind === "approval") return { kind: "approval" };
  const questions =
    digest?.status === "ready" ? digest.parts.filter((part) => part.kind === "question") : [];
  if (item.kind === "question") return { kind: "questions", count: questions.length || null };
  return questions.length > 0 ? { kind: "questions", count: questions.length } : { kind: "move" };
}

function headlineOf(
  item: ZenItem | null,
  digest: ThreadDigest | null,
  row: ZenOverviewRow | undefined,
): { headline: ZenBoardHeadline; topic: string | null } {
  const lead = digest?.status === "ready" ? leadPart(digest) : null;
  if (lead !== null) {
    return { headline: { kind: "digest", text: lead.headline }, topic: lead.topic || null };
  }
  // A pending or failed digest, or none: the agent's own line, marked as not summarised.
  const pending = digest?.status === "pending";
  const note = item?.openItems[0]?.lastNote ?? null;
  const own = note ?? item?.openItems[0]?.text ?? row?.top?.text ?? row?.turnEnd?.lastMessage ?? "";
  const line = firstLine(own);
  if (line === "") {
    return {
      headline: { kind: "state", state: row === undefined ? "idle" : sessionStateOf(row) },
      topic: null,
    };
  }
  return { headline: { kind: "line", text: line, pending }, topic: null };
}

const sessionStateOf = (row: ZenOverviewRow): ZenBoardSessionState => {
  if (row.limit !== null) return "limited";
  if (row.snoozed) return "snoozed";
  if (row.activity.kind === "working") return "working";
  if (row.activity.kind === "waiting") return "waiting";
  return "idle";
};

const latestOf = (rows: ReadonlyArray<ZenOverviewRow>) =>
  [...rows].sort((left, right) => (right.updatedAt ?? "").localeCompare(left.updatedAt ?? ""))[0];

/**
 * The board from what the overview, the queue and the digests already hold: sessions, requests
 * and limits are read per project, the headline from the project's best card.
 */
export function deriveZenBoard(input: {
  readonly overview: ZenOverview;
  readonly queue: {
    readonly items: ReadonlyArray<ZenItem>;
    readonly quiet: ReadonlyArray<ZenItem>;
  };
  readonly digests?: ReadonlyMap<string, ThreadDigest>;
  readonly answered?: ReadonlyArray<ZenBoardAnswered>;
  readonly seats?: ReadonlyArray<ZenBoardSeat>;
  readonly now: string;
}): ZenBoard {
  const now = Date.parse(input.now);
  const rowsOfThread = new Map<string, ZenOverviewRow>();
  const projectOfThread = new Map<string, string>();
  const projects = new Map<
    string,
    {
      environmentId: EnvironmentId;
      projectId: ProjectId | null;
      rows: ZenOverviewRow[];
    }
  >();
  const projectKeyOf = (environmentId: EnvironmentId, projectId: ProjectId | null) =>
    `${environmentId}:${projectId ?? "-"}`;
  for (const section of input.overview.sections) {
    for (const row of section.rows) {
      const key = projectKeyOf(row.thread.environmentId, row.projectId);
      const entry = projects.get(key) ?? {
        environmentId: row.thread.environmentId,
        projectId: row.projectId,
        rows: [],
      };
      entry.rows.push(row);
      projects.set(key, entry);
      rowsOfThread.set(threadKey(row.thread), row);
      projectOfThread.set(threadKey(row.thread), key);
    }
  }
  const projectOfItem = (item: ZenItem) =>
    projectOfThread.get(threadKey(item.thread)) ?? projectKeyOf(item.thread.environmentId, null);

  const best = new Map<string, { item: ZenItem; rank: number }>();
  input.queue.items.forEach((item, index) => {
    const key = projectOfItem(item);
    if (!best.has(key)) best.set(key, { item, rank: index + 1 });
  });
  const quietOf = new Map<string, ZenBoardQuiet[]>();
  for (const item of input.queue.quiet) {
    const key = projectOfItem(item);
    const part = item.digest?.parts[0];
    const headline: ZenBoardHeadline =
      part === undefined
        ? headlineOf(item, null, rowsOfThread.get(threadKey(item.thread))).headline
        : { kind: "digest", text: part.headline };
    quietOf.set(key, [
      ...(quietOf.get(key) ?? []),
      { key: item.key, thread: item.thread, headline },
    ]);
  }
  const answeredOf = new Map<string, ZenBoardAnswered>();
  for (const answer of [...(input.answered ?? [])].sort((a, b) => a.at.localeCompare(b.at))) {
    const key = projectOfThread.get(threadKey(answer.thread));
    if (key !== undefined) answeredOf.set(key, answer);
  }

  const rows: ZenBoardRow[] = [];
  for (const [key, entry] of projects) {
    const sessionRows = entry.rows.filter((row) => row.sessionEnded === null);
    const sessions: ZenBoardSession[] = sessionRows.map((row) => ({
      thread: row.thread,
      title: row.title,
      state: sessionStateOf(row),
    }));
    const working = sessions.filter((session) => session.state === "working").length;
    const requests: ZenBoardRequest[] = entry.rows.flatMap((row) =>
      row.items.flatMap((item) =>
        item.type === "owed" && item.openItem !== undefined
          ? [
              {
                key: item.key,
                thread: row.thread,
                text: item.text,
                lastNote: item.openItem.lastNote,
                lastProgressAt: item.openItem.lastProgressAt ?? item.openItem.createdAt,
                item,
              },
            ]
          : [],
      ),
    );
    const requestsQuietSince = requests.map((request) => request.lastProgressAt).sort()[0] ?? null;
    const limitLines: ZenBoardLimitLine[] = sessionRows.flatMap((row) =>
      row.limit === null
        ? []
        : [
            {
              thread: row.thread,
              title: row.title,
              resumesAt: row.limit.resetAt,
              resumes: row.limit.resumes,
            },
          ],
    );
    const top = best.get(key) ?? null;
    const latest = latestOf(sessionRows);
    const answered = answeredOf.get(key) ?? null;
    const digestOf = (ref: ScopedThreadRef | undefined) =>
      ref === undefined ? null : (input.digests?.get(threadKey(ref)) ?? null);
    const subject = top?.item.thread ?? latest?.thread;
    const { headline, topic } = headlineOf(
      top?.item ?? null,
      digestOf(subject),
      subject === undefined ? undefined : rowsOfThread.get(threadKey(subject)),
    );
    const section: ZenBoardSectionId =
      answered !== null
        ? "answered"
        : top !== null
          ? top.item.rank === 1
            ? "need"
            : "new"
          : working > 0 || entry.rows.some((row) => row.section === "run" || row.section === "res")
            ? "working"
            : "quiet";
    rows.push({
      key,
      environmentId: entry.environmentId,
      projectId: entry.projectId,
      section,
      rank: top?.rank ?? null,
      card: top?.item ?? null,
      latest: latest?.thread ?? null,
      headline,
      ask: top === null ? null : askOf(top.item, digestOf(top.item.thread)),
      topic,
      at: top === null ? null : DateTime.formatIso(DateTime.makeUnsafe(top.item.since)),
      sessions,
      working,
      requests,
      requestsQuietSince,
      updatedAt: latest?.updatedAt ?? null,
      limitLines,
      quiet: quietOf.get(key) ?? [],
      answered,
    });
  }

  const byUpdated = (left: ZenBoardRow, right: ZenBoardRow) =>
    (right.updatedAt ?? "").localeCompare(left.updatedAt ?? "") ||
    left.key.localeCompare(right.key);
  const order = (id: ZenBoardSectionId) => (left: ZenBoardRow, right: ZenBoardRow) =>
    id === "need" || id === "new"
      ? (left.rank ?? 0) - (right.rank ?? 0) || byUpdated(left, right)
      : id === "answered"
        ? (right.answered?.at ?? "").localeCompare(left.answered?.at ?? "") ||
          left.key.localeCompare(right.key)
        : byUpdated(left, right);
  const sorted = ZEN_BOARD_SECTION_ORDER.map((id) => ({
    id,
    rows: rows.filter((row) => row.section === id).sort(order(id)),
  }));
  // The numbers count the rows in the order shown, so a project with two cards leaves no gap.
  let place = 0;
  const sections = sorted.map((section) => ({
    id: section.id,
    rows:
      section.id === "need" || section.id === "new"
        ? section.rows.map((row) => ({ ...row, rank: (place += 1) }))
        : section.rows,
  }));
  const count = (id: ZenBoardSectionId) => sections.find((s) => s.id === id)!.rows.length;
  const seats = input.seats ?? [];
  // Limited as of the client's clock: a reset that has passed no longer limits.
  const limited = seats.filter(
    (seat) =>
      seat.reading.state === "read" &&
      seat.reading.limited &&
      (seat.reading.limitedUntil === undefined || Date.parse(seat.reading.limitedUntil) > now),
  );
  return {
    sections,
    counts: {
      all: rows.length,
      need: count("need"),
      new: count("new"),
      working: count("working"),
    },
    usage: {
      seats,
      limited,
      firstBack:
        limited
          .flatMap((seat) =>
            seat.reading.state === "read" && seat.reading.limitedUntil !== undefined
              ? [seat.reading.limitedUntil]
              : [],
          )
          .sort()[0] ?? null,
      attention: seats.some(
        (seat) =>
          seat.reading.state === "notYet" ||
          seat.reading.state === "needsAccess" ||
          seat.reading.state === "failed",
      ),
    },
  };
}
