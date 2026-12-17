import type { AgendaItem, EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import type { AgendaRow } from "./agenda.ts";

/**
 * The Agenda's view model: pure functions over the rows the live subscription
 * delivers, shared by every client. Rows are request, decide, answer and act;
 * every other kind is retired and never shown.
 */

export type AgendaScopeV3 = "chat" | "project" | "all";
export const agendaScopeLabelsV3 = {
  chat: msg("This chat"),
  project: msg("This project"),
  all: msg("All projects"),
};

export type AgendaDecisionMock =
  | {
      readonly attachmentId: string;
      readonly title: string;
      readonly bytes: number;
      readonly height?: number;
      readonly thumbnailAttachmentId?: string;
    }
  | { readonly missing: boolean | string; readonly reason: string };
/** A row as the server sends it, plus the per-option mocks once it sends them. */
export type AgendaRowV3 = AgendaRow & {
  readonly decisionMocks?: Readonly<Record<string, AgendaDecisionMock>>;
};

type Kind = "request" | "decide" | "answer" | "act";
const KINDS: ReadonlySet<string> = new Set<Kind>(["request", "decide", "answer", "act"]);
const STALL_AGE_HOURS_MS = 3_600_000;
const SUBJECT_LIMIT = 140;
const DEFAULT_PAGE = 50;

type ShellRef = { environmentId: EnvironmentId; id: string; projectId: unknown };
type Chat = ScopedThreadRef | null;

const threadKey = (environmentId: string, threadId: string) =>
  JSON.stringify([environmentId, threadId]);

export function agendaInitialScope(current: Chat): AgendaScopeV3 {
  return current ? "project" : "all";
}
export function agendaScopeSegments(current: Chat) {
  return (["chat", "project", "all"] as const).map((scope) => ({
    scope,
    disabled: scope !== "all" && current === null,
  }));
}
/** A scope needing an open chat falls back to All projects without one. */
export function agendaEffectiveScope(selected: AgendaScopeV3, current: Chat): AgendaScopeV3 {
  return current === null && selected !== "all" ? "all" : selected;
}

function projectOf(current: Chat, shells: readonly ShellRef[]) {
  if (!current) return undefined;
  return shells.find((s) => s.environmentId === current.environmentId && s.id === current.threadId)
    ?.projectId;
}
function inScope(
  row: Pick<AgendaRow, "environmentId" | "threadId" | "projectId">,
  scope: AgendaScopeV3,
  current: Chat,
  project: unknown,
) {
  if (scope === "all") return true;
  if (!current || row.environmentId !== current.environmentId) return false;
  return scope === "chat"
    ? row.threadId === current.threadId
    : project != null && row.projectId === project;
}

export function agendaScopeRows<Row extends AgendaRow>(
  rows: readonly Row[],
  scope: AgendaScopeV3,
  current: Chat,
  shells: readonly ShellRef[],
) {
  const project = projectOf(current, shells);
  return rows.filter((row) => inScope(row, scope, current, project));
}
export function agendaScopeCounts(
  rows: readonly AgendaRow[],
  current: Chat,
  shells: readonly ShellRef[],
) {
  const held = shown(rows);
  return {
    chat: agendaScopeRows(held, "chat", current, shells).length,
    project: agendaScopeRows(held, "project", current, shells).length,
    all: held.length,
  };
}

const isOpenDecision = (row: AgendaRow) => (row.decisionState ?? "open") === "open";
/** Rows the Agenda holds: the four kinds, one row per entry, answered decisions and closed requests gone. */
function shown<Row extends AgendaRow>(rows: readonly Row[]) {
  const byKey = new Map<string, Row>();
  for (const row of rows) {
    if (!KINDS.has(row.kind)) continue;
    if (row.kind === "decide" && !isOpenDecision(row)) continue;
    if (row.kind === "request" && row.requestState === "closed") continue;
    byKey.set(row.key, row);
  }
  return [...byKey.values()];
}

export function lastQuestionSentence(text: string) {
  const trimmed = text.trim().replace(/\s+/g, " ");
  const sentences = trimmed.match(/[^.!?]*[.!?]+(?=\s|$)|[^.!?]+$/g)?.map((s) => s.trim()) ?? [];
  const subject = sentences.findLast((s) => s.endsWith("?")) ?? trimmed;
  if (subject.length <= SUBJECT_LIMIT) return subject;
  const cut = subject.slice(0, SUBJECT_LIMIT - 1);
  const space = cut.lastIndexOf(" ");
  return (space > SUBJECT_LIMIT / 2 ? cut.slice(0, space) : cut) + "…";
}

export type AgendaThreadState = "running" | "waiting_on_you" | "idle" | "done";
export type AgendaThreadChip =
  | {
      readonly state: AgendaThreadState | "unknown";
      readonly threadId: string;
      readonly name: string;
      readonly startable: false;
    }
  | {
      readonly state: "none";
      readonly threadId: null;
      readonly name: null;
      readonly startable: true;
    };

type Common = {
  readonly key: string;
  readonly id: string;
  readonly environmentId: EnvironmentId;
  readonly host: string;
  readonly available: boolean;
  readonly at: string;
  readonly threadId: string | null;
  readonly projectId: string | null;
  readonly title: string | null;
};
export type AgendaMockV3 =
  | { readonly state: "none" }
  | { readonly state: "loading" }
  | {
      readonly state: "ready";
      readonly attachmentId: string;
      readonly title: string;
      readonly bytes: number;
      readonly height?: number;
      readonly thumbnailAttachmentId?: string;
    }
  | { readonly state: "missing"; readonly reason: string; readonly retry: true };
export type AgendaOptionV3 = {
  readonly id: string;
  readonly label: string;
  /** percent is null when the source gave no certainty; cells fill a five cell gauge. */
  readonly recommendation: { readonly percent: number | null; readonly cells: number } | null;
  readonly mock: AgendaMockV3;
  readonly picked: boolean;
};
export type AgendaRequestView = Common & {
  readonly kind: "request";
  readonly subject: string;
  readonly owner: string | null;
  readonly lastProgressAt: string | null;
  readonly asks: {
    readonly count: number;
    /** The "asked n times" chip shows from 2 asks. */
    readonly shown: boolean;
    readonly items: NonNullable<AgendaItem["asks"]>;
  };
  readonly lines: NonNullable<AgendaItem["lines"]>;
  readonly stall:
    | { readonly kind: "stalled"; readonly since: string; readonly ageHours: number }
    | {
        readonly kind: "waiting";
        readonly until: string | null;
        readonly waitingFor: string | null;
      }
    | null;
  readonly reopened: number;
  readonly thread: AgendaThreadChip;
};
export type AgendaDecideView = Common & {
  readonly kind: "decide";
  readonly subject: string;
  readonly options: readonly AgendaOptionV3[];
  readonly state: "open" | "answered" | "acted";
  readonly answer: { readonly optionId: string | null } | null;
  readonly answerable: boolean;
};
export type AgendaActView = Common & {
  readonly kind: "act";
  readonly subject: string;
  readonly url: string | null;
};
export type AgendaAnswerView = Common & {
  readonly kind: "answer";
  readonly subject: string;
  readonly message: NonNullable<AgendaItem["answer"]>["message"] | null;
  readonly question: NonNullable<AgendaItem["answer"]>["question"] | null;
};
export type AgendaRowViewV3 =
  | AgendaRequestView
  | AgendaDecideView
  | AgendaActView
  | AgendaAnswerView;

function percentOf(certainty: number | null | undefined) {
  if (certainty == null || !Number.isFinite(certainty)) return null;
  const percent = certainty >= 0 && certainty <= 1 ? certainty * 100 : certainty;
  return Math.round(Math.min(100, Math.max(0, percent)));
}
function mockOf(row: AgendaRowV3, option: { id: string; mock?: unknown }): AgendaMockV3 {
  const found = row.decisionMocks?.[option.id];
  if (found) {
    if ("missing" in found) return { state: "missing", reason: found.reason, retry: true };
    return {
      state: "ready",
      attachmentId: found.attachmentId,
      title: found.title,
      bytes: found.bytes,
      ...(found.height === undefined ? {} : { height: found.height }),
      ...(found.thumbnailAttachmentId === undefined
        ? {}
        : { thumbnailAttachmentId: found.thumbnailAttachmentId }),
    };
  }
  return option.mock ? { state: "loading" } : { state: "none" };
}

export type AgendaThreadStates = ReadonlyMap<string, AgendaThreadState>;

function viewOf(row: AgendaRowV3, now: number, states: AgendaThreadStates): AgendaRowViewV3 {
  const common: Common = {
    key: row.key,
    id: row.id,
    environmentId: row.environmentId,
    host: row.host,
    available: row.available,
    at: row.at,
    threadId: row.threadId,
    projectId: row.projectId,
    title: row.title,
  };
  switch (row.kind as Kind) {
    case "decide": {
      const state = row.decisionState ?? "open";
      const answered = row.decisionAnswer?.optionId ?? null;
      const source =
        row.decisionOptions ?? (row.options ?? []).map((label) => ({ id: label, label }) as const);
      return {
        ...common,
        kind: "decide",
        subject: lastQuestionSentence(row.text),
        state,
        answer: row.decisionAnswer ? { optionId: answered } : null,
        answerable: row.available && row.threadId !== null && state === "open",
        options: source.map((option) => ({
          id: option.id,
          label: option.label,
          recommendation:
            "recommended" in option && option.recommended
              ? {
                  percent: percentOf(option.recommended.certainty),
                  cells: Math.round((percentOf(option.recommended.certainty) ?? 0) / 20),
                }
              : null,
          mock: mockOf(row, option),
          picked: answered === option.id,
        })),
      };
    }
    case "act":
      return { ...common, kind: "act", subject: row.text.trim(), url: row.url };
    case "answer":
      return {
        ...common,
        kind: "answer",
        subject: row.text.trim(),
        message: row.answer?.message ?? null,
        question: row.answer?.question ?? null,
      };
    default: {
      const stalledSince = row.stalledSince ?? null;
      const asks = row.asks ?? [];
      return {
        ...common,
        kind: "request",
        subject: row.text.trim(),
        owner: row.title,
        lastProgressAt: row.progressAt,
        asks: { count: asks.length, shown: asks.length >= 2, items: asks },
        lines: row.lines ?? [],
        stall: stalledSince
          ? {
              kind: "stalled",
              since: stalledSince,
              ageHours: Math.max(
                0,
                Math.floor((now - Date.parse(stalledSince)) / STALL_AGE_HOURS_MS),
              ),
            }
          : row.waitUntil || row.waitingFor
            ? { kind: "waiting", until: row.waitUntil, waitingFor: row.waitingFor }
            : null,
        reopened: row.reopened ?? 0,
        thread:
          row.threadId === null
            ? { state: "none", threadId: null, name: null, startable: true }
            : {
                state: states.get(threadKey(row.environmentId, row.threadId)) ?? "unknown",
                threadId: row.threadId,
                name: row.title ?? row.threadId,
                startable: false,
              },
      };
    }
  }
}

const newest = (a: AgendaRow, b: AgendaRow) =>
  b.at.localeCompare(a.at) || a.key.localeCompare(b.key);

function lastAskAt(row: AgendaRow) {
  return row.asks?.at(-1)?.at ?? row.at;
}
function stalledOrRepeated(row: AgendaRow) {
  return !!row.stalledSince || (row.asks?.length ?? 0) >= 2;
}
/** Stalled and repeated requests first (asks, then the longer stall), then the rest by last ask. */
function compareRequests(a: AgendaRow, b: AgendaRow) {
  const pa = stalledOrRepeated(a),
    pb = stalledOrRepeated(b);
  if (pa !== pb) return pa ? -1 : 1;
  if (pa) {
    return (
      (b.asks?.length ?? 0) - (a.asks?.length ?? 0) ||
      (a.stalledSince ?? "9").localeCompare(b.stalledSince ?? "9") ||
      a.key.localeCompare(b.key)
    );
  }
  return lastAskAt(b).localeCompare(lastAskAt(a)) || a.key.localeCompare(b.key);
}

export type AgendaSectionIdV3 = "needs" | "answers" | "requests";
export type AgendaSectionV3 = {
  readonly id: AgendaSectionIdV3;
  /** Rows held in this section, however many are loaded. */
  readonly total: number;
  readonly rows: readonly AgendaRowViewV3[];
  /** Rows still to load, the "n more" button. */
  readonly more: number;
  readonly counts: { readonly decide: number; readonly act: number };
};
export const agendaSectionLabelsV3 = {
  needs: msg("Needs you"),
  answers: msg("Answers"),
  requests: msg("Your requests"),
};

export type AgendaListParams = {
  readonly rows: readonly AgendaRowV3[];
  readonly scope: AgendaScopeV3;
  readonly current: Chat;
  readonly shells: readonly ShellRef[];
  readonly now: number;
  readonly host?: string | null;
  readonly query?: string | null;
  readonly threadStates?: AgendaThreadStates;
  readonly pageSize?: number;
  /** Rows loaded per section after "n more" presses. */
  readonly loaded?: Partial<Record<AgendaSectionIdV3, number>>;
  readonly assistantBacklog?: number;
};

export function agendaListV3(params: AgendaListParams) {
  const { current, shells, now, host, query } = params;
  const scope = agendaEffectiveScope(params.scope, current);
  const needle = query?.trim().toLocaleLowerCase();
  const held = shown(params.rows).filter(
    (row) =>
      (!host || row.environmentId === host) &&
      (!needle ||
        [row.text, row.title, row.context, row.original, row.waitingFor, row.progress].some(
          (value) => value?.toLocaleLowerCase().includes(needle),
        )),
  );
  const counts = agendaScopeCounts(held, current, shells);
  const rows = agendaScopeRows(held, scope, current, shells);
  const mine = (row: AgendaRow) =>
    !!current && row.environmentId === current.environmentId && row.threadId === current.threadId;

  const needs = rows
    .filter((r) => r.kind === "decide" || r.kind === "act")
    .sort((a, b) => Number(mine(b)) - Number(mine(a)) || newest(a, b));
  const answers = rows.filter((r) => r.kind === "answer").sort(newest);
  const requests = rows.filter((r) => r.kind === "request").sort(compareRequests);

  const states = params.threadStates ?? new Map();
  const section = (id: AgendaSectionIdV3, ordered: readonly AgendaRowV3[]): AgendaSectionV3 => {
    const limit = params.loaded?.[id] ?? params.pageSize ?? DEFAULT_PAGE;
    const page = ordered.slice(0, limit);
    return {
      id,
      total: ordered.length,
      rows: page.map((row) => viewOf(row, now, states)),
      more: ordered.length - page.length,
      counts: {
        decide: ordered.filter((r) => r.kind === "decide").length,
        act: ordered.filter((r) => r.kind === "act").length,
      },
    };
  };
  const sections = [
    section("needs", needs),
    section("answers", answers),
    section("requests", requests),
  ];
  const reviewKeys = needs.filter((r) => r.available).map((r) => r.key);
  const backlog = params.assistantBacklog ?? 0;
  return {
    scope,
    segments: agendaScopeSegments(current),
    counts,
    sections,
    /** One tick per item that needs the user, then one block per later section that holds rows. */
    track: {
      ticks: needs.map((r) => r.key),
      blocks: sections
        .slice(1)
        .filter((s) => s.total > 0)
        .map((s) => s.id),
    },
    review: { keys: reviewKeys, count: reviewKeys.length },
    backlog: { count: backlog, shown: backlog > 0 },
  };
}

/** The review queue rotated to start at a row; a row not in the queue yields none. */
export function agendaReviewQueueV3(keys: readonly string[], start?: string) {
  if (start === undefined) return [...keys];
  const index = keys.indexOf(start);
  return index < 0 ? [] : [...keys.slice(index), ...keys.slice(0, index)];
}
