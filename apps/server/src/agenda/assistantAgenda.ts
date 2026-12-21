// The Agenda as the assistant's store holds it: what needs the user, what is in the works, what
// is blocked, and answers to his questions until he has seen them. Rows are built here from the
// store; the section and the order within it are decided here, so every client renders as given.
import {
  type AgendaAnsweredDecision,
  type AgendaAnsweredInput,
  type AgendaAnsweredPage,
  type AgendaAnswerDismissInput,
  type AgendaDoneInput,
  type AgendaDecisionQuestion,
  type AgendaItem,
  type AgendaLineStatus,
  AgendaAssistantDecisionOption,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

import { isoPlus } from "./assistantQueue.ts";

// The parent receives the whole assignment, including progress that was
// paraphrased or omitted in the final report. Older tasks without creator
// metadata require the exact quote. Human participation takes precedence.
const observedDelegateReport = (sql: SqlClient.SqlClient) => sql`(
        length(trim(COALESCE(e.quote,''))) > 0 AND json_extract(t.payload_json,'$.lineage.relationshipToParent') IS 'subagent'
        AND EXISTS (
          SELECT 1 FROM orchestration_v2_projection_subagents s
          WHERE s.child_thread_id=e.thread_id
            AND s.thread_id=json_extract(t.payload_json,'$.lineage.parentThreadId')
            AND s.origin='app_owned' AND s.status='completed' AND s.completed_at>=e.created_at
            AND s.completion_delivery_state='acknowledged'
            AND EXISTS (SELECT 1 FROM orchestration_v2_projection_runs observer
              WHERE observer.run_id=json_extract(s.payload_json,'$.completionDelivery.observedByRunId')
                AND observer.thread_id=s.thread_id)
            AND (e.kind='answer' OR json_extract(s.payload_json,'$.createdBy')='agent')
            AND (instr(json_extract(s.payload_json,'$.result'),e.quote)>0
              OR (e.kind='answer' AND json_extract(s.payload_json,'$.createdBy')='agent'))
        )
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_messages m
          WHERE m.thread_id=e.thread_id AND m.role='user' AND m.created_at<=e.created_at
            AND json_extract(m.payload_json,'$.createdBy')='user'
        )
      )`;

/** Pages a decision row carries at most. */
const MAX_VISUALS = 24;

/** A request whose lines did not move for this long shows as stalled ("hasn't moved for days"). */
const STALL_MS = 48 * 60 * 60 * 1000;

const decodeOptions = Schema.decodeUnknownResult(
  Schema.fromJsonString(Schema.Array(AgendaAssistantDecisionOption)),
);

type Section = NonNullable<AgendaItem["section"]>;

/** Rows every Agenda item carries that the assistant's rows leave empty. */
const blank = {
  options: null,
  url: null,
  step: null,
  visuals: [],
  jobState: null,
  exitCode: null,
  deliveryFailures: null,
  sourceRevision: null,
  original: null,
  requestId: null,
  context: null,
  progress: null,
} as const;

const quoteOf = (
  threadId: string,
  messageId: string | null,
  start: number | null,
  end: number | null,
) =>
  messageId === null
    ? null
    : {
        threadId: ThreadId.make(threadId),
        messageId: MessageId.make(messageId),
        start: start ?? 0,
        end: end ?? start ?? 0,
      };

/** `<messageId>:<start>-<end>`, as the shadow evidence keeps a statement's span. */
const spanOf = (ref: string) => {
  const match = /^(.*):(\d+)-(\d+)$/.exec(ref);
  return match === null
    ? null
    : { messageId: match[1]!, start: Number(match[2]), end: Number(match[3]) };
};

/**
 * Which section an item sits in. Blocked on the user is something he has to do, so it is
 * "Needs you" (his decision, 17 Dec).
 */
function sectionOf(item: {
  readonly kind: AgendaItem["kind"];
  readonly state?: AgendaItem["state"];
  readonly blockedOn?: AgendaItem["blockedOn"];
}): Section {
  if (item.kind === "answer") return "answers";
  if (item.kind === "decide" || item.kind === "act") return "needs_you";
  if (item.state === "needs_user") return "needs_you";
  if (item.state === "blocked") return item.blockedOn?.kind === "user" ? "needs_you" : "blocked";
  return "in_the_works";
}

/**
 * Order within a section, lower first; equal priorities go newest first by `at`. A row's priority
 * depends on that row alone, so one row's change never re-sends the others. Needs you: decisions,
 * then steps, then requests. Requests: overdue first, then how often he asked.
 */
function priorityOf(item: AgendaItem): number {
  const kind = item.kind === "decide" ? 0 : item.kind === "act" ? 1 : 2;
  const overdue = item.etaState?.status === "overdue" ? 0 : 1;
  const asks = Math.min(item.asks?.length ?? 0, 99_999);
  return kind * 1e8 + overdue * 1e6 + (99_999 - asks);
}

function rank(items: ReadonlyArray<AgendaItem>): AgendaItem[] {
  return items
    .map((item) => ({
      ...item,
      section: sectionOf(item),
      priority: item.kind === "answer" ? 1.5e8 : priorityOf(item),
    }))
    .sort(
      (a, b) =>
        (a.priority ?? 0) - (b.priority ?? 0) ||
        b.at.localeCompare(a.at) ||
        a.id.localeCompare(b.id),
    );
}

/**
 * Every Agenda row of the assistant's store, ranked. The subscriber sends on only the rows whose
 * value changed.
 */
export const assistantAgendaRows = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  now: string,
) {
  const items = yield* sql<{
    readonly id: string;
    readonly threadId: string;
    readonly projectId: string | null;
    readonly title: string | null;
    readonly sourceMessageId: string | null;
    readonly createdAt: string;
    readonly lastAskAt: string | null;
    readonly linesMovedAt: string | null;
    readonly reopened: number;
    readonly waitUntil: string | null;
    readonly waitingOn: string | null;
    readonly workState: string | null;
    readonly blockedKind: string | null;
    readonly blockedRef: string | null;
    readonly blockedLabel: string | null;
    readonly blockedMessageId: string | null;
    readonly blockedStart: number | null;
    readonly blockedEnd: number | null;
    readonly ownerThreadId: string | null;
    readonly etaAt: string | null;
    readonly etaStatus: string;
    readonly etaSince: string | null;
    readonly etaMessageId: string | null;
    readonly etaStart: number | null;
    readonly etaEnd: number | null;
    readonly origin: string;
  }>`
    SELECT s.item_id AS id, s.origin, s.thread_id AS "threadId", t.project_id AS "projectId", t.title,
      s.source_message_id AS "sourceMessageId", s.created_at AS "createdAt", s.last_ask_at AS "lastAskAt",
      s.lines_moved_at AS "linesMovedAt", s.reopened_count AS reopened, s.wait_until AS "waitUntil",
      s.waiting_on AS "waitingOn", s.work_state AS "workState", s.blocked_on_kind AS "blockedKind",
      s.blocked_on_ref AS "blockedRef", s.blocked_on_label AS "blockedLabel",
      s.blocked_on_message_id AS "blockedMessageId", s.blocked_on_start AS "blockedStart",
      s.blocked_on_end AS "blockedEnd", s.owner_thread_id AS "ownerThreadId", s.eta_at AS "etaAt",
      s.eta_status AS "etaStatus", s.eta_since AS "etaSince", s.eta_message_id AS "etaMessageId",
      s.eta_start AS "etaStart", s.eta_end AS "etaEnd"
    FROM agenda_assistant_shadow_items s
    JOIN orchestration_v2_projection_threads t ON t.thread_id=s.thread_id
      AND t.deleted_at IS NULL AND t.archived_at IS NULL
    WHERE s.state='open'
    ORDER BY s.created_at, s.item_id`;
  const itemIds = items.map((item) => item.id);
  const lines =
    itemIds.length === 0
      ? []
      : yield* sql<{
          readonly itemId: string;
          readonly lineId: number;
          readonly quote: string;
          readonly status: string;
          readonly statusAt: string;
          readonly threadId: string | null;
          readonly messageId: string | null;
          readonly start: number | null;
          readonly end: number | null;
        }>`
          SELECT item_id AS "itemId", line_id AS "lineId", quote, status, status_at AS "statusAt",
            source_thread_id AS "threadId", source_message_id AS "messageId", start_offset AS start,
            end_offset AS "end"
          FROM agenda_assistant_shadow_lines WHERE item_id IN ${sql.in(itemIds)}
          ORDER BY item_id, line_id`;
  const evidence =
    itemIds.length === 0
      ? []
      : yield* sql<{
          readonly itemId: string;
          readonly lineId: number;
          readonly kind: string;
          readonly ref: string;
          readonly at: string;
          readonly resolved: string | null;
        }>`
          SELECT item_id AS "itemId", line_id AS "lineId", kind, ref, at, resolved
          FROM agenda_assistant_shadow_evidence WHERE item_id IN ${sql.in(itemIds)}
          ORDER BY evidence_id`;
  const asks =
    itemIds.length === 0
      ? []
      : yield* sql<{
          readonly itemId: string;
          readonly threadId: string;
          readonly messageId: string;
          readonly start: number;
          readonly end: number | null;
          readonly at: string;
        }>`
          SELECT a.item_id AS "itemId", a.thread_id AS "threadId", a.message_id AS "messageId",
            a.start_offset AS start, COALESCE(a.end_offset, (SELECT l.end_offset FROM agenda_assistant_shadow_lines l
              WHERE l.item_id=a.item_id AND l.source_message_id=a.message_id
                AND l.start_offset=a.start_offset LIMIT 1)) AS "end", a.at
          FROM agenda_assistant_shadow_asks a WHERE a.item_id IN ${sql.in(itemIds)}
          ORDER BY a.at, a.message_id`;

  const rows: AgendaItem[] = [];
  for (const item of items) {
    const itemLines = lines.filter((line) => line.itemId === item.id);
    const itemAsks = asks.filter((ask) => ask.itemId === item.id);
    const localAsk =
      item.origin === "promise"
        ? itemAsks.find(
            (ask) =>
              ask.threadId === item.threadId &&
              itemLines.some((line) => line.messageId === ask.messageId),
          )
        : undefined;
    const source = localAsk?.messageId ?? item.sourceMessageId;
    const state =
      item.workState === "needs_user" ||
      item.workState === "in_progress" ||
      item.workState === "blocked"
        ? item.workState
        : undefined;
    const blockedOn =
      state === "blocked" && item.blockedKind !== null
        ? {
            kind: item.blockedKind as "user" | "session" | "external" | "job",
            ref: item.blockedRef,
            label: item.blockedLabel ?? item.blockedKind,
            quote: quoteOf(
              item.ownerThreadId ?? item.threadId,
              item.blockedMessageId,
              item.blockedStart,
              item.blockedEnd,
            ),
          }
        : undefined;
    const moved = item.linesMovedAt ?? item.lastAskAt ?? item.createdAt;
    const expired = item.etaAt !== null && item.etaAt <= now;
    const since = expired ? item.etaAt : item.etaSince;
    const etaStatus = since !== null ? "overdue" : item.etaStatus;
    rows.push({
      ...blank,
      id: item.id,
      kind: "request",
      text: itemLines.find((line) => line.messageId === source)?.quote ?? itemLines[0]?.quote ?? "",
      at: item.lastAskAt ?? item.createdAt,
      threadId: ThreadId.make(item.threadId),
      projectId: item.projectId === null ? null : ProjectId.make(item.projectId),
      title: item.title,
      requestState: "open",
      progressAt: item.linesMovedAt,
      waitUntil: item.waitUntil,
      requestThreadId: ThreadId.make(item.threadId),
      messageId: source === null ? null : MessageId.make(source),
      waitingFor: item.waitingOn,
      asks: itemAsks.map((ask) => ({
        at: ask.at,
        quote: quoteOf(ask.threadId, ask.messageId, ask.start, ask.end)!,
      })),
      lines: itemLines.map((line) => ({
        id: line.lineId,
        quote: line.quote,
        status: line.status as AgendaLineStatus,
        statusAt: line.statusAt,
        source: quoteOf(line.threadId ?? item.threadId, line.messageId, line.start, line.end),
        evidence: evidence
          .filter((entry) => entry.itemId === item.id && entry.lineId === line.lineId)
          .map((entry) => {
            const span = entry.kind === "statement" ? spanOf(entry.ref) : null;
            return {
              kind: entry.kind as "check" | "receipt" | "statement",
              text: entry.resolved ?? entry.ref,
              at: entry.at,
              source:
                span === null
                  ? null
                  : quoteOf(
                      item.ownerThreadId ?? item.threadId,
                      span.messageId,
                      span.start,
                      span.end,
                    ),
            };
          }),
      })),
      stalledSince: moved <= isoPlus(now, -STALL_MS) ? moved : null,
      reopened: item.reopened,
      origin: item.origin === "promise" && itemAsks.length === 0 ? "promised" : "asked",
      ...(state === undefined ? {} : { state }),
      ...(blockedOn === undefined ? {} : { blockedOn }),
      ...(item.ownerThreadId === null ? {} : { ownerThreadId: ThreadId.make(item.ownerThreadId) }),
      etaState: {
        at: expired ? null : item.etaAt,
        status: etaStatus as "stated" | "overdue" | "asked" | "none",
        since,
        quote: quoteOf(
          item.ownerThreadId ?? item.threadId,
          item.etaMessageId,
          item.etaStart,
          item.etaEnd,
        ),
      },
    });
  }

  // Answers to his questions, and findings, he has not seen yet.
  const answers = yield* sql<{
    readonly id: string;
    readonly threadId: string;
    readonly projectId: string | null;
    readonly title: string | null;
    readonly messageId: string | null;
    readonly start: number | null;
    readonly end: number | null;
    readonly quote: string | null;
    readonly questionMessageId: string | null;
    readonly questionStart: number | null;
    readonly questionEnd: number | null;
    readonly questionQuote: string | null;
    readonly createdAt: string;
  }>`
    SELECT e.entry_id AS id, e.thread_id AS "threadId", t.project_id AS "projectId", t.title,
      e.message_id AS "messageId", e.start_offset AS start, e.end_offset AS "end", e.quote,
      e.question_message_id AS "questionMessageId", e.question_start AS "questionStart",
      e.question_end AS "questionEnd", e.question_quote AS "questionQuote", e.created_at AS "createdAt"
    FROM agenda_assistant_shadow_entries e
    JOIN orchestration_v2_projection_threads t ON t.thread_id=e.thread_id
      AND t.deleted_at IS NULL AND t.archived_at IS NULL
    WHERE e.kind='answer' AND e.decision_state='open'
      AND e.created_at > COALESCE(json_extract(t.payload_json,'$.lastVisitedAt'),'')
      AND NOT (e.question_message_id IS NULL AND ${observedDelegateReport(sql)})
    ORDER BY e.created_at, e.entry_id`;
  for (const entry of answers) {
    const message = quoteOf(entry.threadId, entry.messageId, entry.start, entry.end);
    // A finding answers none of his questions: its row has no question.
    const question = quoteOf(
      entry.threadId,
      entry.questionMessageId,
      entry.questionStart ?? 0,
      entry.questionEnd ?? 0,
    );
    rows.push({
      ...blank,
      id: entry.id,
      kind: "answer",
      text: entry.quote ?? "",
      at: entry.createdAt,
      threadId: ThreadId.make(entry.threadId),
      projectId: entry.projectId === null ? null : ProjectId.make(entry.projectId),
      title: entry.title,
      requestState: null,
      progressAt: null,
      waitUntil: null,
      requestThreadId: null,
      messageId: entry.messageId === null ? null : MessageId.make(entry.messageId),
      waitingFor: null,
      ...(message === null
        ? {}
        : {
            answer: {
              message,
              question,
              questionText: question === null ? null : entry.questionQuote || null,
            },
          }),
    });
  }

  // Decisions and steps open on the user: one row per deciding message, every question in it.
  const decisions = yield* decisionsOf(
    sql,
    sql`e.message_id IN (SELECT o.message_id FROM agenda_assistant_shadow_entries o
      WHERE o.kind IN ('decide','act') AND o.decision_state='open')`,
    true,
  );
  for (const decision of decisions) {
    const open = decision.questions.filter((question) => question.state === "open");
    if (open.length === 0) continue;
    rows.push({
      ...blank,
      id: decision.id,
      kind: decision.kind,
      text: open[0]!.text,
      at: decision.askedAt,
      threadId: decision.threadId,
      projectId: decision.projectId,
      title: decision.title,
      requestState: null,
      progressAt: null,
      waitUntil: null,
      requestThreadId: null,
      messageId: MessageId.make(decision.messageId),
      context: decision.context,
      waitingFor: null,
      decisionState: "open",
      visuals: decision.visuals,
      ...(Object.keys(decision.mocks).length === 0 ? {} : { decisionMocks: decision.mocks }),
      decisionQuestions: decision.questions,
    });
  }
  return rank(rows);
});

