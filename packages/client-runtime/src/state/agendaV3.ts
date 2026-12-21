import type {
  AgendaDecisionOption,
  AgendaItem,
  AgendaLineStatus,
  AgendaQuote,
  EnvironmentId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { agendaRowSource, type AgendaRow } from "./agenda.ts";

/**
 * The Agenda's view model: pure functions over the rows the live subscription
 * delivers, shared by every client. Rows are request, decide, answer and act;
 * every other kind is retired and never shown.
 */

export function agendaProjectOptions<E extends string, P extends string>(
  projects: readonly { readonly environmentId: E; readonly id: P; readonly title: string }[],
  hosts: ReadonlyMap<string, string>,
  host: string | null,
) {
  return projects
    .filter((p) => hosts.has(p.environmentId) && (host === null || p.environmentId === host))
    .map((p) => ({
      id: JSON.stringify([p.environmentId, p.id]),
      title:
        host === null && hosts.size > 1
          ? (agendaRowSource(hosts.get(p.environmentId) ?? "", p.title)?.full ?? p.title)
          : p.title,
      environmentId: p.environmentId,
      projectId: p.id,
    }))
    .sort((a, b) => a.title.localeCompare(b.title));
}

export type AgendaScopeV3 = "chat" | "project" | "all";

/** How a line shows: the tone every client colours it with, and its words for assistive tech. */
export type AgendaLineTone = "success" | "info" | "error" | "muted" | "neutral";
export const AGENDA_LINE_TONE: Record<AgendaLineStatus, AgendaLineTone> = {
  open: "neutral",
  claimed: "info",
  met: "success",
  rejected: "error",
  failing: "error",
  unverified: "muted",
  deferred: "muted",
  waived: "muted",
};
export const AGENDA_LINE_LABEL: Record<AgendaLineStatus, string> = {
  open: msg("Open"),
  claimed: msg("Reported done"),
  met: msg("Met"),
  rejected: msg("Rejected"),
  waived: msg("Waived"),
  unverified: msg("Unverified"),
  failing: msg("Failing"),
  deferred: msg("Deferred"),
};

/** A promise is a row the agent took on unasked; its tag reads the same on every client. */
export const AGENDA_PROMISED_LABEL = msg("Promised by the agent");

export type AgendaDecisionMock =
  | {
      readonly attachmentId: string;
      readonly title: string;
      readonly bytes: number;
      readonly height?: number;
      readonly thumbnailAttachmentId?: string;
    }
  | { readonly missing: boolean | string; readonly reason: string };
export type AgendaEta = NonNullable<AgendaItem["etaState"]>;
export type AgendaBlockedOn = NonNullable<AgendaItem["blockedOn"]>;
/** A row as the server sends it, with the per-option mocks it stores. */
export type AgendaRowV3 = AgendaRow;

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
    if (row.kind === "request" && (row.requestState === "closed" || row.state === "done")) continue;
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
  /** True for a row the agent promised on its own; it is placed like any other row. */
  readonly promised: boolean;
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
type DecisionSource = {
  readonly id: string;
  readonly text: string;
  readonly state: "open" | "answered" | "acted" | "ended";
  readonly options: readonly AgendaDecisionOption[];
  readonly answer: {
    readonly optionId: string | null;
    readonly quote: AgendaQuote | null;
  } | null;
};
export type AgendaOptionV3 = {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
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
  readonly state: Exclude<NonNullable<AgendaItem["state"]>, "done"> | null;
  readonly eta: AgendaEta;
  readonly blockedOn: AgendaBlockedOn | null;
  readonly priority: number | null;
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
/** One question of a decision: its own text, options and answer. `number` counts from 1. */
export type AgendaQuestionView = {
  readonly id: string;
  /** Keys the question's compose and answer flow, unique across rows. */
  readonly flowKey: string;
  readonly number: number;
  readonly subject: string;
  readonly state: "open" | "answered" | "acted" | "ended";
  /**
   * `elsewhere`: the answer's quote is in another thread than the question's. On an open question
   * the answer is partial.
   */
  readonly answer: {
    readonly optionId: string | null;
    readonly quote: AgendaQuote | null;
    readonly elsewhere: boolean;
  } | null;
  readonly partial: boolean;
  readonly answerable: boolean;
  readonly options: readonly AgendaOptionV3[];
};
export type AgendaDecideView = Common & {
  readonly kind: "decide";
  /** The first open question's text, else the first one's. */
  readonly subject: string;
  readonly state: "open" | "answered" | "acted";
  readonly answerable: boolean;
  /** At least one; the open ones keep the row on the list. */
  readonly questions: readonly AgendaQuestionView[];
};

/** One question of a decision as the stage shows it: the row's fields with the question's own. */
export type AgendaStageView = Omit<AgendaDecideView, "questions" | "state"> &
  Omit<AgendaQuestionView, "id"> & {
    readonly questionId: string;
    /** How many questions the row holds. */
    readonly count: number;
  };

export function agendaStageOf(view: AgendaDecideView, question: AgendaQuestionView) {
  const { questions, ...row } = view;
  const { id, ...own } = question;
  return { ...row, ...own, questionId: id, count: questions.length } satisfies AgendaStageView;
}

/** An answer to one of several questions names it first, so the thread can tell which it answers. */
export function agendaAnswerPrefix(stage: Pick<AgendaStageView, "count" | "subject">) {
  // oxlint-disable-next-line t3code/no-untranslated-copy -- a prefix the thread's agent reads, not UI copy
  return stage.count > 1 ? `Re: ${stage.subject}\n` : "";
}

export function agendaAnswerMessage(
  stage: Pick<AgendaStageView, "count" | "subject">,
  text: string,
) {
  return text === "" ? text : `${agendaAnswerPrefix(stage)}${text}`;
}

/** The question to focus first: the first open one, else the first. */
export function agendaFirstOpenQuestion(view: AgendaDecideView) {
  return view.questions.find((question) => question.state === "open") ?? view.questions[0]!;
}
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
  /** The question's quoted words, shown under the answer; null on a finding or where none were kept. */
  readonly questionText: string | null;
};
export type AgendaRowViewV3 =
  | AgendaRequestView
  | AgendaDecideView
  | AgendaActView
  | AgendaAnswerView;

function percentOf(certainty: number | null | undefined) {
  if (certainty == null || !Number.isFinite(certainty)) return null;
  return Math.round(Math.min(100, Math.max(0, certainty)));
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

type ThreadStateShell = {
  readonly environmentId: EnvironmentId;
  readonly id: string;
  readonly runtime: { readonly status: string } | null;
  readonly remoteWorking?: boolean | undefined;
  readonly hasPendingApprovals: boolean;
  readonly hasPendingUserInput: boolean;
  readonly archivedAt: string | null;
  readonly settledOverride: "settled" | "active" | null;
};
const RUNNING = new Set(["running", "waiting", "preparing", "starting", "queued"]);
/** The thread chip's state per thread, read from each thread's own shell and never guessed. */
export function agendaThreadStates(shells: readonly ThreadStateShell[]): AgendaThreadStates {
  const states = new Map<string, AgendaThreadState>();
  for (const shell of shells) {
    const state: AgendaThreadState =
      shell.hasPendingApprovals || shell.hasPendingUserInput
        ? "waiting_on_you"
        : shell.remoteWorking || (shell.runtime !== null && RUNNING.has(shell.runtime.status))
          ? "running"
          : shell.archivedAt !== null || shell.settledOverride === "settled"
            ? "done"
            : "idle";
    states.set(threadKey(shell.environmentId, shell.id), state);
  }
  return states;
}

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
    promised: row.origin === "promised",
  };
  switch (row.kind as Kind) {
    case "decide": {
      const state = row.decisionState ?? "open";
      const available = row.available && row.threadId !== null;
      const source: readonly DecisionSource[] = row.decisionQuestions?.length
        ? row.decisionQuestions
        : [
            {
              id: row.id,
              text: row.text,
              state,
              options: (row.options ?? []).map((label) => ({ id: label, label })),
              answer: null,
            },
          ];
      const questions = source.map((question, index): AgendaQuestionView => {
        const picked = question.answer?.optionId ?? null;
        return {
          id: question.id,
          flowKey: `${row.key}#${question.id}`,
          number: index + 1,
          subject: lastQuestionSentence(question.text),
          state: question.state,
          answer: question.answer
            ? {
                optionId: picked,
                quote: question.answer.quote,
                elsewhere:
                  question.answer.quote !== null && question.answer.quote.threadId !== row.threadId,
              }
            : null,
          partial: question.state === "open" && question.answer !== null,
          answerable: available && question.state === "open",
          options: question.options.map((option) => ({
            id: option.id,
            label: option.label,
            ...(option.description !== undefined ? { description: option.description } : {}),
            recommendation: option.recommended
              ? {
                  percent: percentOf(option.recommended.certainty),
                  cells: Math.round((percentOf(option.recommended.certainty) ?? 0) / 20),
                }
              : null,
            mock: mockOf(row, option),
            picked: picked === option.id,
          })),
        };
      });
      const focus = questions.find((question) => question.state === "open") ?? questions[0]!;
      return {
        ...common,
        kind: "decide",
        subject: focus.subject,
        state,
        answerable: available && state === "open",
        questions,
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
        questionText: row.answer?.question ? (row.answer.questionText ?? null) : null,
      };
    default: {
      const stalledSince = row.stalledSince ?? null;
      const ownerThread: string | null = row.ownerThreadId ?? row.threadId;
      return {
        ...common,
        kind: "request",
        subject: row.text.trim(),
        owner: row.title,
        lastProgressAt: row.progressAt,
        state: row.state && row.state !== "done" ? row.state : null,
        eta: row.etaState ?? { at: null, status: "none", since: null, quote: null },
        blockedOn: row.blockedOn ?? null,
        priority: row.priority ?? null,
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
          ownerThread === null
            ? { state: "none", threadId: null, name: null, startable: true }
            : {
                state: states.get(threadKey(row.environmentId, ownerThread)) ?? "unknown",
                threadId: ownerThread,
                name: row.title ?? ownerThread,
                startable: false,
              },
      };
    }
  }
}

const newest = (a: AgendaRow, b: AgendaRow) =>
  b.at.localeCompare(a.at) || a.key.localeCompare(b.key);

export type AgendaSectionIdV3 = "needs" | "answers" | "follow" | "works" | "blocked";
const SECTION_OF = {
  needs_you: "needs",
  in_the_works: "works",
  blocked: "blocked",
  answers: "answers",
} as const;
const SECTION_ORDER: readonly AgendaSectionIdV3[] = [
  "needs",
  "answers",
  "follow",
  "works",
  "blocked",
];
/**
 * The server's section decides. LEGACY(request-tracking): a row without a
 * section, from a server that predates it, files by kind; delete the fallback
 * once every server sends sections.
 */
function sectionOf(row: AgendaRowV3): AgendaSectionIdV3 {
  const filed = filedBy(row);
  return (filed === "works" || filed === "blocked") && isFollowUp(row) ? "follow" : filed;
}
/** A request in the works or waiting whose estimate passed or whose line failed, was rejected or is unverified. */
function isFollowUp(row: AgendaRowV3) {
  return (
    row.kind === "request" &&
    (row.etaState?.status === "overdue" ||
      row.lines?.some(
        (line) =>
          line.status === "failing" || line.status === "rejected" || line.status === "unverified",
      ) === true)
  );
}
function filedBy(row: AgendaRowV3): AgendaSectionIdV3 {
  if (row.section) return SECTION_OF[row.section];
  if (row.kind === "decide" || row.kind === "act") return "needs";
  return row.kind === "answer" ? "answers" : "works";
}
/** The server's rank inside a section, lower first, then newest first, then id; the client sorts by nothing else. */
function compareRows(a: AgendaRowV3, b: AgendaRowV3) {
  return (
    (a.priority ?? Infinity) - (b.priority ?? Infinity) || newest(a, b) || a.id.localeCompare(b.id)
  );
}

export type AgendaSectionV3 = {
  readonly id: AgendaSectionIdV3;
  /** Rows held in this section, however many are loaded. */
  readonly total: number;
  readonly rows: readonly AgendaRowViewV3[];
  /** Rows still to load, the "n more" button. */
  readonly more: number;
};
export const agendaSectionLabelsV3 = {
  needs: msg("Needs you"),
  answers: msg("New answers"),
  follow: msg("Follow up"),
  works: msg("In progress"),
  blocked: msg("Waiting"),
};

export type AgendaListParams = {
  readonly rows: readonly AgendaRowV3[];
  readonly scope: AgendaScopeV3;
  readonly current: Chat;
  readonly shells: readonly ShellRef[];
  readonly now: number;
  readonly host?: string | null;
  readonly project?: { readonly environmentId: string; readonly projectId: string } | null;
  readonly query?: string | null;
  readonly threadStates?: AgendaThreadStates;
  readonly pageSize?: number;
  /** Rows loaded per section after "n more" presses. */
  readonly loaded?: Partial<Record<AgendaSectionIdV3, number>>;
  readonly assistantBacklog?: number;
  /** Review across sections, including rows beyond the loaded pages. */
  readonly reviewAll?: { readonly later: readonly string[]; readonly opened: string | null };
};

export function agendaListV3(params: AgendaListParams) {
  const { current, shells, now, host, query } = params;
  const scope = agendaEffectiveScope(params.scope, current);
  const needle = query?.trim().toLocaleLowerCase();
  const held = shown(params.rows).filter(
    (row) =>
      (!host || row.environmentId === host) &&
      (!params.project ||
        (row.environmentId === params.project.environmentId &&
          row.projectId === params.project.projectId)) &&
      (!needle ||
        [row.text, row.title, row.context, row.original, row.waitingFor, row.progress].some(
          (value) => value?.toLocaleLowerCase().includes(needle),
        )),
  );
  const counts = agendaScopeCounts(held, current, shells);
  const rows = agendaScopeRows(held, scope, current, shells);
  const filed: Record<AgendaSectionIdV3, AgendaRowV3[]> = {
    needs: [],
    answers: [],
    follow: [],
    works: [],
    blocked: [],
  };
  const later = new Set(params.reviewAll?.later);
  const orderedRows = rows.sort(
    (a, b) => Number(later.has(a.key)) - Number(later.has(b.key)) || compareRows(a, b),
  );
  for (const row of orderedRows) {
    const section = sectionOf(row);
    filed[
      params.reviewAll && section === "needs" && row.kind === "request" ? "works" : section
    ].push(row);
  }

  const states = params.threadStates ?? new Map();
  const section = (id: AgendaSectionIdV3, ordered: readonly AgendaRowV3[]): AgendaSectionV3 => {
    const limit = params.loaded?.[id] ?? params.pageSize ?? DEFAULT_PAGE;
    const page = ordered.slice(0, limit);
    return {
      id,
      total: ordered.length,
      rows: page.map((row) => viewOf(row, now, states)),
      more: ordered.length - page.length,
    };
  };
  const sections = SECTION_ORDER.map((id) => section(id, filed[id]));
  const reviewRows = (params.reviewAll ? orderedRows : filed.needs).filter((row) => row.available);
  const reviewKeys = reviewRows.map((row) => row.key);
  const selected = params.reviewAll?.opened;
  const opened = selected ? reviewRows.find((row) => row.key === selected) : null;
  const backlog = params.assistantBacklog ?? 0;
  return {
    scope,
    segments: agendaScopeSegments(current),
    counts,
    sections,
    review: {
      keys: reviewKeys,
      count: reviewKeys.length,
      opened: opened ? viewOf(opened, now, states) : null,
    },
    backlog: { count: backlog, shown: backlog > 0 },
  };
}

/** The review queue rotated to start at a row; a row not in the queue yields none. */
export function agendaReviewQueueV3(keys: readonly string[], start?: string) {
  if (start === undefined) return [...keys];
  const index = keys.indexOf(start);
  return index < 0 ? [] : [...keys.slice(index), ...keys.slice(0, index)];
}
