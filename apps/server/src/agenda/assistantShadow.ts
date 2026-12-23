// Phase 1: the assistant's result written into shadow tables of the request store's shape, read by
// nothing the user sees. The store holds only what the assistant itself read in messages.
import {
  AgendaAssistantDecisionOption,
  type AgendaAssistantInput,
  type AgendaAssistantResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { DUPLICATE_QUOTE_MIN_LENGTH } from "./Schema.ts";

export interface ShadowContext {
  readonly threadId: string;
  readonly at: string;
  readonly by: string;
  readonly input: AgendaAssistantInput;
  readonly result: AgendaAssistantResult;
}

const encodeOptions = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(AgendaAssistantDecisionOption)),
);

const shadowId = (messageId: string, start: number) => `shadow:${messageId}:${start}`;

/** Writes one applied result. Runs inside the transaction that moves the thread's offset. */
export const applyShadow = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  { threadId, at, by, input, result }: ShadowContext,
) {
  const textOf = new Map(
    input.messages.map((message) => [input.labels[message.id] ?? message.id, message.text]),
  );
  const cut = (messageId: string, start: number, end: number) =>
    (textOf.get(messageId) ?? "").slice(start, end);

  /** Results name items by the ids the input carried, which all come from this store. */
  const known = Effect.fnUntraced(function* (itemId: string) {
    const rows = yield* sql<{ readonly n: number }>`
      SELECT count(*) AS n FROM agenda_assistant_shadow_items WHERE item_id=${itemId}`;
    return (rows[0]?.n ?? 0) > 0;
  });

  // A copied message in another thread carries the same words at the same offsets. A long
  // identical quote at identical offsets on an open item is that copy, not a second ask:
  // the item that owns the source message stays the owner, by source locality.
  const ownerOf = Effect.fnUntraced(function* (quote: string, start: number, end: number) {
    if (quote.length < DUPLICATE_QUOTE_MIN_LENGTH) return undefined;
    const rows = yield* sql<{ readonly itemId: string }>`
      SELECT l.item_id AS "itemId" FROM agenda_assistant_shadow_lines l
      JOIN agenda_assistant_shadow_items s ON s.item_id=l.item_id
      WHERE l.quote=${quote} AND l.start_offset=${start} AND l.end_offset=${end} AND s.state='open'
      ORDER BY s.created_at,l.item_id LIMIT 1`;
    return rows[0]?.itemId;
  });

  const addLines = Effect.fnUntraced(function* (
    itemId: string,
    messageId: string,
    lines: ReadonlyArray<{ readonly start: number; readonly end: number }>,
  ) {
    const last = yield* sql<{ readonly n: number | null }>`
      SELECT max(line_id) AS n FROM agenda_assistant_shadow_lines WHERE item_id=${itemId}`;
    let next = (last[0]?.n ?? 0) + 1;
    for (const line of lines) {
      const quote = cut(messageId, line.start, line.end);
      yield* sql`INSERT INTO agenda_assistant_shadow_lines(item_id,line_id,quote,source_thread_id,source_message_id,
          start_offset,end_offset,status,status_at,status_by)
        SELECT ${itemId},${next},${quote},${threadId},${messageId},${line.start},${line.end},
          'open',${at},${by}
        WHERE NOT EXISTS (SELECT 1 FROM agenda_assistant_shadow_lines
          WHERE item_id=${itemId} AND source_message_id=${messageId} AND start_offset=${line.start})
        AND NOT EXISTS (SELECT 1 FROM agenda_assistant_shadow_lines
          WHERE item_id=${itemId} AND quote=${quote} AND start_offset=${line.start} AND end_offset=${line.end})
        AND NOT EXISTS (SELECT 1 FROM agenda_assistant_shadow_lines l
          JOIN agenda_assistant_shadow_items s ON s.item_id=l.item_id AND s.state='open'
          WHERE l.item_id<>${itemId} AND quote=${quote} AND length(${quote})>=${DUPLICATE_QUOTE_MIN_LENGTH}
            AND l.start_offset=${line.start} AND l.end_offset=${line.end})
        AND NOT EXISTS (SELECT 1 FROM agenda_assistant_shadow_lines l
          JOIN agenda_assistant_shadow_items s ON s.item_id=l.item_id AND s.state='open'
          WHERE l.item_id<>${itemId} AND l.source_message_id=${messageId}
            AND l.start_offset<${line.end} AND l.end_offset>${line.start})`;
      next += 1;
    }
  });

  /** One ask, unique on its message and first offset; asked N times counts these. */
  const ask = Effect.fnUntraced(function* (
    itemId: string,
    messageId: string,
    start: number,
    end: number | null,
    relation: string,
  ) {
    const added =
      yield* sql`INSERT INTO agenda_assistant_shadow_asks(item_id,thread_id,message_id,start_offset,end_offset,at,relation,matched_by)
      VALUES(${itemId},${threadId},${messageId},${start},${end},${at},${relation},${by})
      ON CONFLICT(message_id,start_offset) DO NOTHING RETURNING item_id`;
    if (added.length > 0) {
      yield* sql`UPDATE agenda_assistant_shadow_items SET asks=asks+1,last_ask_at=${at} WHERE item_id=${itemId}`;
    }
  });

  for (const request of result.requests) {
    const start = request.lines[0]?.start ?? 0;
    const end = request.lines[0]?.end ?? null;
    if (request.match === null) {
      const itemId = shadowId(request.messageId, start);
      const first = request.lines[0];
      const owner =
        first === undefined
          ? undefined
          : yield* ownerOf(cut(request.messageId, first.start, first.end), first.start, first.end);
      if (owner !== undefined && owner !== itemId) {
        // The same copied words on an open item elsewhere: a repeat there, not a new item here.
        yield* ask(owner, request.messageId, start, end, "repeat");
        continue;
      }
      yield* sql`INSERT INTO agenda_assistant_shadow_items(item_id,origin,state,thread_id,source_message_id,created_at)
        VALUES(${itemId},'assistant','open',${threadId},${request.messageId},${at}) ON CONFLICT(item_id) DO NOTHING`;
      yield* addLines(itemId, request.messageId, request.lines);
      yield* ask(itemId, request.messageId, start, end, "first");
      continue;
    }
    const { itemId, relation } = request.match;
    if (!(yield* known(itemId))) continue;
    if (relation === "reopen") {
      const closed = yield* sql<{
        readonly closedAt: string | null;
        readonly resolution: string | null;
      }>`
        SELECT closed_at AS "closedAt", resolution FROM agenda_assistant_shadow_items
        WHERE item_id=${itemId} AND state='closed'`;
      const was = closed[0];
      if (was !== undefined) {
        yield* sql`INSERT INTO agenda_assistant_shadow_close_misses(item_id,closed_at,closed_by,reopened_by_message_id)
          VALUES(${itemId},${was.closedAt ?? at},${was.resolution},${request.messageId})`;
        yield* sql`UPDATE agenda_assistant_shadow_items SET state='open',closed_at=NULL,resolution=NULL,
          reopened_count=reopened_count+1 WHERE item_id=${itemId}`;
      }
    }
    if (relation !== "repeat") yield* addLines(itemId, request.messageId, request.lines);
    yield* ask(itemId, request.messageId, start, end, relation);
  }
  for (const drop of result.drops) {
    if (!(yield* known(drop.itemId))) continue;
    yield* sql`UPDATE agenda_assistant_shadow_items SET state='closed',resolution='dropped',closed_at=${at}
      WHERE item_id=${drop.itemId} AND state!='closed'`;
  }
  for (const waive of result.waives) {
    if (!(yield* known(waive.itemId))) continue;
    yield* sql`UPDATE agenda_assistant_shadow_lines SET status='waived',status_at=${at},status_by=${by}
      WHERE item_id=${waive.itemId} AND line_id=${Number(waive.lineId)}`;
    yield* sql`UPDATE agenda_assistant_shadow_items SET lines_moved_at=${at} WHERE item_id=${waive.itemId}`;
  }
  for (const entry of result.evidence) {
    if (!(yield* known(entry.itemId))) continue;
    const lineId = Number(entry.lineId);
    const line =
      yield* sql`SELECT 1 AS one FROM agenda_assistant_shadow_lines WHERE item_id=${entry.itemId} AND line_id=${lineId}`;
    if (line.length === 0) continue;
    const fact = entry.factRef;
    const kind = fact === undefined ? "statement" : fact.startsWith("job:") ? "check" : "receipt";
    const ref = fact ?? `${entry.messageId}:${entry.start ?? 0}-${entry.end ?? 0}`;
    yield* sql`INSERT INTO agenda_assistant_shadow_evidence(item_id,line_id,kind,ref,by,at,resolved)
      VALUES(${entry.itemId},${lineId},${kind},${ref},${by},${at},
        ${fact === undefined && entry.messageId !== undefined ? cut(entry.messageId, entry.start ?? 0, entry.end ?? 0) : null})`;
    // "done" claims the line; a later word of the session moves it again until the user settles it.
    const status =
      entry.verdict === undefined || entry.verdict === "done" ? "claimed" : entry.verdict;
    yield* sql`UPDATE agenda_assistant_shadow_lines SET status=${status},status_at=${at},status_by=${by}
      WHERE item_id=${entry.itemId} AND line_id=${lineId}
        AND status IN ('open','claimed','unverified','failing','deferred') AND status!=${status}`;
    yield* sql`UPDATE agenda_assistant_shadow_items SET lines_moved_at=${at} WHERE item_id=${entry.itemId}`;
    // The agent's own "done" settles what it promised, never what the user asked for.
    yield* sql`UPDATE agenda_assistant_shadow_items SET state='closed',resolution='done',closed_at=${at}
      WHERE item_id=${entry.itemId} AND origin='promise' AND state='open'
        AND NOT EXISTS (SELECT 1 FROM agenda_assistant_shadow_lines
          WHERE item_id=${entry.itemId} AND status NOT IN ('claimed','waived'))`;
  }
  for (const promise of result.promises) {
    const itemId = shadowId(promise.messageId, promise.start);
    const owner = yield* ownerOf(
      cut(promise.messageId, promise.start, promise.end),
      promise.start,
      promise.end,
    );
    if (owner !== undefined && owner !== itemId) continue;
    yield* sql`INSERT INTO agenda_assistant_shadow_items(item_id,origin,state,thread_id,source_message_id,created_at,
        owner_thread_id)
      VALUES(${itemId},'promise','open',${threadId},${promise.messageId},${at},${threadId})
      ON CONFLICT(item_id) DO NOTHING`;
    yield* addLines(itemId, promise.messageId, [promise]);
  }
  for (const wait of result.waits) {
    if (!(yield* known(wait.itemId))) continue;
    yield* sql`UPDATE agenda_assistant_shadow_items SET wait_until=${wait.until},waiting_on=${wait.on}
      WHERE item_id=${wait.itemId}`;
  }

  // What the owning session says of an item it works on; the thread of this pass owns it.
  for (const state of result.states) {
    if (!(yield* known(state.itemId))) continue;
    const blocked = state.blockedOn;
    yield* sql`UPDATE agenda_assistant_shadow_items SET work_state=${state.state},owner_thread_id=${threadId},
        blocked_on_kind=${blocked?.kind ?? null},blocked_on_ref=${blocked?.ref ?? null},
        blocked_on_message_id=${blocked?.messageId ?? null},blocked_on_start=${blocked?.start ?? null},
        blocked_on_end=${blocked?.end ?? null},
        blocked_on_label=${blocked === null ? null : cut(blocked.messageId, blocked.start, blocked.end)}
      WHERE item_id=${state.itemId}`;
  }
  for (const eta of result.etas) {
    if (!(yield* known(eta.itemId))) continue;
    yield* sql`UPDATE agenda_assistant_shadow_items SET eta_at=${eta.at},eta_status='stated',eta_since=NULL,
        eta_message_id=${eta.messageId},eta_start=${eta.start},eta_end=${eta.end},owner_thread_id=${threadId}
      WHERE item_id=${eta.itemId}`;
    yield* sql`INSERT INTO agenda_assistant_shadow_eta_history(item_id,at,eta_at,status,why,message_id,start_offset,end_offset)
      VALUES(${eta.itemId},${at},${eta.at},'stated','stated',${eta.messageId},${eta.start},${eta.end})`;
  }
  for (const pending of result.pending) {
    yield* sql`INSERT INTO agenda_assistant_shadow_entries(entry_id,kind,thread_id,message_id,start_offset,end_offset,
        quote,options_json,about_item_id,decision_state,created_at)
      VALUES(${shadowId(pending.messageId, pending.start)},${pending.kind},${threadId},${pending.messageId},
        ${pending.start},${pending.end},${cut(pending.messageId, pending.start, pending.end)},
        ${pending.options === undefined ? null : encodeOptions(pending.options)},${pending.about ?? null},'open',${at})
      ON CONFLICT(entry_id) DO NOTHING`;
  }
  for (const answer of result.answers) {
    // A partial answer is kept on the decision, which stays open for the rest.
    const partial = answer.verdict === "partial";
    yield* sql`UPDATE agenda_assistant_shadow_entries SET answer_message_id=${answer.messageId},
      answer_thread_id=${threadId},answer_option_id=${answer.option ?? null},
      answer_start=${answer.start},answer_end=${answer.end},
      decision_state=${partial ? "open" : "answered"},ended_at=${partial ? null : at},
      end_reason=${partial ? null : answer.verdict}
      WHERE entry_id=${answer.decisionId} AND decision_state='open'`;
  }
  for (const done of result.done) {
    yield* sql`UPDATE agenda_assistant_shadow_entries SET decision_state='acted',ended_at=${at},end_reason='acted'
      WHERE entry_id=${done.decisionId} AND decision_state='open'`;
  }
  // Only an answer to a question the user asked becomes an entry; it holds until he sees it,
  // a later message answers it, or the topic moves on.
  if (result.outcome !== null) {
    const outcome = result.outcome;
    yield* sql`INSERT INTO agenda_assistant_shadow_entries(entry_id,kind,thread_id,message_id,start_offset,end_offset,
        quote,question_message_id,question_start,question_end,question_quote,decision_state,created_at)
      VALUES(${shadowId(outcome.messageId, outcome.start)},'answer',${threadId},${outcome.messageId},${outcome.start},
        ${outcome.end},${cut(outcome.messageId, outcome.start, outcome.end)},${outcome.question.messageId},
        ${outcome.question.start},${outcome.question.end},
        ${cut(outcome.question.messageId, outcome.question.start, outcome.question.end)},'open',${at})
      ON CONFLICT(entry_id) DO NOTHING`;
  }
  // A finding is held like an answer, with no question it answers.
  for (const finding of result.findings) {
    yield* sql`INSERT INTO agenda_assistant_shadow_entries(entry_id,kind,thread_id,message_id,start_offset,end_offset,
        quote,question_message_id,decision_state,created_at)
      VALUES(${shadowId(finding.messageId, finding.start)},'answer',${threadId},${finding.messageId},${finding.start},
        ${finding.end},${cut(finding.messageId, finding.start, finding.end)},NULL,'open',${at})
      ON CONFLICT(entry_id) DO NOTHING`;
  }
  for (const end of result.ends) {
    yield* sql`UPDATE agenda_assistant_shadow_entries SET decision_state='ended',ended_at=${at},end_reason=${end.why}
      WHERE entry_id=${end.entryId} AND decision_state='open'`;
  }
});
