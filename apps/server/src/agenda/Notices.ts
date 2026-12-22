// Delivery, acknowledgement and a verified request outcome are independent.
// Compatibility clients and Agenda subscribe to the same committed evidence.
import { assistantAgendaRows } from "./assistantAgenda.ts";
import { installAgendaSchema } from "./Schema.ts";
import { makeCandidateReview } from "./Review.ts";
import { installAgendaChanges } from "./Changes.ts";
import {
  AgendaRemoteBlocker,
  type AgendaSourceInput,
  type AgendaSubscribeInput,
  AgendaItem,
  type AgendaPage,
  InfoItemEtaKind,
  InfoItemId,
  InfoItemKind,
  InfoItemSource,
  InfoItemStep,
  type InfoItemState,
  OpenItemId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as Requests from "./Requests.ts";

/** How long finished rows are kept. */
const KEEP_DAYS = 30;
/** Rows each key keeps past that, for its history and how long its runs took. */
const KEEP_PER_KEY = 10;

export class InfoItemRefusedError extends Schema.TaggedError<InfoItemRefusedError>()(
  "InfoItemRefusedError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

export class InfoItemsStorageError extends Schema.TaggedError<InfoItemsStorageError>()(
  "InfoItemsStorageError",
  { operation: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not ${this.operation} info items.`;
  }
}

const Row = Schema.Struct({
  itemId: InfoItemId,
  kind: InfoItemKind,
  text: Schema.String,
  source: InfoItemSource,
  threadId: Schema.NullOr(ThreadId),
  about: Schema.NullOr(OpenItemId),
  zenContext: Schema.NullOr(Schema.String),
  key: Schema.NullOr(Schema.String),
  optionsJson: Schema.NullOr(Schema.String),
  url: Schema.NullOr(Schema.String),
  step: Schema.NullOr(InfoItemStep),
  eta: Schema.NullOr(Schema.String),
  etaKind: Schema.NullOr(InfoItemEtaKind),
  etaHistoryJson: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  deliveredAt: Schema.NullOr(Schema.String),
  seenAt: Schema.NullOr(Schema.String),
  doneAt: Schema.NullOr(Schema.String),
  answer: Schema.NullOr(Schema.String),
  endedAt: Schema.NullOr(Schema.String),
  withdrawnAt: Schema.NullOr(Schema.String),
  withdrawnBy: Schema.NullOr(Schema.String),
  createdBy: Schema.NullOr(Schema.String),
});
type Row = typeof Row.Type;
const decodeOptions = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

const stateOf = (row: Pick<Row, "doneAt" | "seenAt" | "deliveredAt">): InfoItemState =>
  row.doneAt !== null
    ? "done"
    : row.seenAt !== null
      ? "seen"
      : row.deliveredAt !== null
        ? "delivered"
        : "stored";

export class Notices extends Context.Service<
  Notices,
  {
    readonly agendaSource: (
      input: AgendaSourceInput,
    ) => Effect.Effect<string | null, InfoItemsStorageError>;
    readonly watchCandidates: ReturnType<typeof makeCandidateReview>["watchCandidates"];
    readonly readCandidates: ReturnType<typeof makeCandidateReview>["readCandidates"];
    readonly decideCandidate: ReturnType<typeof makeCandidateReview>["decideCandidate"];
    readonly notifyAgenda: () => Effect.Effect<boolean>;
    readonly subscribeAgenda: (
      options?: AgendaSubscribeInput,
    ) => Stream.Stream<AgendaPage, InfoItemsStorageError>;
    readonly prune: () => Effect.Effect<{ readonly items: number }, InfoItemsStorageError>;
    /** Stamps sessions the watcher examined, for the assistant's coverage list. */
    readonly markChecked: (
      threadIds: ReadonlyArray<string>,
    ) => Effect.Effect<void, InfoItemsStorageError>;
  }
>()("t3/agenda/Notices") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const openItems = yield* Requests.Requests;
  const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  const storageError = (operation: string) => (cause: unknown) =>
    new InfoItemsStorageError({ operation, cause });
  const changes = yield* PubSub.sliding<void>(1);
  const sources = yield* PubSub.sliding<void>(1);
  let version = 0;
  const changed = Effect.suspend(() => {
    version += 1;
    return PubSub.publish(changes, undefined);
  });

  // Fork-only tables, kept out of the numbered migrations like open items.
  yield* Effect.all([
    sql`CREATE TABLE IF NOT EXISTS info_items (
      item_id TEXT PRIMARY KEY, kind TEXT NOT NULL, text TEXT NOT NULL, source TEXT NOT NULL,
      thread_id TEXT, about_item_id TEXT, key TEXT, options_json TEXT, url TEXT,
      eta TEXT, eta_kind TEXT, eta_history_json TEXT, model TEXT, run_id TEXT,
      created_at TEXT NOT NULL, delivered_at TEXT, seen_at TEXT, done_at TEXT, answer TEXT,
      ended_at TEXT, replaced_by TEXT, overdue_at TEXT
    )`,
    sql`CREATE INDEX IF NOT EXISTS info_items_key_idx ON info_items(key, replaced_by)`,
    sql`CREATE INDEX IF NOT EXISTS info_items_about_idx ON info_items(about_item_id)`,
    sql`CREATE INDEX IF NOT EXISTS info_items_created_idx ON info_items(created_at)`,
    sql`CREATE TABLE IF NOT EXISTS info_owed_alerts (
      item_id TEXT PRIMARY KEY, wait_until TEXT NOT NULL
    )`,
    sql`CREATE TABLE IF NOT EXISTS info_reminder_parts (
      message_id TEXT NOT NULL, position INTEGER NOT NULL, thread_id TEXT NOT NULL,
      item_id TEXT NOT NULL, wait_until TEXT, line TEXT NOT NULL, created_at TEXT NOT NULL,
      PRIMARY KEY (message_id, position)
    )`,
    sql`CREATE TABLE IF NOT EXISTS info_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  ]).pipe(Effect.mapError(storageError("create the tables for")));
  const itemColumns = yield* sql<{ readonly name: string }>`PRAGMA table_info(info_items)`;
  yield* Effect.all([
    itemColumns.some(({ name }) => name === "zen_context")
      ? Effect.void
      : sql`ALTER TABLE info_items ADD COLUMN zen_context TEXT`,
    // Who set an eta: only an agent's own is held against it when it passes.
    itemColumns.some(({ name }) => name === "eta_source")
      ? Effect.void
      : sql`ALTER TABLE info_items ADD COLUMN eta_source TEXT`,
    itemColumns.some(({ name }) => name === "step")
      ? Effect.void
      : sql`ALTER TABLE info_items ADD COLUMN step TEXT`,
    // When an archive ended the item, so unarchiving brings back exactly those.
    itemColumns.some(({ name }) => name === "archive_ended_at")
      ? Effect.void
      : sql`ALTER TABLE info_items ADD COLUMN archive_ended_at TEXT`,
    // A withdrawn card stays as history: when, and by whom (`user`, `operator`, `thread:<id>`, `t3:<why>`).
    itemColumns.some(({ name }) => name === "withdrawn_at")
      ? Effect.void
      : sql`ALTER TABLE info_items ADD COLUMN withdrawn_at TEXT`,
    itemColumns.some(({ name }) => name === "withdrawn_by")
      ? Effect.void
      : sql`ALTER TABLE info_items ADD COLUMN withdrawn_by TEXT`,
    // Who made the card, which decides who may withdraw or replace it.
    itemColumns.some(({ name }) => name === "created_by")
      ? Effect.void
      : sql`ALTER TABLE info_items ADD COLUMN created_by TEXT`,
    itemColumns.some(({ name }) => name === "status_correlation")
      ? Effect.void
      : sql`ALTER TABLE info_items ADD COLUMN status_correlation TEXT`,
    // The row an `ended` call inserts to close a key: not a card, kept for run lengths.
    itemColumns.some(({ name }) => name === "is_end")
      ? Effect.void
      : sql`ALTER TABLE info_items ADD COLUMN is_end INTEGER NOT NULL DEFAULT 0`,
  ]).pipe(Effect.mapError(storageError("upgrade the tables of")));
  yield* Effect.all(
    [
      sql`CREATE INDEX IF NOT EXISTS info_items_live_idx ON info_items(replaced_by, created_at)`,
      // One live slot per key: older duplicates end before the index that forbids them.
      sql`UPDATE info_items SET ended_at = created_at
      WHERE key IS NOT NULL AND replaced_by IS NULL AND ended_at IS NULL
        AND rowid NOT IN (SELECT MAX(rowid) FROM info_items
          WHERE key IS NOT NULL AND replaced_by IS NULL AND ended_at IS NULL GROUP BY key)`,
      sql`CREATE UNIQUE INDEX IF NOT EXISTS info_items_live_key_idx ON info_items(key)
      WHERE key IS NOT NULL AND replaced_by IS NULL AND ended_at IS NULL`,
    ],
    { concurrency: 1 },
  ).pipe(Effect.mapError(storageError("index the tables of")));

  yield* installAgendaSchema(sql).pipe(Effect.mapError(storageError("initialize Agenda in")));
  yield* installAgendaChanges(sql).pipe(Effect.mapError(storageError("index Agenda changes in")));
  // Agents no longer put cards in front of the user, and nothing ends a card that is still open
  // from before. Once per store, every open card ends with its resolution recorded.
  yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const at = yield* now;
        const first = yield* sql`INSERT INTO info_meta (key, value) VALUES ('cards_retired', ${at})
          ON CONFLICT(key) DO NOTHING RETURNING key`;
        if (first.length === 0) return;
        yield* sql`UPDATE info_items SET ended_at = ${at}, withdrawn_at = ${at},
          withdrawn_by = 't3:cards-retired' WHERE ended_at IS NULL AND replaced_by IS NULL`;
      }),
    )
    .pipe(Effect.mapError(storageError("retire the open cards of")));

  const agendaSource = Effect.fn("Notices.agendaSource")(function* ({
    requestId,
    threadId,
    messageId,
    sourceRevision,
  }: AgendaSourceInput) {
    const rows = yield* sql<{ text: string | null }>`
      SELECT CASE WHEN r.target IS NULL THEN substr(json_extract(m.payload_json,'$.text'),1,1200)
        ELSE substr(o.text,1,1200) END AS text FROM open_items o
      LEFT JOIN agenda_reviews r ON r.target=o.item_id AND r.action='create'
      JOIN orchestration_v2_projection_messages m ON m.thread_id=COALESCE(o.source_thread_id,o.asker_thread_id) AND m.message_id=o.source_message_id
      JOIN orchestration_v2_projection_threads t ON t.thread_id=m.thread_id
      LEFT JOIN agenda_intake a ON a.thread_id=m.thread_id AND a.message_id=m.message_id
      WHERE a.sequence IS ${sourceRevision} AND o.item_id=${requestId} AND m.thread_id=${threadId} AND m.message_id=${messageId}
        AND ((r.target IS NULL AND m.role='user') OR
          (r.sequence=a.sequence AND r.thread_id=m.thread_id AND r.message_id=m.message_id AND a.revision=m.updated_at AND m.role=a.role))
        AND m.streaming=0 AND t.deleted_at IS NULL AND t.archived_at IS NULL
      LIMIT 1
    `.pipe(Effect.mapError(storageError("read Agenda source from")));
    return rows[0]?.text ?? null;
  });

  const decodeRemoteBlocker = Schema.decodeUnknownEffect(
    Schema.fromJsonString(AgendaRemoteBlocker),
  );
  const agendaRows = Effect.fn("Notices.agendaRows")(
    function* (after: number | null) {
      const [watermark] = yield* sql<{
        sequence: number;
      }>`SELECT COALESCE(MAX(sequence),0) AS sequence FROM agenda_changes`;
      const sequence = watermark!.sequence;
      if (after === sequence) return { items: [], changedIds: [], sequence };
      const dirty = sql`SELECT item_id FROM agenda_changes WHERE sequence>${after}
      UNION SELECT item_id FROM info_items WHERE about_item_id IN (
        SELECT item_id FROM agenda_changes WHERE sequence>${after}
      )`;
      const changedIds = after === null ? [] : yield* sql<{ item_id: string }>`${dirty}`;
      const rows = yield* sql<
        Omit<AgendaItem, "options" | "visuals" | "eta" | "etaKind"> &
          Pick<Row, "eta" | "etaKind" | "seenAt" | "deliveredAt" | "doneAt"> & {
            cardId: string | null;
            optionsJson: string | null;
            remoteBlockerJson: string | null;
          }
      >`
      WITH evidence AS (
        -- Requests, decisions, steps and answers come from the assistant's store (assistantAgenda).
        SELECT 'held:'||r.run_id AS id,'held' AS kind,t.title AS text,
          COALESCE(json_extract(r.payload_json,'$.queueHeldAt'),r.requested_at) AS at,
          r.thread_id AS owner,NULL AS request,NULL AS context,NULL AS optionsJson,NULL AS url,NULL AS step
        FROM orchestration_v2_projection_runs r JOIN orchestration_v2_projection_threads t ON t.thread_id=r.thread_id
        -- SQLite uses the partial recovery index only with its full status predicate.
        WHERE r.status='queued' AND r.status IN ('queued','preparing','starting','running','waiting')
          AND t.deleted_at IS NULL AND t.archived_at IS NULL AND json_extract(r.payload_json,'$.queueHeld') IS 1
          ${after === null ? sql`` : sql`AND 'held:'||r.run_id IN (${dirty})`}
      )
      SELECT e.id,e.kind,substr(e.text,1,4001) AS text,e.at,e.owner AS "threadId",
        t.project_id AS "projectId",t.title,e.request AS "requestId",e.context,e.optionsJson,e.url,e.step,
        NULL AS "jobState",NULL AS "exitCode",
        card.item_id AS "cardId",card.eta,card.eta_kind AS "etaKind",
        card.seen_at AS "seenAt",card.delivered_at AS "deliveredAt",card.done_at AS "doneAt",
        NULL AS "deliveryFailures",
        CASE WHEN e.request IS NULL THEN NULL WHEN o.item_id IS NULL THEN 'missing'
          WHEN o.closed_at IS NULL THEN 'open' ELSE 'closed' END AS "requestState",
        a.sequence AS "sourceRevision",o.last_progress_at AS "progressAt",o.wait_until AS "waitUntil",
        CASE WHEN e.kind != 'request' THEN substr(o.text,1,4001) END AS original,
        COALESCE(o.source_thread_id,o.asker_thread_id) AS "requestThreadId",o.source_message_id AS "messageId",
        o.remote_blocker AS "remoteBlockerJson",substr(o.last_note,1,2001) AS progress,o.waiting_for AS "waitingFor"
      FROM evidence e LEFT JOIN open_items o ON o.item_id=e.request
      LEFT JOIN info_items card ON card.item_id=e.id
      LEFT JOIN agenda_intake a ON a.thread_id=COALESCE(o.source_thread_id,o.asker_thread_id) AND a.message_id=o.source_message_id
      LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id=e.owner
        AND t.deleted_at IS NULL AND t.archived_at IS NULL
    `;
      const items: AgendaItem[] = [];
      for (const {
        optionsJson,
        remoteBlockerJson,
        cardId,
        eta,
        etaKind,
        seenAt,
        deliveredAt,
        doneAt,
        ...item
      } of rows) {
        const options = optionsJson === null ? null : decodeOptions(optionsJson);
        items.push({
          ...item,
          ...(remoteBlockerJson === null
            ? {}
            : { remoteBlocker: yield* decodeRemoteBlocker(remoteBlockerJson) }),
          ...(cardId === null ? {} : { cardState: stateOf({ seenAt, deliveredAt, doneAt }) }),
          ...(eta === null || etaKind === null ? {} : { eta, etaKind }),
          visuals: [],
          options: options?._tag === "Some" ? options.value : null,
        });
      }
      items.push(...(yield* assistantAgendaRows(sql, DateTime.formatIso(yield* DateTime.now))));
      return { items, changedIds, sequence };
    },
    sql.withTransaction,
    Effect.mapError(storageError("read Agenda from")),
  );

  const subscribeAgenda = ({ includeLapsedSecrets, includeHeldRuns }: AgendaSubscribeInput = {}) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const cards = yield* PubSub.subscribe(changes);
        const source = yield* PubSub.subscribe(sources);
        const requests = yield* openItems.subscribeChanges();
        let cursor: number | null = null;
        const previous = new Map<string, string>();
        return Stream.merge(
          Stream.merge(Stream.fromSubscription(cards), Stream.fromSubscription(source)),
          Stream.fromSubscription(requests),
        ).pipe(
          Stream.prepend([undefined]),
          Stream.mapEffect(() => agendaRows(cursor)),
          Stream.flatMap(({ items: rows, changedIds, sequence }) => {
            const reset = cursor === null;
            cursor = sequence;
            const missing = new Set(changedIds.map((row) => row.item_id));
            const items = rows.filter((row) => {
              if (
                (row.kind === "secret" && !includeLapsedSecrets) ||
                (row.kind === "held" && !includeHeldRuns)
              )
                return false;
              missing.delete(row.id);
              const value = JSON.stringify(row);
              if (previous.get(row.id) === value) return false;
              previous.set(row.id, value);
              return true;
            });
            const removed = Array.from(missing).filter((id) => previous.delete(id));
            const pages: AgendaPage[] = [];
            const length = Math.max(items.length, removed.length, reset ? 1 : 0);
            for (let i = 0; i < length; i += 100)
              pages.push({
                sequence,
                reset: reset && i === 0,
                complete: i + 100 >= length,
                items: items.slice(i, i + 100),
                removed: removed.slice(i, i + 100),
              });
            return Stream.fromIterable(pages);
          }),
        );
      }),
    );

  const prune = Effect.fn("Notices.prune")(
    function* () {
      const at = yield* now;
      const cutoff = DateTime.formatIso(
        DateTime.subtract(DateTime.makeUnsafe(at), { days: KEEP_DAYS }),
      );
      yield* sql`DELETE FROM info_reminder_parts WHERE created_at < ${cutoff}`;
      const receipts = yield* sql`
        DELETE FROM agenda_jobs WHERE ended_at < ${cutoff} RETURNING item_id
      `;
      // Finished items go; each key keeps its newest rows for its history and run lengths.
      const items = yield* sql`
        DELETE FROM info_items
        WHERE created_at < ${cutoff}
          AND (replaced_by IS NOT NULL OR ended_at IS NOT NULL OR done_at IS NOT NULL
            OR seen_at IS NOT NULL OR key IS NULL)
          AND (key IS NULL OR rowid NOT IN (
            SELECT rowid FROM (
              SELECT rowid, ROW_NUMBER() OVER (PARTITION BY key ORDER BY created_at DESC, rowid DESC) AS n
              FROM info_items WHERE key IS NOT NULL
            ) WHERE n <= ${KEEP_PER_KEY}
          ))
          AND (about_item_id IS NULL OR about_item_id NOT IN
            (SELECT item_id FROM open_items WHERE closed_at IS NULL))
        RETURNING item_id
      `;
      if (receipts.length > 0) yield* PubSub.publish(sources, undefined);
      if (items.length > 0) yield* changed;
      return { items: items.length };
    },
    Effect.mapError(storageError("prune")),
  );

  const markChecked = Effect.fn("Notices.markChecked")(
    function* (threadIds: ReadonlyArray<string>) {
      const at = yield* now;
      for (const threadId of threadIds) {
        yield* sql`INSERT INTO agenda_codeguard_checked(thread_id, checked_at)
        VALUES (${threadId}, ${at})
        ON CONFLICT(thread_id) DO UPDATE SET checked_at=excluded.checked_at`;
      }
    },
    Effect.mapError(storageError("mark sessions checked")),
  );

  return Notices.of({
    ...makeCandidateReview(sql, openItems, sources),
    notifyAgenda: Effect.fn("Notices.notifyAgenda")(() => PubSub.publish(sources, undefined)),
    agendaSource,
    subscribeAgenda,
    prune,
    markChecked,
  });
});

export const layer = Layer.effect(Notices, make);

/** One reference for every place that provides it, so agents, clients and reactors share one instance. */
export const layerProvided = layer.pipe(Layer.provide(Requests.layer));