/** The Agenda row id of a deciding message, which holds all its questions. */
const decisionRowId = (messageId: string) => `shadow:${messageId}`;

type Decision = Omit<AgendaAnsweredDecision, "at"> & {
  readonly messageId: string;
  readonly context: string | null;
  readonly answeredAt: string | null;
  /** Per option id (unique across the message): the mock stored for it. */
  readonly mocks: NonNullable<AgendaItem["decisionMocks"]>;
  /** The pages the run of the message showed, in run order. */
  readonly visuals: AgendaItem["visuals"];
};

/** The deciding messages the condition picks, each with its questions in message order. */
const decisionsOf = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  where: Statement.Fragment,
  splitActions = false,
) {
  const entries = yield* sql<{
    readonly id: string;
    readonly kind: string;
    readonly threadId: string;
    readonly projectId: string | null;
    readonly title: string | null;
    readonly messageId: string;
    readonly start: number | null;
    readonly end: number | null;
    readonly quote: string | null;
    readonly summary: string | null;
    readonly context: string | null;
    readonly optionsJson: string | null;
    readonly state: string;
    readonly createdAt: string;
    readonly answerMessageId: string | null;
    readonly answerOptionId: string | null;
    readonly answerStart: number | null;
    readonly answerEnd: number | null;
    readonly answerThreadId: string;
    readonly answeredAt: string | null;
    readonly answerAt: string | null;
  }>`
    SELECT e.entry_id AS id, e.kind, e.thread_id AS "threadId", t.project_id AS "projectId", t.title,
      e.message_id AS "messageId", e.start_offset AS start, e.end_offset AS "end", e.quote,
      e.summary, e.context,
      e.options_json AS "optionsJson", e.decision_state AS state, e.created_at AS "createdAt",
      e.answer_message_id AS "answerMessageId", e.answer_option_id AS "answerOptionId",
      e.answer_start AS "answerStart", e.answer_end AS "answerEnd",
      COALESCE(e.answer_thread_id, e.thread_id) AS "answerThreadId",
      CASE WHEN e.decision_state IN ('answered','acted')
        THEN COALESCE(m.created_at, e.ended_at) END AS "answeredAt",
      CASE WHEN e.answer_message_id IS NOT NULL OR e.decision_state IN ('answered','acted')
        THEN COALESCE(m.created_at, e.ended_at) END AS "answerAt"
    FROM agenda_assistant_shadow_entries e
    JOIN orchestration_v2_projection_threads t ON t.thread_id=e.thread_id
      AND t.deleted_at IS NULL AND t.archived_at IS NULL
    LEFT JOIN orchestration_v2_projection_messages m
      ON m.thread_id=COALESCE(e.answer_thread_id, e.thread_id) AND m.message_id=e.answer_message_id
    WHERE e.kind IN ('decide','act') AND e.message_id IS NOT NULL AND ${where}
      AND NOT (e.kind='decide' AND e.decision_state='open' AND e.about_item_id IS NULL
        AND e.summary IS NULL AND e.context IS NULL AND e.options_json IS NULL
        AND ${observedDelegateReport(sql)})
    ORDER BY e.message_id, e.start_offset`;
  const entryIds = entries.map((entry) => entry.id);
  const messageIds = [...new Set(entries.map((entry) => entry.messageId))];
  const mockRows =
    entryIds.length === 0
      ? []
      : yield* sql<{
          readonly entryId: string;
          readonly optionId: string;
          readonly attachmentId: string | null;
          readonly title: string | null;
          readonly bytes: number | null;
          readonly height: number | null;
          readonly thumbnailAttachmentId: string | null;
          readonly missing: string | null;
          readonly reason: string | null;
        }>`
          SELECT entry_id AS "entryId", option_id AS "optionId", attachment_id AS "attachmentId", title,
            bytes, height, thumbnail_attachment_id AS "thumbnailAttachmentId", missing, reason
          FROM agenda_decision_mocks WHERE entry_id IN ${sql.in(entryIds)}
          ORDER BY entry_id, option_id`;
  // The pages the run of a decision's message showed, in run order: what a client shows for an
  // option that links no page of its own.
  const pageRows =
    messageIds.length === 0
      ? []
      : yield* sql<{
          readonly messageId: string;
          readonly attachmentId: string;
          readonly title: string;
          readonly height: number;
        }>`
          SELECT DISTINCT m.message_id AS "messageId", v.attachment_id AS "attachmentId",
            COALESCE(v.title,'') AS title, COALESCE(v.height,0) AS height, v.ordinal AS ordinal
          FROM orchestration_v2_projection_messages m
          JOIN agenda_visual_events v
            ON v.thread_id=m.thread_id AND v.run_id=m.run_id AND v.attachment_id IS NOT NULL
          WHERE m.message_id IN ${sql.in(messageIds)}
          ORDER BY m.message_id, v.ordinal`;
  const messageOfEntry = new Map(entries.map((entry) => [entry.id, entry.messageId]));
  const mocksOf = (messageId: string): Decision["mocks"] =>
    Object.fromEntries(
      mockRows
        .filter((mock) => messageOfEntry.get(mock.entryId) === messageId)
        .map((mock) => [
          mock.optionId,
          mock.missing !== null && mock.reason !== null
            ? { missing: mock.missing, reason: mock.reason }
            : {
                attachmentId: mock.attachmentId ?? "",
                title: mock.title ?? "",
                bytes: mock.bytes ?? 0,
                ...(mock.height === null ? {} : { height: mock.height }),
                ...(mock.thumbnailAttachmentId === null
                  ? {}
                  : { thumbnailAttachmentId: mock.thumbnailAttachmentId }),
              },
        ]),
    );
  const visualsOf = (messageId: string): Decision["visuals"] =>
    pageRows
      .filter((page) => page.messageId === messageId)
      .slice(0, MAX_VISUALS)
      .map(({ attachmentId, title, height }) => ({ attachmentId, title, height }));
  const byMessage = new Map<string, Decision>();
  for (const entry of entries) {
    const decoded = entry.optionsJson === null ? null : decodeOptions(entry.optionsJson);
    const options = decoded !== null && Result.isSuccess(decoded) ? decoded.success : [];
    const question: AgendaDecisionQuestion = {
      id: entry.id,
      text: entry.summary ?? entry.quote ?? "",
      quote: quoteOf(entry.threadId, entry.messageId, entry.start, entry.end)!,
      state:
        (["open", "answered", "acted", "ended"] as const).find((s) => s === entry.state) ?? "ended",
      options: options.map((option) => ({
        id: option.id,
        label: option.label,
        ...(option.description === undefined ? {} : { description: option.description }),
        ...(option.recommended === undefined ? {} : { recommended: option.recommended }),
        ...(option.href === undefined
          ? {}
          : {
              mock: {
                href: option.href,
                quote: quoteOf(entry.threadId, entry.messageId, option.start, option.end)!,
              },
            }),
      })),
      answer:
        entry.answerAt === null
          ? null
          : {
              optionId: entry.answerOptionId,
              quote:
                entry.answerStart === null
                  ? null
                  : quoteOf(
                      entry.answerThreadId,
                      entry.answerMessageId,
                      entry.answerStart,
                      entry.answerEnd,
                    ),
              at: entry.answerAt,
            },
    };
    const action = splitActions && entry.kind === "act";
    const group = action ? `act:${entry.id}` : decisionRowId(entry.messageId);
    const known = byMessage.get(group);
    if (known === undefined) {
      byMessage.set(group, {
        id: group,
        kind: entry.kind === "act" ? "act" : "decide",
        threadId: ThreadId.make(entry.threadId),
        projectId: entry.projectId === null ? null : ProjectId.make(entry.projectId),
        title: entry.title,
        messageId: entry.messageId,
        context: entry.context,
        askedAt: entry.createdAt,
        answeredAt: entry.answeredAt,
        mocks: mocksOf(entry.messageId),
        visuals: visualsOf(entry.messageId),
        questions: [question],
      });
      continue;
    }
    byMessage.set(group, {
      ...known,
      context: known.context ?? entry.context,
      askedAt: entry.createdAt < known.askedAt ? entry.createdAt : known.askedAt,
      answeredAt:
        entry.answeredAt !== null &&
        (known.answeredAt === null || entry.answeredAt > known.answeredAt)
          ? entry.answeredAt
          : known.answeredAt,
      questions: [...known.questions, question],
    });
  }
  return [...byMessage.values()];
});

