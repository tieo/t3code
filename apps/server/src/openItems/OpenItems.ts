// A user's requests and questions that are still owed an answer, tracked across threads so a
// compaction or a hand-off between sessions cannot lose them. Plain rows, not orchestration events:
// nothing replays them; clients follow the open ones through `subscribeOpen`.
import * as Hex from "effect/encoding/Hex";
import {
  AgendaRemoteBlocker,
  type EnvironmentId,
  MessageId,
  OpenItemId,
  OpenItemKind,
  OpenItemResolution,
  type OpenItemsListResult,
  type OpenItemState,
  type OrchestratorMcpOpenItem,
  openItemWaitUntilInstant,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

/** How much of a message a send between threads records as progress. */
const SEND_NOTE_LENGTH = 200;
/** How many notes before the last one an item keeps, so one wrong note cannot lose the state. */
const EARLIER_NOTES = 3;
/** How many replaced waits an item keeps, so clients can show which etas held. */
const WAIT_HISTORY = 4;
/** How much of the note that stated a wait its history keeps. */
const WAIT_NOTE_LENGTH = 200;
/** How many closed items a list returns when the caller names no limit. */
const DEFAULT_CLOSED_LIMIT = 50;
/**
 * Every client gets the whole live list again on each change, so it is bounded: the oldest open
 * items, each text cut short. `total` still counts them all; agents read every item in full.
 */
export const LIVE_OPEN_LIMIT = 200;
export const LIVE_TEXT_LENGTH = 2_000;

export class OpenItemNotFoundError extends Schema.TaggedError<OpenItemNotFoundError>()(
  "OpenItemNotFoundError",
  { itemId: Schema.String },
) {
  override get message(): string {
    return `No open item has the id ${this.itemId}.`;
  }
}

export class OpenItemClosedError extends Schema.TaggedError<OpenItemClosedError>()(
  "OpenItemClosedError",
  { itemId: Schema.String },
) {
  override get message(): string {
    return `The open item ${this.itemId} is closed. Reopen it before recording progress.`;
  }
}

export class OpenItemWaitInPastError extends Schema.TaggedError<OpenItemWaitInPastError>()(
  "OpenItemWaitInPastError",
  { waitUntil: Schema.String },
) {
  override get message(): string {
    return `waitUntil ${this.waitUntil} is not a real time in the future.`;
  }
}

export class HandoffConflict extends Schema.TaggedError<HandoffConflict>()("HandoffConflict", {
  reason: Schema.Literals(["changed", "unscoped"]),
}) {
  override get message(): string {
    return this.reason === "changed"
      ? "This delivery already records a different request or update."
      : "An earlier request has this message ID without a verified destination.";
  }
}

export class OpenItemsStorageError extends Schema.TaggedError<OpenItemsStorageError>()(
  "OpenItemsStorageError",
  { operation: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not ${this.operation} open items.`;
  }
}

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const OpenItemRow = Schema.Struct({
  remoteBlocker: Schema.NullOr(Schema.fromJsonString(AgendaRemoteBlocker)),
  itemId: OpenItemId,
  text: Schema.String,
  kind: OpenItemKind,
  askerThreadId: ThreadId,
  sourceMessageId: Schema.NullOr(MessageId),
  deliveryMessageId: Schema.NullOr(MessageId),
  blockedOnThreadId: Schema.NullOr(ThreadId),
  createdAt: Schema.String,
  lastProgressAt: Schema.NullOr(Schema.String),
  lastNote: Schema.NullOr(Schema.String),
  waitUntil: Schema.NullOr(Schema.String),
  waitingFor: Schema.NullOr(Schema.String),
  resolution: Schema.NullOr(OpenItemResolution),
  closedAt: Schema.NullOr(Schema.String),
});
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(OpenItemRow));
const NoteRow = Schema.Struct({
  itemId: OpenItemId,
  at: Schema.String,
  byThreadId: Schema.NullOr(ThreadId),
  note: Schema.String,
});
const decodeNoteRows = Schema.decodeUnknownEffect(Schema.Array(NoteRow));
const WaitRow = Schema.Struct({
  itemId: OpenItemId,
  eta: Schema.String,
  statedAt: Schema.String,
  replacedAt: Schema.String,
  note: Schema.String,
});
const decodeWaitRows = Schema.decodeUnknownEffect(Schema.Array(WaitRow));

// Counted in code points, so a cut never splits a surrogate pair.
const cut = (text: string, length: number) => Array.from(text).slice(0, length).join("");

const toItem = ({
  remoteBlocker,
  sourceMessageId,
  deliveryMessageId,
  resolution,
  closedAt,
  waitUntil,
  waitingFor,
  ...row
}: typeof OpenItemRow.Type): OrchestratorMcpOpenItem => ({
  ...row,
  ...(remoteBlocker === null ? {} : { remoteBlocker }),
  ...(sourceMessageId === null ? {} : { sourceMessageId }),
  ...(deliveryMessageId === null ? {} : { deliveryMessageId }),
  ...(waitUntil === null ? {} : { waitUntil }),
  ...(waitingFor === null ? {} : { waitingFor }),
  state: closedAt === null ? "open" : "closed",
  ...(resolution === null ? {} : { resolution }),
  ...(closedAt === null ? {} : { closedAt }),
});

export class OpenItems extends Context.Service<
  OpenItems,
  {
    readonly create: (input: {
      readonly text: string;
      readonly kind: OpenItemKind;
      readonly askerThreadId: ThreadId;
      readonly blockedOnThreadId?: ThreadId | undefined;
      readonly sourceMessageId?: MessageId | undefined;
      readonly deliveryMessageId?: MessageId | undefined;
    }) => Effect.Effect<
      { readonly itemId: OpenItemId; readonly createdAt: string },
      OpenItemsStorageError
    >;
    /** Records the latest progress on an open item; a closed one must be reopened first. */
    readonly progress: (input: {
      readonly itemId: OpenItemId;
      readonly note: string;
      readonly byThreadId: ThreadId;
      /** The thread the item now waits on; the owner stays when none is named. */
      readonly blockedOnThreadId?: ThreadId | undefined;
      /** Each progress states the wait anew: one that names none clears it. */
      readonly waitUntil?: string | undefined;
      readonly waitingFor?: string | undefined;
    }) => Effect.Effect<
      { readonly updatedAt: string },
      OpenItemNotFoundError | OpenItemClosedError | OpenItemWaitInPastError | OpenItemsStorageError
    >;
    /**
     * Closing ends the item's wait. Closing a closed item changes nothing and returns it as it
     * was closed first.
     */
    readonly close: (input: {
      readonly itemId: OpenItemId;
      readonly resolution: OpenItemResolution;
      readonly note?: string | undefined;
    }) => Effect.Effect<OrchestratorMcpOpenItem, OpenItemNotFoundError | OpenItemsStorageError>;
    /** Undoes a close: the item is open again with its progress kept. */
    readonly reopen: (input: {
      readonly itemId: OpenItemId;
    }) => Effect.Effect<OrchestratorMcpOpenItem, OpenItemNotFoundError | OpenItemsStorageError>;
    /**
     * Points the open items that asked from or wait on one thread at another and returns how
     * many; closed items stay with the thread they were closed on.
     */
    readonly moveThread: (input: {
      readonly from: ThreadId;
      readonly to: ThreadId;
    }) => Effect.Effect<number, OpenItemsStorageError>;
    /** The open items now, then again whenever they change, bounded for clients. */
    readonly subscribeChanges: () => ReturnType<typeof PubSub.subscribe<void>>;
    readonly subscribeOpen: () => Stream.Stream<OpenItemsListResult, OpenItemsStorageError>;
    /**
     * Open items oldest first, all of them; closed items newest closed first, up to `limit`.
     * `threadId` matches the thread that asked or the one an item is blocked on.
     */
    readonly list: (input: {
      readonly state: OpenItemState;
      readonly threadId?: ThreadId | undefined;
      readonly limit?: number | undefined;
      readonly itemId?: OpenItemId | undefined;
      readonly itemIds?: ReadonlyArray<OpenItemId> | undefined;
      readonly summary?: boolean | undefined;
      /** Default true; clients get the last note only. */
      readonly earlierNotes?: boolean | undefined;
    }) => Effect.Effect<ReadonlyArray<OrchestratorMcpOpenItem>, OpenItemsStorageError>;
    /**
     * Records the open item a message one thread sent another names: a new item it carries, or
     * progress on the item whose id it gives. A send that names none touches no item, since a
     * message between two threads is no evidence about any one of their items.
     */
    readonly recordSend: (input: {
      readonly senderThreadId: ThreadId;
      readonly targetThreadId: ThreadId;
      readonly targetEnvironmentId?: EnvironmentId | undefined;
      readonly messageId: MessageId;
      readonly message: string;
      readonly openItem?:
        | {
            readonly text: string;
            readonly kind?: OpenItemKind | undefined;
            readonly sourceMessageId?: MessageId | undefined;
          }
        | { readonly itemId: OpenItemId };
    }) => Effect.Effect<
      { readonly openItemId?: OpenItemId },
      OpenItemNotFoundError | OpenItemClosedError | OpenItemsStorageError | HandoffConflict
    >;
  }
>()("t3/openItems/OpenItems") {}

function liveItem(item: OrchestratorMcpOpenItem): OrchestratorMcpOpenItem {
  // Counted in code points, so a cut never splits a surrogate pair.
  const text = Array.from(item.text);
  return text.length <= LIVE_TEXT_LENGTH
    ? item
    : { ...item, text: `${text.slice(0, LIVE_TEXT_LENGTH - 1).join("")}…` };
}

const sameLiveList = (left: OpenItemsListResult, right: OpenItemsListResult) =>
  left.total === right.total &&
  left.items.length === right.items.length &&
  left.items.every((item, index) => {
    const other = right.items[index]!;
    return (
      item.itemId === other.itemId &&
      item.askerThreadId === other.askerThreadId &&
      item.blockedOnThreadId === other.blockedOnThreadId &&
      item.remoteBlocker?.threadId === other.remoteBlocker?.threadId &&
      item.remoteBlocker?.environmentId === other.remoteBlocker?.environmentId &&
      item.lastProgressAt === other.lastProgressAt &&
      item.lastNote === other.lastNote &&
      item.waitUntil === other.waitUntil &&
      item.waitingFor === other.waitingFor &&
      item.waitHistory?.length === other.waitHistory?.length &&
      item.text === other.text
    );
  });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  const storageError = (operation: string) => (cause: unknown) =>
    new OpenItemsStorageError({ operation, cause });
  // One instance serves agents and clients, so a change from either reaches every subscriber.
  const changes = yield* PubSub.sliding<void>(1);
  const changed = PubSub.publish(changes, undefined);

  // A fork-only table, kept out of the numbered migrations so upstream's numbering never collides.
  yield* Effect.all([
    sql`CREATE TABLE IF NOT EXISTS open_items (
      item_id TEXT PRIMARY KEY, text TEXT NOT NULL, kind TEXT NOT NULL,
      asker_thread_id TEXT NOT NULL, blocked_on_thread_id TEXT, source_message_id TEXT,
      created_at TEXT NOT NULL, last_progress_at TEXT, last_progress_by_thread_id TEXT,
      last_note TEXT, resolution TEXT, closed_at TEXT
    )`,
    sql`CREATE INDEX IF NOT EXISTS open_items_asker_idx ON open_items(asker_thread_id, closed_at)`,
    // Every send between two threads looks up the sender's open items on the receiver.
    sql`CREATE INDEX IF NOT EXISTS open_items_blocked_on_idx
      ON open_items(blocked_on_thread_id, closed_at)`,
    sql`CREATE TABLE IF NOT EXISTS open_item_notes (
      item_id TEXT NOT NULL, at TEXT NOT NULL, by_thread_id TEXT, note TEXT NOT NULL
    )`,
    sql`CREATE INDEX IF NOT EXISTS open_item_notes_item_idx ON open_item_notes(item_id)`,
    sql`CREATE TABLE IF NOT EXISTS open_item_waits (
      item_id TEXT NOT NULL, eta TEXT NOT NULL, stated_at TEXT NOT NULL,
      replaced_at TEXT NOT NULL, note TEXT NOT NULL
    )`,
    sql`CREATE INDEX IF NOT EXISTS open_item_waits_item_idx ON open_item_waits(item_id)`,
  ]).pipe(Effect.mapError(storageError("create the table for")));
  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(open_items)`.pipe(
    Effect.mapError(storageError("read the table of")),
  );
  const hasColumn = (column: string) => columns.some(({ name }) => name === column);
  yield* Effect.all([
    hasColumn("remote_blocker")
      ? Effect.void
      : sql`ALTER TABLE open_items ADD COLUMN remote_blocker TEXT`,
    hasColumn("delivery_message_id")
      ? Effect.void
      : sql`ALTER TABLE open_items ADD COLUMN delivery_message_id TEXT`,
    hasColumn("source_thread_id")
      ? Effect.void
      : sql`ALTER TABLE open_items ADD COLUMN source_thread_id TEXT`,
    hasColumn("wait_until") ? Effect.void : sql`ALTER TABLE open_items ADD COLUMN wait_until TEXT`,
    hasColumn("waiting_for")
      ? Effect.void
      : sql`ALTER TABLE open_items ADD COLUMN waiting_for TEXT`,
    // When the current wait was stated and the note that stated it, for its history.
    hasColumn("wait_set_at")
      ? Effect.void
      : sql`ALTER TABLE open_items ADD COLUMN wait_set_at TEXT`,
    hasColumn("wait_note") ? Effect.void : sql`ALTER TABLE open_items ADD COLUMN wait_note TEXT`,
    // Items noted before the history existed start it with their last note.
    sql`
      INSERT INTO open_item_notes (item_id, at, by_thread_id, note)
      SELECT item_id, COALESCE(last_progress_at, created_at), last_progress_by_thread_id, last_note
      FROM open_items
      WHERE last_note IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM open_item_notes n WHERE n.item_id = open_items.item_id)
    `,
  ]).pipe(Effect.mapError(storageError("upgrade the table of")));

  yield* Effect.all([
    sql`CREATE TABLE IF NOT EXISTS agenda_handoffs (
      destination TEXT NOT NULL, thread_id TEXT NOT NULL, message_id TEXT NOT NULL,
      item_id TEXT NOT NULL, digest TEXT NOT NULL,
      PRIMARY KEY(destination, thread_id, message_id)
    ) WITHOUT ROWID`,
    sql`CREATE INDEX IF NOT EXISTS agenda_handoffs_item ON agenda_handoffs(item_id,message_id)`,
    sql`CREATE INDEX IF NOT EXISTS open_items_delivery ON open_items(delivery_message_id)
        WHERE delivery_message_id IS NOT NULL`,
  ]).pipe(Effect.mapError(storageError("prepare handoff receipts for")));

  // Every note an item takes also goes to its history, which keeps the last few.
  const recordNote = (itemId: OpenItemId, at: string, byThreadId: ThreadId | null, note: string) =>
    Effect.all([
      sql`INSERT INTO open_item_notes ${sql.insert({
        item_id: itemId,
        at,
        by_thread_id: byThreadId,
        note,
      })}`,
      sql`
        DELETE FROM open_item_notes WHERE item_id = ${itemId} AND rowid NOT IN (
          SELECT rowid FROM open_item_notes WHERE item_id = ${itemId}
          ORDER BY rowid DESC LIMIT ${EARLIER_NOTES + 1}
        )
      `,
    ]);

  const withEarlierNotes = Effect.fn("OpenItems.withEarlierNotes")(function* (
    items: ReadonlyArray<OrchestratorMcpOpenItem>,
  ) {
    const noted = items.filter((item) => item.lastNote !== null).map((item) => item.itemId);
    if (noted.length === 0) return items;
    const rows = yield* sql`
        SELECT item_id AS "itemId", at, by_thread_id AS "byThreadId", note
        FROM open_item_notes WHERE item_id IN ${sql.in(noted)} ORDER BY rowid DESC
      `.pipe(Effect.flatMap(decodeNoteRows));
    const byItem = new Map<OpenItemId, Array<typeof NoteRow.Type>>();
    for (const row of rows) {
      const notes = byItem.get(row.itemId) ?? [];
      notes.push(row);
      byItem.set(row.itemId, notes);
    }
    return items.map((item) => {
      // The newest row is the last note itself.
      const earlier = (byItem.get(item.itemId) ?? [])
        .slice(1, EARLIER_NOTES + 1)
        .map(({ at, byThreadId, note }) => ({ at, byThreadId, note }));
      return earlier.length === 0 ? item : { ...item, earlierNotes: earlier };
    });
  });

  const withWaitHistory = Effect.fn("OpenItems.withWaitHistory")(function* (
    items: ReadonlyArray<OrchestratorMcpOpenItem>,
  ) {
    const open = items.filter((item) => item.state === "open").map((item) => item.itemId);
    if (open.length === 0) return items;
    const rows = yield* sql`
        SELECT item_id AS "itemId", eta, stated_at AS "statedAt", replaced_at AS "replacedAt", note
        FROM open_item_waits WHERE item_id IN ${sql.in(open)} ORDER BY rowid DESC
      `.pipe(Effect.flatMap(decodeWaitRows));
    if (rows.length === 0) return items;
    const byItem = new Map<OpenItemId, Array<Omit<typeof WaitRow.Type, "itemId">>>();
    for (const { itemId, ...wait } of rows) {
      const waits = byItem.get(itemId) ?? [];
      waits.push(wait);
      byItem.set(itemId, waits);
    }
    return items.map((item) => {
      const waits = byItem.get(item.itemId);
      return waits === undefined ? item : { ...item, waitHistory: waits };
    });
  });

  const byCreation = sql`ORDER BY created_at, rowid`;
  // Older handoffs put the receiver's agent message in source_message_id. Only an
  // original user message still present in the asking thread is evidence of origin.
  const selectCurrent = (
    where: ReturnType<typeof sql.and>,
    order: typeof byCreation = byCreation,
  ) =>
    sql`
      SELECT item_id AS "itemId", text, kind, asker_thread_id AS "askerThreadId",
        remote_blocker AS "remoteBlocker",blocked_on_thread_id AS "blockedOnThreadId", created_at AS "createdAt",
        CASE WHEN EXISTS (
          SELECT 1 FROM orchestration_v2_projection_messages AS m
          WHERE m.message_id = source_message_id AND m.thread_id = asker_thread_id
            AND m.role = 'user' AND json_extract(m.payload_json, '$.createdBy') = 'user'
        ) THEN source_message_id END AS "sourceMessageId",
        delivery_message_id AS "deliveryMessageId",
        last_progress_at AS "lastProgressAt", last_note AS "lastNote",
        wait_until AS "waitUntil", waiting_for AS "waitingFor", resolution,
        closed_at AS "closedAt"
      FROM open_items WHERE ${where} ${order}
    `.pipe(
      Effect.flatMap(decodeRows),
      Effect.map((rows) => rows.map(toItem)),
    );
  const selectLast = (where: ReturnType<typeof sql.and>, order?: typeof byCreation) =>
    selectCurrent(where, order).pipe(Effect.flatMap(withWaitHistory));
  const select = (where: ReturnType<typeof sql.and>, order?: typeof byCreation) =>
    selectLast(where, order).pipe(Effect.flatMap(withEarlierNotes));

  /**
   * Records one progress note on an open item, in one transaction with its history. `set` adds
   * the columns a caller states anew, such as the owner. `wait` is the wait it states anew, or
   * undefined to leave the wait as it is; a different one moves the old wait to its history.
   */
  const noColumns = sql``;
  const recordProgress = (
    itemId: OpenItemId,
    at: string,
    byThreadId: ThreadId,
    note: string,
    set: typeof noColumns,
    wait?: { readonly waitUntil: string | null; readonly waitingFor: string | null },
  ) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const [found] = yield* sql<{
          readonly closedAt: string | null;
          readonly waitUntil: string | null;
          readonly waitSetAt: string | null;
          readonly waitNote: string | null;
          readonly lastProgressAt: string | null;
          readonly createdAt: string;
        }>`
          SELECT closed_at AS "closedAt", wait_until AS "waitUntil", wait_set_at AS "waitSetAt",
            wait_note AS "waitNote", last_progress_at AS "lastProgressAt", created_at AS "createdAt"
          FROM open_items WHERE item_id = ${itemId}
        `;
        if (found === undefined) return yield* new OpenItemNotFoundError({ itemId });
        if (found.closedAt !== null) return yield* new OpenItemClosedError({ itemId });
        const waitChanged = wait !== undefined && wait.waitUntil !== found.waitUntil;
        const waitColumns =
          wait === undefined
            ? noColumns
            : waitChanged
              ? sql`, wait_until = ${wait.waitUntil}, waiting_for = ${wait.waitingFor},
                  wait_set_at = ${wait.waitUntil === null ? null : at},
                  wait_note = ${wait.waitUntil === null ? null : cut(note, WAIT_NOTE_LENGTH)}`
              : sql`, waiting_for = ${wait.waitingFor}`;
        yield* sql`
          UPDATE open_items
          SET last_progress_at = ${at}, last_note = ${note},
            last_progress_by_thread_id = ${byThreadId}${set}${waitColumns}
          WHERE item_id = ${itemId}
        `;
        if (waitChanged && found.waitUntil !== null) {
          yield* sql`INSERT INTO open_item_waits ${sql.insert({
            item_id: itemId,
            eta: found.waitUntil,
            // Waits stated before the history existed date from the item's last progress.
            stated_at: found.waitSetAt ?? found.lastProgressAt ?? found.createdAt,
            replaced_at: at,
            note: found.waitNote ?? "",
          })}`;
          yield* sql`
            DELETE FROM open_item_waits WHERE item_id = ${itemId} AND rowid NOT IN (
              SELECT rowid FROM open_item_waits WHERE item_id = ${itemId}
              ORDER BY rowid DESC LIMIT ${WAIT_HISTORY}
            )
          `;
        }
        yield* recordNote(itemId, at, byThreadId, note);
      }),
    );

  const insertRequest = Effect.fn("Agenda.insertRequest")(
    function* (
      input: Parameters<OpenItems["Service"]["create"]>[0] & {
        remoteBlocker?: typeof AgendaRemoteBlocker.Type | undefined;
      },
    ) {
      const itemId = OpenItemId.make(`open-item:${yield* random.uuidV4()}`);
      const createdAt = yield* now;
      yield* sql`INSERT INTO open_items ${sql.insert({
        item_id: itemId,
        text: input.text,
        kind: input.kind,
        asker_thread_id: input.askerThreadId,
        blocked_on_thread_id: input.blockedOnThreadId ?? null,
        remote_blocker: input.remoteBlocker ? encodeJson(input.remoteBlocker) : null,
        source_message_id: input.sourceMessageId ?? null,
        delivery_message_id: input.deliveryMessageId ?? null,
        source_thread_id: input.sourceMessageId ? input.askerThreadId : null,
        created_at: createdAt,
      })}`;
      return { itemId, createdAt };
    },
    Effect.mapError(storageError("create")),
  );

  const create = Effect.fn("Agenda.createRequest")(function* (
    input: Parameters<typeof insertRequest>[0],
  ) {
    const created = yield* insertRequest(input);
    yield* changed;
    return created;
  });

  const progress = Effect.fn("OpenItems.progress")(function* ({
    itemId,
    note,
    byThreadId,
    blockedOnThreadId,
    waitUntil,
    waitingFor,
  }: Parameters<OpenItems["Service"]["progress"]>[0]) {
    const updatedAt = yield* now;
    const waitUntilAt = waitUntil === undefined ? null : openItemWaitUntilInstant(waitUntil);
    if (waitUntil !== undefined && (waitUntilAt === null || waitUntilAt <= updatedAt)) {
      return yield* new OpenItemWaitInPastError({ waitUntil });
    }
    yield* recordProgress(
      itemId,
      updatedAt,
      byThreadId,
      note,
      blockedOnThreadId === undefined
        ? noColumns
        : sql`, blocked_on_thread_id = ${blockedOnThreadId}, remote_blocker = NULL`,
      { waitUntil: waitUntilAt, waitingFor: waitingFor ?? null },
    ).pipe(
      Effect.catchTags({
        SqlError: (cause) => Effect.fail(storageError("record progress on")(cause)),
      }),
    );
    yield* changed;
    return { updatedAt };
  });

  const close = Effect.fn("OpenItems.close")(function* ({
    itemId,
    resolution,
    note,
  }: Parameters<OpenItems["Service"]["close"]>[0]) {
    const closedAt = yield* now;
    // A closing note is the item's last word, so it shows where a list reads its notes.
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql`
            UPDATE open_items
            SET resolution = ${resolution}, closed_at = ${closedAt},
              last_note = COALESCE(${note ?? null}, last_note),
              wait_until = NULL, waiting_for = NULL, wait_set_at = NULL, wait_note = NULL
            WHERE item_id = ${itemId} AND closed_at IS NULL
            RETURNING item_id
          `;
          if (rows.length > 0 && note !== undefined) {
            yield* recordNote(itemId, closedAt, null, note);
          }
        }),
      )
      .pipe(Effect.mapError(storageError("close")));
    const [item] = yield* select(sql.and([sql`item_id = ${itemId}`])).pipe(
      Effect.mapError(storageError("close")),
    );
    if (item === undefined) return yield* new OpenItemNotFoundError({ itemId });
    yield* changed;
    return item;
  });

  const reopen = Effect.fn("OpenItems.reopen")(function* ({
    itemId,
  }: Parameters<OpenItems["Service"]["reopen"]>[0]) {
    yield* sql`
      UPDATE open_items SET resolution = NULL, closed_at = NULL WHERE item_id = ${itemId}
    `.pipe(Effect.mapError(storageError("reopen")));
    const [item] = yield* select(sql.and([sql`item_id = ${itemId}`])).pipe(
      Effect.mapError(storageError("reopen")),
    );
    if (item === undefined) return yield* new OpenItemNotFoundError({ itemId });
    yield* changed;
    return item;
  });

  const list = Effect.fn("OpenItems.list")(
    function* ({
      state,
      threadId,
      limit,
      earlierNotes,
      itemId,
      itemIds,
      summary,
    }: Parameters<OpenItems["Service"]["list"]>[0]) {
      if (itemIds?.length === 0) return [];
      const read = summary ? selectCurrent : earlierNotes === false ? selectLast : select;
      return yield* read(
        sql.and([
          ...(itemId === undefined ? [] : [sql`item_id = ${itemId}`]),
          ...(itemIds === undefined ? [] : [sql`item_id IN ${sql.in(itemIds)}`]),
          state === "open" ? sql`closed_at IS NULL` : sql`closed_at IS NOT NULL`,
          ...(threadId === undefined
            ? []
            : [sql`(asker_thread_id = ${threadId} OR blocked_on_thread_id = ${threadId})`]),
        ]),
        state === "open"
          ? undefined
          : sql`ORDER BY closed_at DESC, rowid DESC LIMIT ${limit ?? DEFAULT_CLOSED_LIMIT}`,
      );
    },
    Effect.mapError(storageError("list")),
  );

  const recordSend = Effect.fn("Agenda.recordHandoff")(
    function* (input: Parameters<OpenItems["Service"]["recordSend"]>[0]) {
      const work = input.openItem;
      if (!work) return {};
      const { senderThreadId, targetThreadId, messageId, message } = input;
      const destination = encodeJson(input.targetEnvironmentId ?? null);
      const payload = encodeJson([
        senderThreadId,
        message,
        "itemId" in work
          ? [work.itemId]
          : [work.text, work.kind ?? "request", work.sourceMessageId ?? null],
      ]);
      const digest = yield* Effect.tryPromise({
        try: () => crypto.subtle.digest("SHA-256", new TextEncoder().encode(payload)),
        catch: storageError("fingerprint handoffs for"),
      }).pipe(Effect.map((bytes) => Hex.encode(new Uint8Array(bytes))));
      const result = yield* sql.withTransaction(
        Effect.gen(function* () {
          const [receipt] = yield* sql<{ item_id: OpenItemId; digest: string }>`
          SELECT item_id,digest FROM agenda_handoffs WHERE destination=${destination}
          AND thread_id=${targetThreadId} AND message_id=${messageId}`;
          if (receipt) {
            if (receipt.digest !== digest) return yield* new HandoffConflict({ reason: "changed" });
            return { id: receipt.item_id, replay: true };
          }
          // Older sends lack a host and an immutable destination. A moved owner cannot establish either.
          const [legacy] =
            yield* sql`SELECT 1 FROM open_items o WHERE delivery_message_id=${messageId}
          AND NOT EXISTS (SELECT 1 FROM agenda_handoffs h WHERE h.item_id=o.item_id AND h.message_id=o.delivery_message_id)
          LIMIT 1`;
          if (legacy) return yield* new HandoffConflict({ reason: "unscoped" });
          let id: OpenItemId;
          if ("itemId" in work) {
            id = work.itemId;
            yield* recordProgress(
              id,
              yield* now,
              senderThreadId,
              cut(message, SEND_NOTE_LENGTH),
              noColumns,
            );
          } else {
            id = (yield* insertRequest({
              text: work.text,
              kind: work.kind ?? "request",
              askerThreadId: senderThreadId,
              ...(input.targetEnvironmentId === undefined
                ? { blockedOnThreadId: targetThreadId }
                : {
                    remoteBlocker: {
                      environmentId: input.targetEnvironmentId,
                      threadId: targetThreadId,
                    },
                  }),
              sourceMessageId: work.sourceMessageId,
              deliveryMessageId: messageId,
            })).itemId;
          }
          yield* sql`INSERT INTO agenda_handoffs (destination,thread_id,message_id,item_id,digest)
          VALUES (${destination},${targetThreadId},${messageId},${id},${digest})`;
          return { id, replay: false };
        }),
      );
      if (!result.replay) yield* changed;
      return { openItemId: result.id };
    },
    Effect.mapError((error) =>
      error._tag === "HandoffConflict" ||
      error._tag === "OpenItemsStorageError" ||
      error._tag === "OpenItemNotFoundError" ||
      error._tag === "OpenItemClosedError"
        ? error
        : storageError("record a send in")(error),
    ),
  );

  const moveThread = Effect.fn("OpenItems.moveThread")(
    function* ({ from, to }: Parameters<OpenItems["Service"]["moveThread"]>[0]) {
      const moved = yield* sql.withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM open_items
            WHERE closed_at IS NULL
              AND (asker_thread_id = ${from} OR blocked_on_thread_id = ${from})
          `;
          yield* sql`
            UPDATE open_items SET asker_thread_id = ${to},
             source_thread_id=CASE WHEN source_message_id IS NOT NULL THEN COALESCE(source_thread_id,asker_thread_id) END
            WHERE closed_at IS NULL AND asker_thread_id = ${from}
          `;
          yield* sql`
            UPDATE open_items SET blocked_on_thread_id = ${to}
            WHERE closed_at IS NULL AND blocked_on_thread_id = ${from}
          `;
          return rows[0]?.count ?? 0;
        }),
      );
      if (moved > 0) yield* changed;
      return moved;
    },
    Effect.mapError(storageError("move a thread's items in")),
  );

  // Subscribed before the first list, so a change made while it runs is never missed.
  const subscribeOpen = () =>
    Stream.unwrap(
      Effect.map(PubSub.subscribe(changes), (subscription) =>
        Stream.fromSubscription(subscription).pipe(
          Stream.prepend([undefined]),
          Stream.mapEffect(() => list({ state: "open", earlierNotes: false })),
          Stream.map((items): OpenItemsListResult => ({
            items: items.slice(0, LIVE_OPEN_LIMIT).map(liveItem),
            total: items.length,
          })),
          Stream.changesWith(sameLiveList),
        ),
      ),
    );

  return OpenItems.of({
    create,
    progress,
    close,
    reopen,
    list,
    moveThread,
    subscribeChanges: Effect.fn("OpenItems.subscribeChanges")(() => PubSub.subscribe(changes)),
    subscribeOpen,
    recordSend,
  });
});

export const layer = Layer.effect(OpenItems, make);
