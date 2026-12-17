// The Agenda as the assistant's store holds it: what needs the user, what is in the works, what
// is blocked, and answers to his questions until he has seen them. Rows are built here from the
// store; the section and the order within it are decided here, so every client renders as given.
import {
  type AgendaItem,
  AgendaAssistantDecisionOption,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { isoPlus } from "./assistantQueue.ts";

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
export function sectionOf(item: {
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
export function priorityOf(item: AgendaItem): number {
  const kind = item.kind === "decide" ? 0 : item.kind === "act" ? 1 : 2;
  const overdue = item.etaState?.status === "overdue" ? 0 : 1;
  const asks = Math.min(item.asks?.length ?? 0, 99_999);
  return kind * 1e8 + overdue * 1e6 + (99_999 - asks);
}

export function rank(items: ReadonlyArray<AgendaItem>): AgendaItem[] {
  return items
    .map((item) => ({
      ...item,
      section: sectionOf(item),
      priority: item.kind === "answer" ? 0 : priorityOf(item),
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
  }>`
    SELECT s.item_id AS id, s.thread_id AS "threadId", t.project_id AS "projectId", t.title,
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
            a.start_offset AS start, (SELECT l.end_offset FROM agenda_assistant_shadow_lines l
              WHERE l.item_id=a.item_id AND l.source_message_id=a.message_id
                AND l.start_offset=a.start_offset LIMIT 1) AS "end", a.at
          FROM agenda_assistant_shadow_asks a WHERE a.item_id IN ${sql.in(itemIds)}
          ORDER BY a.at, a.message_id`;

  const rows: AgendaItem[] = [];
  for (const item of items) {
    const itemLines = lines.filter((line) => line.itemId === item.id);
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
    const etaStatus =
      item.etaStatus === "stated" && item.etaAt !== null && item.etaAt <= now
        ? "overdue"
        : item.etaStatus;
    rows.push({
      ...blank,
      id: item.id,
      kind: "request",
      text: itemLines[0]?.quote ?? "",
      at: item.lastAskAt ?? item.createdAt,
      threadId: ThreadId.make(item.threadId),
      projectId: item.projectId === null ? null : ProjectId.make(item.projectId),
      title: item.title,
      requestState: "open",
      progressAt: item.linesMovedAt,
      waitUntil: item.waitUntil,
      requestThreadId: ThreadId.make(item.threadId),
      messageId: item.sourceMessageId === null ? null : MessageId.make(item.sourceMessageId),
      waitingFor: item.waitingOn,
      asks: asks
        .filter((ask) => ask.itemId === item.id)
        .map((ask) => ({
          at: ask.at,
          quote: quoteOf(ask.threadId, ask.messageId, ask.start, ask.end)!,
        })),
      lines: itemLines.map((line) => ({
        id: line.lineId,
        quote: line.quote,
        status: line.status as "open" | "claimed" | "met" | "rejected" | "waived",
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
      ...(state === undefined ? {} : { state }),
      ...(blockedOn === undefined ? {} : { blockedOn }),
      ...(item.ownerThreadId === null ? {} : { ownerThreadId: ThreadId.make(item.ownerThreadId) }),
      etaState: {
        at: item.etaAt,
        status: etaStatus as "stated" | "overdue" | "asked" | "none",
        since: etaStatus === "overdue" ? (item.etaSince ?? item.etaAt) : null,
        quote: quoteOf(
          item.ownerThreadId ?? item.threadId,
          item.etaMessageId,
          item.etaStart,
          item.etaEnd,
        ),
      },
    });
  }

  // Decisions and steps open on the user, and answers to his questions he has not seen yet.
  const entries = yield* sql<{
    readonly id: string;
    readonly kind: string;
    readonly threadId: string;
    readonly projectId: string | null;
    readonly title: string | null;
    readonly messageId: string | null;
    readonly start: number | null;
    readonly end: number | null;
    readonly quote: string | null;
    readonly optionsJson: string | null;
    readonly questionMessageId: string | null;
    readonly createdAt: string;
  }>`
    SELECT e.entry_id AS id, e.kind, e.thread_id AS "threadId", t.project_id AS "projectId", t.title,
      e.message_id AS "messageId", e.start_offset AS start, e.end_offset AS "end", e.quote,
      e.options_json AS "optionsJson", e.question_message_id AS "questionMessageId",
      e.created_at AS "createdAt"
    FROM agenda_assistant_shadow_entries e
    JOIN orchestration_v2_projection_threads t ON t.thread_id=e.thread_id
      AND t.deleted_at IS NULL AND t.archived_at IS NULL
    WHERE e.decision_state='open'
      AND (e.kind!='answer' OR e.created_at > COALESCE(json_extract(t.payload_json,'$.lastVisitedAt'),''))
    ORDER BY e.created_at, e.entry_id`;
  const decisionIds = entries.filter((entry) => entry.kind !== "answer").map((entry) => entry.id);
  const mocks =
    decisionIds.length === 0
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
          FROM agenda_decision_mocks WHERE entry_id IN ${sql.in(decisionIds)}
          ORDER BY entry_id, option_id`;
  // The pages the run of a decision's message showed, in run order: what a client shows for an
  // option that links no page of its own.
  const pages =
    decisionIds.length === 0
      ? []
      : yield* sql<{
          readonly entryId: string;
          readonly attachmentId: string;
          readonly title: string;
          readonly height: number;
        }>`
          SELECT e.entry_id AS "entryId", v.attachment_id AS "attachmentId",
            COALESCE(v.title,'') AS title, COALESCE(v.height,0) AS height
          FROM agenda_assistant_shadow_entries e
          JOIN orchestration_v2_projection_messages m
            ON m.thread_id=e.thread_id AND m.message_id=e.message_id
          JOIN agenda_visual_events v
            ON v.thread_id=m.thread_id AND v.run_id=m.run_id AND v.attachment_id IS NOT NULL
          WHERE e.entry_id IN ${sql.in(decisionIds)}
          ORDER BY e.entry_id, v.ordinal`;
  for (const entry of entries) {
    const base = {
      ...blank,
      id: entry.id,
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
    };
    if (entry.kind === "answer") {
      const message = quoteOf(entry.threadId, entry.messageId, entry.start, entry.end);
      const question = quoteOf(entry.threadId, entry.questionMessageId, 0, 0);
      rows.push({
        ...base,
        kind: "answer",
        ...(message === null || question === null ? {} : { answer: { message, question } }),
      });
      continue;
    }
    const decoded = entry.optionsJson === null ? null : decodeOptions(entry.optionsJson);
    const options = decoded !== null && Result.isSuccess(decoded) ? decoded.success : [];
    const entryMocks = mocks.filter((mock) => mock.entryId === entry.id);
    const visuals = pages
      .filter((page) => page.entryId === entry.id)
      .slice(0, MAX_VISUALS)
      .map(({ attachmentId, title, height }) => ({ attachmentId, title, height }));
    rows.push({
      ...base,
      visuals,
      kind: entry.kind === "act" ? "act" : "decide",
      decisionState: "open",
      ...(entryMocks.length === 0
        ? {}
        : {
            decisionMocks: Object.fromEntries(
              entryMocks.map((mock) => [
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
            ),
          }),
      decisionOptions: options.map((option) => ({
        id: option.id,
        label: option.label,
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
    });
  }
  return rank(rows);
});