/**
 * Only the user can undo a manual completion. A step confirmed by a reply stays closed.
 */
export const setActionDone = Effect.fn("AgendaAssistant.setActionDone")(function* (
  sql: SqlClient.SqlClient,
  input: AgendaDoneInput,
  at: string,
) {
  const changed = input.done
    ? yield* sql`UPDATE agenda_assistant_shadow_entries
        SET decision_state='acted',ended_at=${at},end_reason='manual'
        WHERE entry_id=${input.id} AND kind='act' AND decision_state='open' RETURNING entry_id`
    : yield* sql`UPDATE agenda_assistant_shadow_entries
        SET decision_state='open',ended_at=NULL,end_reason=NULL
        WHERE entry_id=${input.id} AND kind='act' AND decision_state='acted'
          AND end_reason='manual' AND answer_message_id IS NULL RETURNING entry_id`;
  return { updated: changed.length > 0 };
});

/**
 * Ends an open answer row as dismissed, or brings back one he dismissed; a row that ended any
 * other way stays ended. Says whether a row changed.
 */
export const dismissAnswer = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  input: AgendaAnswerDismissInput,
  at: string,
) {
  const changed = input.dismissed
    ? yield* sql`UPDATE agenda_assistant_shadow_entries
        SET decision_state='ended',ended_at=${at},end_reason='dismissed'
        WHERE entry_id=${input.id} AND kind='answer' AND decision_state='open' RETURNING entry_id`
    : yield* sql`UPDATE agenda_assistant_shadow_entries
        SET decision_state='open',ended_at=NULL,end_reason=NULL
        WHERE entry_id=${input.id} AND kind='answer' AND end_reason='dismissed' RETURNING entry_id`;
  return { updated: changed.length > 0 };
});

