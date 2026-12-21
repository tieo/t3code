import {
  AgendaAssistantDecisionOption,
  type AgendaAssistantInput,
  type AgendaAssistantResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { cardAnswerTarget } from "./cardAnswer.ts";

class InvalidCardAnswer extends Schema.TaggedError<InvalidCardAnswer>()("InvalidCardAnswer", {
  reason: Schema.String,
}) {}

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

// A model can supply a real option label that the user never said.
function ambiguousGrant(
  input: AgendaAssistantInput,
  answer: AgendaAssistantResult["answers"][number],
  source: string,
) {
  const decisions = input.thread.decisions;
  if (answer.option === null) return true;
  if (decisions.length <= 1) return false;
  const said = source.trim().toLowerCase();
  if (!said) return true;
  const matches = decisions.flatMap((decision) =>
    (decision.options ?? [])
      .filter((option) => option.label.trim().toLowerCase() === said)
      .map((option) => ({ decisionId: input.labels[decision.id], option: option.id })),
  );
  const [match] = matches;
  return (
    matches.length !== 1 ||
    match?.decisionId !== answer.decisionId ||
    match.option !== answer.option
  );
}

/** Writes one applied result. Runs inside the transaction that moves the thread's offset. */
export const applyShadow = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  { threadId, at, by, input, result }: ShadowContext,
) {
  // A deleted candidate can absorb a new request between selection and commit. Retry with fresh context.
  const targets = [
    ...result.requests.flatMap((request) => (request.match === null ? [] : [request.match.itemId])),
    ...[
      ...result.waits,
      ...result.states,
      ...result.etas,
      ...result.drops,
      ...result.waives,
      ...result.evidence,
    ].map((entry) => entry.itemId),
    ...result.pending.flatMap((entry) => (entry.about === undefined ? [] : [entry.about])),
  ];
  if (targets.length > 0) {
    const deleted = yield* sql`SELECT 1 FROM agenda_assistant_shadow_items s
      JOIN orchestration_v2_projection_threads t ON t.thread_id=s.thread_id
      WHERE s.item_id IN ${sql.in(targets)}
        AND t.deleted_at IS NOT NULL LIMIT 1`;
    if (deleted.length)
      return yield* new InvalidCardAnswer({ reason: "request source was deleted" });
  }
  // The card can close while inference runs. Refuse the whole pass before writing any rows.
  for (const reply of [...result.answers, ...result.done]) {
    const target = cardAnswerTarget(reply.messageId);
    if (target === null) continue;
    if (!target || target !== reply.decisionId) {
      return yield* new InvalidCardAnswer({ reason: "structured reply belongs to another card" });
    }
    const open = yield* sql`SELECT 1 FROM agenda_assistant_shadow_entries
      WHERE entry_id=${target} AND kind IN ('decide','act') AND decision_state='open'`;
    if (!open.length) {
      return yield* new InvalidCardAnswer({ reason: "source card is closed or unavailable" });
    }
  }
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

  const addLines = Effect.fnUntraced(function* (
    itemId: string,
    messageId: string,
    lines: ReadonlyArray<{ readonly start: number; readonly end: number }>,
  ) {
    const last = yield* sql<{ readonly n: number | null }>`
      SELECT max(line_id) AS n FROM agenda_assistant_shadow_lines WHERE item_id=${itemId}`;
    let next = (last[0]?.n ?? 0) + 1;
    for (const line of lines) {
      yield* sql`INSERT INTO agenda_assistant_shadow_lines(item_id,line_id,quote,source_thread_id,source_message_id,
          start_offset,end_offset,status,status_at,status_by)
        SELECT ${itemId},${next},${cut(messageId, line.start, line.end)},${threadId},${messageId},${line.start},${line.end},
          'open',${at},${by}
        WHERE NOT EXISTS (SELECT 1 FROM agenda_assistant_shadow_lines
          WHERE item_id=${itemId} AND source_message_id=${messageId} AND start_offset=${line.start}
            AND (end_offset IS NULL OR end_offset>=${line.end}))`;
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
      yield* sql`UPDATE agenda_assistant_shadow_items SET asks=asks+1,last_ask_at=${at},
        origin=CASE WHEN origin='promise' AND thread_id=${threadId} THEN 'assistant' ELSE origin END,
        source_message_id=CASE WHEN origin='promise' AND thread_id=${threadId}
          THEN ${messageId} ELSE source_message_id END
        WHERE item_id=${itemId}`;
    }
  });

  // A pass can contain both a refinement and a new request for the same source span.
  const requests = result.requests.toSorted(
    (a, b) => Number(a.match === null) - Number(b.match === null),
  );
  for (const request of requests) {
    const start = request.lines[0]?.start ?? 0;
    const end = request.lines[0]?.end ?? null;
    if (request.match === null) {
      // Ask and turn readers can group the same clauses differently. The ask key
      // is unique across items, so a second item for its anchor would have zero asks.
      const retained = yield* sql<{
        readonly itemId: string;
        readonly start: number;
        readonly end: number;
        readonly quote: string;
      }>`SELECT l.item_id AS itemId, l.start_offset AS start, l.end_offset AS end, l.quote
        FROM agenda_assistant_shadow_lines l JOIN agenda_assistant_shadow_items i USING(item_id)
        WHERE l.source_thread_id=${threadId} AND l.source_message_id=${request.messageId}
          AND i.thread_id=${threadId} AND i.state='open' AND i.item_id<>${shadowId(request.messageId, start)}`;
      const lines = [];
      for (const line of request.lines) {
        const previous = retained.filter(
          (prior) =>
            prior.start === line.start &&
            prior.quote === cut(request.messageId, prior.start, prior.end),
        );
        if (previous.some((prior) => prior.end >= line.end)) continue;
        const owners = new Set(previous.map((prior) => prior.itemId));
        const [owner] = owners;
        if (owner && owners.size === 1) {
          // A longer reading needs a fresh line. Evidence for the shorter span stays there.
          yield* addLines(owner, request.messageId, [line]);
        } else {
          lines.push(line);
        }
      }
      const first = lines[0];
      if (!first) continue;
      const itemId = shadowId(request.messageId, first.start);
      yield* sql`INSERT INTO agenda_assistant_shadow_items(item_id,origin,state,thread_id,source_message_id,created_at)
        VALUES(${itemId},'assistant','open',${threadId},${request.messageId},${at}) ON CONFLICT(item_id) DO NOTHING`;
      yield* addLines(itemId, request.messageId, lines);
      yield* ask(itemId, request.messageId, first.start, first.end, "first");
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
      WHERE item_id=${entry.itemId} AND origin='promise' AND asks=0 AND state='open'
        AND NOT EXISTS (SELECT 1 FROM agenda_assistant_shadow_lines
          WHERE item_id=${entry.itemId} AND status NOT IN ('claimed','waived'))`;
  }
  for (const promise of result.promises) {
    const itemId = shadowId(promise.messageId, promise.start);
    yield* sql`INSERT INTO agenda_assistant_shadow_items(item_id,origin,state,thread_id,source_message_id,created_at,
        owner_thread_id)
      VALUES(${itemId},'promise','open',${threadId},${promise.messageId},${at},${threadId})
      ON CONFLICT(item_id) DO NOTHING`;
    yield* addLines(itemId, promise.messageId, [promise]);
  }
  for (const wait of result.waits) {
    yield* sql`UPDATE agenda_assistant_shadow_items SET wait_until=${wait.until},waiting_on=${wait.on}
      WHERE item_id=${wait.itemId} AND (thread_id=${threadId} OR owner_thread_id=${threadId})`;
  }

  // Start binds a deterministic worker even when missing source evidence precludes automatic recovery.
  const canReport = sql`(owner_thread_id=${threadId} OR (
    thread_id=${threadId} AND owner_thread_id IS NOT ('thread:request:' || item_id)
  ))`;
  for (const state of result.states) {
    const blocked = state.blockedOn;
    yield* sql`UPDATE agenda_assistant_shadow_items SET work_state=${state.state},owner_thread_id=${threadId},
        blocked_on_kind=${blocked?.kind ?? null},blocked_on_ref=${blocked?.ref ?? null},
        blocked_on_message_id=${blocked?.messageId ?? null},blocked_on_start=${blocked?.start ?? null},
        blocked_on_end=${blocked?.end ?? null},
        blocked_on_label=${blocked === null ? null : cut(blocked.messageId, blocked.start, blocked.end)}
      WHERE item_id=${state.itemId} AND ${canReport}`;
  }
  for (const eta of result.etas) {
    const updated =
      yield* sql`UPDATE agenda_assistant_shadow_items SET eta_at=${eta.at},eta_status='stated',
        eta_since=CASE WHEN eta_at<=${at} THEN eta_at ELSE eta_since END,
        eta_message_id=${eta.messageId},eta_start=${eta.start},eta_end=${eta.end},owner_thread_id=${threadId}
      WHERE item_id=${eta.itemId} AND ${canReport} RETURNING item_id`;
    if (!updated.length) continue;
    yield* sql`INSERT INTO agenda_assistant_shadow_eta_history(item_id,at,eta_at,status,why,message_id,start_offset,end_offset)
      VALUES(${eta.itemId},${at},${eta.at},'stated','stated',${eta.messageId},${eta.start},${eta.end})`;
  }
  for (const pending of result.pending) {
    yield* sql`INSERT INTO agenda_assistant_shadow_entries(entry_id,kind,thread_id,message_id,start_offset,end_offset,
        quote,summary,context,options_json,about_item_id,decision_state,created_at)
      VALUES(${shadowId(pending.messageId, pending.start)},${pending.kind},${threadId},${pending.messageId},
        ${pending.start},${pending.end},${cut(pending.messageId, pending.start, pending.end)},
        ${pending.summary ?? null},${pending.context ?? null},
        ${pending.options === undefined ? null : encodeOptions(pending.options)},(SELECT item_id
          FROM agenda_assistant_shadow_items WHERE item_id=${pending.about ?? null}
            AND (thread_id=${threadId} OR owner_thread_id=${threadId})),'open',${at})
      ON CONFLICT(entry_id) DO NOTHING`;
  }
  // The ask and turn passes can interpret the same assent as a grant and then as completion.
  for (const answer of result.answers) {
    if (answer.verdict !== "go" || cardAnswerTarget(answer.messageId) !== null) continue;
    const ambiguous = ambiguousGrant(input, answer, textOf.get(answer.messageId) ?? "");
    yield* sql`INSERT INTO agenda_assistant_shadow_withheld_grants(entry_id,message_id)
      SELECT entry_id,${answer.messageId} FROM agenda_assistant_shadow_entries
      WHERE entry_id=${answer.decisionId} AND (kind='act' OR (kind='decide' AND ${ambiguous ? 1 : 0})) AND decision_state='open'
      ON CONFLICT(entry_id,message_id) DO NOTHING`;
  }
  // A terminally failed ask no longer blocks the turn, but has yet to evaluate its source.
  const eligible = (reply: { readonly decisionId: string; readonly messageId: string }) =>
    sql`entry_id=${reply.decisionId} AND decision_state='open'
      AND NOT EXISTS (SELECT 1 FROM agenda_assistant_shadow_withheld_grants
        WHERE entry_id=${reply.decisionId} AND message_id=${reply.messageId})
      AND (${input.pass === "ask" ? 1 : 0} OR NOT EXISTS (
        SELECT 1 FROM agenda_assistant_queue
        WHERE thread_id=${threadId} AND pass='ask' AND key=${reply.messageId} AND state<>'done'
      ))`;
  for (const answer of result.answers) {
    // A partial answer is kept on the decision, which stays open for the rest.
    const partial = answer.verdict === "partial";
    yield* sql`UPDATE agenda_assistant_shadow_entries SET answer_message_id=${answer.messageId},
      answer_thread_id=${threadId},answer_option_id=${answer.option ?? null},
      answer_start=${answer.start},answer_end=${answer.end},
      decision_state=${partial ? "open" : "answered"},ended_at=${partial ? null : at},
      end_reason=${partial ? null : answer.verdict}
      WHERE ${eligible(answer)}`;
  }
  for (const done of result.done) {
    yield* sql`UPDATE agenda_assistant_shadow_entries SET decision_state='acted',ended_at=${at},end_reason='acted'
      WHERE ${eligible(done)}`;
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
