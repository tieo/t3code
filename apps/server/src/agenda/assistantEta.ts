// Estimates kept real: an estimate that passes without the item done shows as overdue, and the
// thread working on an item with no estimate, or a passed one, is asked for one. The Agenda shows
// the stated time, "overdue since", "asked" or "no ETA", never a time nobody stated.
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { isoPlus } from "./assistantQueue.ts";

/** How long the owning thread has to answer before it is asked again. */
const ASK_EVERY_MS = 6 * 60 * 60 * 1000;
/** Asks sent in one drain at most, so a backlog of items never floods the threads at once. */
const ASKS_PER_DRAIN = 5;

export interface EtaAsk {
  readonly itemId: string;
  readonly ownerThreadId: string;
  /** The item's first open line, as the user worded it. */
  readonly quote: string;
  readonly previousAsk: string | null;
  readonly lineId: number;
}

/** Open items whose stated estimate passed: overdue since that estimate, recorded once. */
export const markOverdue = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, now: string) {
  const late = yield* sql<{ readonly id: string; readonly eta: string }>`
    UPDATE agenda_assistant_shadow_items SET eta_status='overdue',eta_since=eta_at
    WHERE state='open' AND eta_status='stated' AND eta_at<=${now}
    RETURNING item_id AS id, eta_at AS eta`;
  for (const item of late) {
    yield* sql`INSERT INTO agenda_assistant_shadow_eta_history(item_id,at,eta_at,status,why)
      VALUES(${item.id},${now},${item.eta},'overdue','overdue')`;
  }
  return late.length;
});

/** Items in progress without a current estimate whose owner was not asked in the last 6 hours. */
export const dueEtaAsks = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, now: string) {
  return yield* sql<EtaAsk>`
    SELECT s.item_id AS "itemId", s.owner_thread_id AS "ownerThreadId",
      s.eta_asked_at AS "previousAsk", l.line_id AS "lineId", l.quote
    FROM agenda_assistant_shadow_items s
    JOIN agenda_assistant_shadow_lines l ON l.item_id=s.item_id AND l.line_id=(
      SELECT MIN(line_id) FROM agenda_assistant_shadow_lines
      WHERE item_id=s.item_id AND status='open' AND length(trim(quote))>0
        AND source_thread_id IN (s.thread_id,s.owner_thread_id))
    WHERE s.state='open' AND s.work_state='in_progress' AND s.owner_thread_id IS NOT NULL
      AND s.blocked_on_kind IS NULL AND s.waiting_on IS NULL
      AND (s.wait_until IS NULL OR julianday(s.wait_until)<=julianday(${now}))
      AND s.eta_status IN ('none','overdue','asked')
      AND (s.eta_asked_at IS NULL OR s.eta_asked_at<=${isoPlus(now, -ASK_EVERY_MS)})
    ORDER BY s.created_at, s.item_id LIMIT ${ASKS_PER_DRAIN}`;
});

/** Records an ask; an item with no estimate at all shows that one was asked for. */
export const markEtaAsked = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  ask: EtaAsk,
  now: string,
) {
  yield* sql`UPDATE agenda_assistant_shadow_items SET eta_asked_at=${now},
      eta_status=CASE WHEN eta_status='none' THEN 'asked' ELSE eta_status END
    WHERE item_id=${ask.itemId} AND owner_thread_id=${ask.ownerThreadId}
        AND eta_asked_at IS ${ask.previousAsk} AND state='open' AND work_state='in_progress'
        AND eta_status IN ('none','overdue','asked')
        AND EXISTS (SELECT 1 FROM agenda_assistant_shadow_lines WHERE item_id=${ask.itemId}
          AND line_id=${ask.lineId} AND status='open' AND quote=${ask.quote}
          AND source_thread_id IN (agenda_assistant_shadow_items.thread_id,${ask.ownerThreadId}))`;
});

/** What the owning thread reads: the item in the user's words and what answer the Agenda needs. */
export const etaQuestion = (quote: string) =>
  `Agenda: when do you expect "${quote.length > 200 ? `${quote.slice(0, 200)}…` : quote}" to be done? Reply with a time or a duration, or say what it waits on.`;