/**
 * The deciding messages with an answered question, newest answer first. A page reads the
 * messages answered before the cursor; ties on the same instant go by row id.
 */
export const answeredDecisions = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  input: AgendaAnsweredInput,
) {
  const limit = input.limit ?? 50;
  const before = input.before;
  const page = yield* sql<{ readonly messageId: string; readonly at: string }>`
    SELECT e.message_id AS "messageId", max(COALESCE(m.created_at, e.ended_at)) AS at
    FROM agenda_assistant_shadow_entries e
    JOIN orchestration_v2_projection_threads t ON t.thread_id=e.thread_id
      AND t.deleted_at IS NULL AND t.archived_at IS NULL
    LEFT JOIN orchestration_v2_projection_messages m
      ON m.thread_id=COALESCE(e.answer_thread_id, e.thread_id) AND m.message_id=e.answer_message_id
    WHERE e.kind IN ('decide','act') AND e.decision_state IN ('answered','acted')
      AND e.message_id IS NOT NULL
    GROUP BY e.message_id
    ${
      before === undefined
        ? sql``
        : sql`HAVING at < ${before.at}
            OR (at = ${before.at} AND e.message_id < ${before.id.slice("shadow:".length)})`
    }
    ORDER BY at DESC, e.message_id DESC
    LIMIT ${limit + 1}`;
  const shown = page.slice(0, limit);
  const decisions =
    shown.length === 0
      ? []
      : yield* decisionsOf(sql, sql`e.message_id IN ${sql.in(shown.map((row) => row.messageId))}`);
  const byMessage = new Map(decisions.map((decision) => [decision.messageId, decision]));
  const items = shown.flatMap((row): AgendaAnsweredDecision[] => {
    const decision = byMessage.get(row.messageId);
    if (decision === undefined) return [];
    const {
      messageId: _messageId,
      answeredAt: _answeredAt,
      mocks: _mocks,
      visuals: _visuals,
      ...rest
    } = decision;
    return [{ ...rest, at: row.at }];
  });
  const last = shown.at(-1);
  return {
    items,
    next:
      page.length > limit && last !== undefined
        ? { at: last.at, id: decisionRowId(last.messageId) }
        : null,
  } satisfies AgendaAnsweredPage;
});
