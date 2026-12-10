// What agents tell the user through `tell_user`, and what became of it: delivered to a client,
// seen on screen, done. Plain rows like open items, not orchestration events. A read is recorded
// here and never wakes an agent; agents see it in the results of their next calls.
import {
  type InfoItem,
  InfoItemEtaChange,
  InfoItemEtaKind,
  InfoItemId,
  InfoItemKind,
  InfoItemSource,
  InfoItemStep,
  type InfoItemsListResult,
  type InfoItemsLiveEvent,
  type InfoItemState,
  type InfoMissRate,
  MessageId,
  OpenItemId,
  RunId,
  ThreadId,
  ThreadDigest,
  ZenDigestDecided,
  type ZenDigestRunFailure,
  type TellUserInput,
  tellUserRefusal,
  isWebUrl,
  openItemWaitUntilInstant,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as OpenItems from "../openItems/OpenItems.ts";

/** Clients get the whole live list again on each change, so it is bounded. */
const LIVE_INFO_LIMIT = 200;
/** Digests are bigger than items, so fewer ride on the stream: the newest threads' cards. */
const LIVE_DIGEST_LIMIT = 100;
/** A digest is kept this long after its run ended. */
const DIGEST_KEPT_DAYS = 7;
/** Headlines of an earlier digest carried into the next one as context. */
const EARLIER_HEADLINES = 6;
/** A seen result without a request stays listed this long, so it does not vanish mid-glance. */
const SEEN_KEPT_HOURS = 24;
/** Earlier items of a key a slot shows on click. */
const EARLIER_LIMIT = 3;
const ETA_HISTORY_LIMIT = 6;
/** The quote of a turn's last message a request card shows. */
const TURN_END_QUOTE_LENGTH = 400;
/**
 * One result check at the check models' list price (GPT-6 Luna and Claude Haiku 5.5 alike: $0.10
 * per million input tokens, $0.50 per million output), counted uncached: Codex's fixed prefix of about 11.3k tokens,
 * the check prompt of at most about 1.9k, and an answer of about 150.
 */
const RESULT_CHECK_COST_USD = 0.0014;
/** What one model's result checks may cost in 24 hours, in USD. */
export const RESULT_CHECK_BUDGET_USD = 0.5;
/** Result checks one model's turns may cost in 24 hours; beyond it its turns go unchecked. */
export const RESULT_CHECKS_PER_DAY = Math.floor(RESULT_CHECK_BUDGET_USD / RESULT_CHECK_COST_USD);
/** How long finished rows are kept. */
const KEEP_DAYS = 30;
/** Rows each key keeps past that, for its history and how long its runs took. */
const KEEP_PER_KEY = 10;
/** Result turns a model's miss rate is read over. */
const RATE_WINDOW = 100;
/** Below this many result turns a rate says nothing. */
const RATE_MIN_TURNS = 10;
const SHOW_ABOVE = 0.1;
const FELT_MISSES_PER_DAY = 3;
const HIDE_BELOW = 0.05;
const HIDE_AFTER_DAYS = 7;
/** Earlier runs of a key needed before T3 estimates how long the next one takes. */
const DURATION_HISTORY_MIN = 2;

/** The kinds that answer an open item. */
type AboutKind = Exclude<InfoItemKind, "status" | "secret">;

/** A session's one status lives under its own key, so a newer status replaces the older. */
const statusKey = (threadId: ThreadId) => `status:${threadId}`;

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
});
type Row = typeof Row.Type;
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row));
const decodeOptions = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);
const decodeEtaHistory = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(InfoItemEtaChange)),
);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeDigestBody = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      asks: Schema.Array(Schema.Struct({ id: Schema.String, messageId: MessageId })),
      parts: ThreadDigest.fields.parts,
      blocks: ThreadDigest.fields.blocks,
      decided: Schema.optional(ZenDigestDecided),
      title: ThreadDigest.fields.title,
      startedByHim: ThreadDigest.fields.startedByHim,
      context: ThreadDigest.fields.context,
      contextMissing: ThreadDigest.fields.contextMissing,
      runFailure: ThreadDigest.fields.runFailure,
      followUpOf: ThreadDigest.fields.followUpOf,
    }),
  ),
);
const decodeMessageIds = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(MessageId)));

interface DigestRow {
  readonly threadId: ThreadId;
  readonly runId: string;
  readonly status: ThreadDigest["status"];
  readonly createdAt: string;
  readonly model: string | null;
  readonly messageIdsJson: string;
  readonly payloadJson: string | null;
}

/** What identifies a digest row's state: it changes with every begin and every finish. */
const digestRowKey = (row: DigestRow) => `${row.runId}|${row.status}|${row.createdAt}`;

const toDigest = (row: DigestRow): ThreadDigest => {
  const body = row.payloadJson === null ? undefined : decodeDigestBody(row.payloadJson);
  const messageIds = decodeMessageIds(row.messageIdsJson);
  // A ready digest whose body cannot be read is a failed one, never a guessed one.
  const readable = row.status !== "ready" || body?._tag === "Some";
  return {
    threadId: row.threadId,
    runId: RunId.make(row.runId),
    status: readable ? row.status : "failed",
    messageIds: messageIds._tag === "Some" ? messageIds.value : [],
    asks: body?._tag === "Some" ? body.value.asks : [],
    parts: body?._tag === "Some" ? body.value.parts : [],
    blocks: body?._tag === "Some" ? body.value.blocks : [],
    ...(body?._tag === "Some" && body.value.decided !== undefined
      ? { decided: body.value.decided }
      : {}),
    ...(body?._tag === "Some" && body.value.title !== undefined ? { title: body.value.title } : {}),
    ...(body?._tag === "Some" && body.value.followUpOf !== undefined
      ? { followUpOf: body.value.followUpOf }
      : {}),
    ...(body?._tag === "Some" && body.value.runFailure !== undefined
      ? { runFailure: body.value.runFailure }
      : {}),
    ...(body?._tag === "Some" && body.value.contextMissing !== undefined
      ? { contextMissing: body.value.contextMissing }
      : {}),
    ...(body?._tag === "Some" && body.value.context !== undefined
      ? { context: body.value.context }
      : {}),
    ...(body?._tag === "Some" && body.value.startedByHim !== undefined
      ? { startedByHim: body.value.startedByHim }
      : {}),
    ...(row.model === null ? {} : { model: row.model }),
    createdAt: row.createdAt,
  };
};

const stateOf = (row: Pick<Row, "doneAt" | "seenAt" | "deliveredAt">): InfoItemState =>
  row.doneAt !== null
    ? "done"
    : row.seenAt !== null
      ? "seen"
      : row.deliveredAt !== null
        ? "delivered"
        : "stored";

const toItem = (row: Row): InfoItem => {
  const options = row.optionsJson === null ? undefined : decodeOptions(row.optionsJson);
  const history = row.etaHistoryJson === null ? undefined : decodeEtaHistory(row.etaHistoryJson);
  return {
    itemId: row.itemId,
    kind: row.kind,
    text: row.text,
    source: row.source,
    threadId: row.threadId,
    ...(row.about === null ? {} : { about: row.about }),
    ...(row.key === null ? {} : { key: row.key }),
    ...(options?._tag === "Some" ? { options: options.value } : {}),
    ...(row.url === null ? {} : { url: row.url }),
    ...(row.step === null ? {} : { step: row.step }),
    ...(row.eta === null || row.etaKind === null ? {} : { eta: row.eta, etaKind: row.etaKind }),
    ...(history?._tag === "Some" && history.value.length > 0 ? { etaHistory: history.value } : {}),
    state: stateOf(row),
    createdAt: row.createdAt,
    ...(row.deliveredAt === null ? {} : { deliveredAt: row.deliveredAt }),
    ...(row.seenAt === null ? {} : { seenAt: row.seenAt }),
    ...(row.doneAt === null ? {} : { doneAt: row.doneAt }),
    ...(row.answer === null ? {} : { answer: row.answer }),
  };
};

const median = (values: ReadonlyArray<number>) => {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
};

/** How long each finished run of a key took, from its first item to the one that ended it. */
function keyRunDurations(
  rows: ReadonlyArray<{ readonly createdAt: string; readonly endedAt: string | null }>,
): Array<number> {
  const durations: Array<number> = [];
  let startedAt: number | null = null;
  for (const row of rows) {
    const at = Date.parse(row.createdAt);
    startedAt ??= at;
    if (row.endedAt !== null) {
      durations.push(at - startedAt);
      startedAt = null;
    }
  }
  return durations;
}

/** Whether inferred items of a model show, given its rate now and since when it stayed low. */
function nextShowing(input: {
  readonly showing: boolean;
  readonly resultTurns: number;
  readonly misses: number;
  readonly feltMissesToday: number;
  readonly lowSince: string | null;
  readonly now: string;
}): { readonly showing: boolean; readonly lowSince: string | null } {
  const rate = input.resultTurns === 0 ? 0 : input.misses / input.resultTurns;
  if (!input.showing) {
    const on =
      (input.resultTurns >= RATE_MIN_TURNS && rate > SHOW_ABOVE) ||
      input.feltMissesToday >= FELT_MISSES_PER_DAY;
    return { showing: on, lowSince: null };
  }
  if (rate >= HIDE_BELOW) return { showing: true, lowSince: null };
  const lowSince = input.lowSince ?? input.now;
  const lowFor = Date.parse(input.now) - Date.parse(lowSince);
  return lowFor >= HIDE_AFTER_DAYS * 24 * 60 * 60 * 1000
    ? { showing: false, lowSince: null }
    : { showing: true, lowSince };
}

/** An eta and who set it: only an agent's own counts against it when it passes. */
interface Eta {
  readonly eta: string;
  readonly etaKind: InfoItemEtaKind;
  readonly source: "agent" | "t3";
}

export interface OwedOverdue {
  readonly itemId: OpenItemId;
  readonly text: string;
  readonly ownerThreadId: ThreadId;
  readonly waitUntil: string;
}

export interface TellInput {
  readonly threadId: ThreadId | null;
  readonly input: TellUserInput;
  /** An end T3 knows from its own data, used when the agent names none. */
  readonly knownEta?: string | undefined;
  /** The model of the calling thread, so its overdue slots count against it. */
  readonly model?: string | undefined;
  readonly source?: "agent" | "t3" | undefined;
}

export class InfoItems extends Context.Service<
  InfoItems,
  {
    readonly tell: (input: TellInput) => Effect.Effect<
      {
        readonly itemId: InfoItemId;
        readonly state: InfoItemState;
        readonly answers?: OpenItemId;
        readonly replaced?: { readonly itemId: InfoItemId; readonly state: InfoItemState };
        readonly eta?: string;
        readonly etaKind?: InfoItemEtaKind;
      },
      InfoItemRefusedError | InfoItemsStorageError
    >;
    /** Ends a keyed state, as the user dismissing its slot or T3 seeing it over. */
    readonly endKey: (key: string) => Effect.Effect<void, InfoItemsStorageError>;
    readonly markDelivered: (
      itemIds: ReadonlyArray<InfoItemId>,
    ) => Effect.Effect<number, InfoItemsStorageError>;
    readonly markSeen: (
      itemIds: ReadonlyArray<InfoItemId>,
    ) => Effect.Effect<number, InfoItemsStorageError>;
    readonly markDone: (
      itemIds: ReadonlyArray<InfoItemId>,
    ) => Effect.Effect<number, InfoItemsStorageError>;
    /** Records the option the user picked; the caller hands it to the thread. */
    readonly answer: (
      itemId: InfoItemId,
      option: string,
    ) => Effect.Effect<
      { readonly threadId: ThreadId | null },
      InfoItemRefusedError | InfoItemsStorageError
    >;
    /** The user says an inferred item was no result: hidden, and counted against the check. */
    readonly notAResult: (itemId: InfoItemId) => Effect.Effect<void, InfoItemsStorageError>;
    readonly listLive: (options?: {
      /** Whether the thread digests ride along; they are large, so a subscriber asks for them. */
      readonly digests?: boolean;
    }) => Effect.Effect<InfoItemsListResult, InfoItemsStorageError>;
    readonly subscribeLive: (options?: {
      readonly digests?: boolean;
    }) => Stream.Stream<InfoItemsLiveEvent, InfoItemsStorageError>;
    /** What became of each item answering these open items, newest first. */
    readonly statesAbout: (
      itemIds: ReadonlyArray<OpenItemId>,
    ) => Effect.Effect<
      ReadonlyMap<
        OpenItemId,
        ReadonlyArray<{ itemId: InfoItemId; kind: AboutKind; state: InfoItemState }>
      >,
      InfoItemsStorageError
    >;
    /** Records a finished turn: whether it called `tell_user`, and the start of its last message. */
    readonly recordTurnEnd: (input: {
      readonly runId: string;
      readonly threadId: ThreadId;
      readonly model: string;
      readonly told: boolean;
      readonly lastMessage: string;
    }) => Effect.Effect<void, InfoItemsStorageError>;
    /** The shadow check's verdict on a turn that did not tell; a miss may carry what it inferred. */
    readonly recordLabel: (input: {
      readonly runId: string;
      readonly label: "miss" | "no_miss";
      readonly inferred?: { readonly kind: "result" | "failure"; readonly text: string };
    }) => Effect.Effect<{ readonly itemId: InfoItemId } | null, InfoItemsStorageError>;
    /** A miss the user felt: a status question, or a slot past its eta. */
    readonly recordFeltMiss: (
      model: string,
      reason: string,
    ) => Effect.Effect<void, InfoItemsStorageError>;
    /** The previous finished turn of a thread before this run, if it told nothing. */
    readonly previousTurnUntold: (
      threadId: ThreadId,
      runId: string,
    ) => Effect.Effect<{ readonly model: string } | null, InfoItemsStorageError>;
    /**
     * Slots past their own eta and open items past their waitUntil that were not alerted yet.
     * Listing claims nothing; `claimOverdue` does once the alert went out. A wait that had already
     * passed when this store first ran is never listed.
     */
    readonly overdue: () => Effect.Effect<
      {
        readonly slots: ReadonlyArray<InfoItem>;
        readonly owed: ReadonlyArray<OwedOverdue>;
      },
      InfoItemsStorageError
    >;
    /**
     * Records these as alerted, so they are not listed again: a slot once, an open item once per
     * waitUntil value. A claimed slot counts as a felt miss against its model.
     */
    readonly claimOverdue: (input: {
      readonly slots: ReadonlyArray<InfoItemId>;
      readonly owed: ReadonlyArray<Pick<OwedOverdue, "itemId" | "waitUntil">>;
    }) => Effect.Effect<void, InfoItemsStorageError>;
    /** A sign-in card that closed unanswered: kept as the thread's one secret item. */
    readonly recordLapsedSecret: (input: {
      readonly threadId: ThreadId;
      readonly label: string;
      readonly url?: string | undefined;
    }) => Effect.Effect<void, InfoItemsStorageError>;
    /** The thread's next sign-in was answered: its lapsed one is done. */
    readonly endLapsedSecrets: (threadId: ThreadId) => Effect.Effect<void, InfoItemsStorageError>;
    /** The session and sign-in a lapsed sign-in asks again for; refused once it is finished. */
    readonly secretToRetry: (
      itemId: InfoItemId,
    ) => Effect.Effect<
      { readonly threadId: ThreadId; readonly label: string },
      InfoItemRefusedError | InfoItemsStorageError
    >;
    /** Phone steps whose eta passed: the session named when it would be over. */
    readonly endPastPhoneSteps: () => Effect.Effect<void, InfoItemsStorageError>;
    /**
     * The session was archived or deleted: its lapsed sign-ins and phone steps end. Those an
     * archive ended come back with restoreThread; a delete is final.
     */
    readonly endThread: (
      threadId: ThreadId,
      reason: "archived" | "deleted",
    ) => Effect.Effect<void, InfoItemsStorageError>;
    /**
     * The session was unarchived: what its archive ended comes back, unless it was answered,
     * replaced or passed its eta since.
     */
    readonly restoreThread: (threadId: ThreadId) => Effect.Effect<void, InfoItemsStorageError>;
    readonly missRates: () => Effect.Effect<ReadonlyArray<InfoMissRate>, InfoItemsStorageError>;
    /**
     * Takes one of the day's result checks for this turn's model; false when the turn was checked
     * already or its model used up its checks of the last 24 hours.
     */
    readonly claimCheck: (runId: string) => Effect.Effect<boolean, InfoItemsStorageError>;
    /** Which model answered a claimed check. */
    readonly recordCheckModel: (input: {
      readonly runId: string;
      readonly model: string;
    }) => Effect.Effect<void, InfoItemsStorageError>;
    /** Whether a slot for this limit should be written: none yet, or its reset moved. */
    readonly limitSlotNeeded: (
      key: string,
      eta: string,
    ) => Effect.Effect<boolean, InfoItemsStorageError>;
    /**
     * Records that a thread's run completed and its digest is being made. False when the run was
     * recorded already or a newer run's digest holds the thread: the digest is not made.
     */
    readonly beginDigest: (input: {
      readonly threadId: ThreadId;
      readonly runId: string;
      readonly endedAt: string;
      readonly messageIds: ReadonlyArray<MessageId>;
    }) => Effect.Effect<boolean, InfoItemsStorageError>;
    /**
     * Records that a thread's run was not digested on purpose, so its card reads "no summary
     * coming" instead of waiting. The same rule as beginDigest decides which run holds the thread.
     */
    readonly skipDigest: (input: {
      readonly threadId: ThreadId;
      readonly runId: string;
      readonly endedAt: string;
    }) => Effect.Effect<boolean, InfoItemsStorageError>;
    /**
     * Records that a thread's run failed or was interrupted: a failed digest that says why, so its
     * card reads what happened. The same rule as beginDigest decides which run holds the thread.
     */
    readonly failRunDigest: (input: {
      readonly threadId: ThreadId;
      readonly runId: string;
      readonly endedAt: string;
      readonly failure: ZenDigestRunFailure;
    }) => Effect.Effect<boolean, InfoItemsStorageError>;
    /** The digests still waiting for an answer, oldest first: after a restart nothing makes them. */
    readonly pendingDigests: () => Effect.Effect<
      ReadonlyArray<{
        readonly threadId: ThreadId;
        readonly runId: string;
        readonly endedAt: string;
      }>,
      InfoItemsStorageError
    >;
    /**
     * The thread's ready digest of an earlier run that ended after `since`: what a later digest of
     * the same unread window carries as context. Null when none holds.
     */
    readonly earlierDigest: (
      threadId: ThreadId,
      input: { readonly before: string; readonly since: string | null },
    ) => Effect.Effect<
      {
        readonly title: string | undefined;
        readonly headlines: ReadonlyArray<string>;
        readonly messageIds: ReadonlyArray<MessageId>;
      } | null,
      InfoItemsStorageError
    >;
    /**
     * Stores the model's answer for the run, or marks it failed. Dropped (false) unless the run's
     * digest is still the thread's pending one: a newer run's, or an earlier answer, wins.
     */
    readonly finishDigest: (
      input:
        | { readonly runId: string; readonly status: "failed" }
        | {
            readonly runId: string;
            readonly status: "ready";
            readonly model: string | undefined;
            readonly digest: Pick<
              ThreadDigest,
              | "asks"
              | "parts"
              | "blocks"
              | "decided"
              | "title"
              | "startedByHim"
              | "context"
              | "contextMissing"
              | "followUpOf"
            >;
          },
    ) => Effect.Effect<boolean, InfoItemsStorageError>;
    /** His open requests the thread asked or owes, oldest first, up to `limit`. */
    readonly openRequests: (
      threadId: ThreadId,
      limit: number,
    ) => Effect.Effect<
      ReadonlyArray<{ readonly at: string; readonly text: string }>,
      InfoItemsStorageError
    >;
    /** The thread's open decision created before `before`, the newest one. */
    readonly openDecision: (
      threadId: ThreadId,
      before: string,
    ) => Effect.Effect<
      {
        readonly itemId: InfoItemId;
        readonly text: string;
        readonly options: ReadonlyArray<string>;
      } | null,
      InfoItemsStorageError
    >;
    /** Drops finished rows older than a month; each key and thread keeps what it still reads. */
    readonly prune: () => Effect.Effect<
      { readonly items: number; readonly turns: number },
      InfoItemsStorageError
    >;
  }
>()("t3/infoItems/InfoItems") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const openItems = yield* OpenItems.OpenItems;
  const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  const storageError = (operation: string) => (cause: unknown) =>
    new InfoItemsStorageError({ operation, cause });
  const changes = yield* PubSub.sliding<void>(1);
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
    sql`CREATE TABLE IF NOT EXISTS info_turns (
      run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, model TEXT NOT NULL,
      ended_at TEXT NOT NULL, told INTEGER NOT NULL, last_message TEXT NOT NULL,
      label TEXT, false_positive INTEGER NOT NULL DEFAULT 0
    )`,
    sql`CREATE INDEX IF NOT EXISTS info_turns_thread_idx ON info_turns(thread_id, ended_at)`,
    sql`CREATE INDEX IF NOT EXISTS info_turns_model_idx ON info_turns(model, ended_at)`,
    sql`CREATE TABLE IF NOT EXISTS info_felt_misses (
      model TEXT NOT NULL, at TEXT NOT NULL, reason TEXT NOT NULL
    )`,
    sql`CREATE INDEX IF NOT EXISTS info_felt_misses_idx ON info_felt_misses(model, at)`,
    sql`CREATE TABLE IF NOT EXISTS info_models (
      model TEXT PRIMARY KEY, showing INTEGER NOT NULL, since TEXT, low_since TEXT
    )`,
    sql`CREATE TABLE IF NOT EXISTS info_owed_alerts (
      item_id TEXT PRIMARY KEY, wait_until TEXT NOT NULL
    )`,
    sql`CREATE TABLE IF NOT EXISTS info_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
    sql`CREATE TABLE IF NOT EXISTS thread_digests (
      thread_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, status TEXT NOT NULL,
      ended_at TEXT NOT NULL, created_at TEXT NOT NULL, model TEXT,
      message_ids_json TEXT NOT NULL, payload_json TEXT
    )`,
    sql`CREATE INDEX IF NOT EXISTS thread_digests_run_idx ON thread_digests(run_id)`,
    sql`CREATE INDEX IF NOT EXISTS thread_digests_ended_idx ON thread_digests(ended_at)`,
  ]).pipe(Effect.mapError(storageError("create the tables for")));
  // Waits that had passed before overdue alerts existed were never promised an alert: the first
  // sweep after an upgrade must not wake every session for them at once.
  const overdueBaseline = yield* Effect.gen(function* () {
    yield* sql`INSERT INTO info_meta (key, value) VALUES ('overdue_baseline', ${yield* now})
      ON CONFLICT(key) DO NOTHING`;
    const [row] = yield* sql<{ readonly value: string }>`
      SELECT value FROM info_meta WHERE key = 'overdue_baseline'`;
    return row?.value ?? (yield* now);
  }).pipe(Effect.mapError(storageError("record the overdue baseline of")));
  const itemColumns = yield* sql<{ readonly name: string }>`PRAGMA table_info(info_items)`;
  const turnColumns = yield* sql<{ readonly name: string }>`PRAGMA table_info(info_turns)`;
  yield* Effect.all([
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
    turnColumns.some(({ name }) => name === "latest")
      ? Effect.void
      : sql`ALTER TABLE info_turns ADD COLUMN latest INTEGER NOT NULL DEFAULT 0`,
    turnColumns.some(({ name }) => name === "checked_at")
      ? Effect.void
      : sql`ALTER TABLE info_turns ADD COLUMN checked_at TEXT`,
    turnColumns.some(({ name }) => name === "check_model")
      ? Effect.void
      : sql`ALTER TABLE info_turns ADD COLUMN check_model TEXT`,
  ]).pipe(Effect.mapError(storageError("upgrade the tables of")));
  yield* Effect.all(
    [
      sql`UPDATE info_turns SET latest = 1
      WHERE rowid IN (SELECT MAX(rowid) FROM info_turns GROUP BY thread_id)`,
      sql`CREATE INDEX IF NOT EXISTS info_turns_latest_idx ON info_turns(latest, told)`,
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

  const columns = sql`
    item_id AS "itemId", kind, text, source, thread_id AS "threadId",
    about_item_id AS "about", key, options_json AS "optionsJson", url, step, eta,
    eta_kind AS "etaKind", eta_history_json AS "etaHistoryJson", created_at AS "createdAt",
    delivered_at AS "deliveredAt", seen_at AS "seenAt", done_at AS "doneAt", answer,
    ended_at AS "endedAt"
  `;
  const selectRows = (where: ReturnType<typeof sql.and>, tail = sql``) =>
    sql`SELECT ${columns} FROM info_items WHERE ${where} ${tail}`.pipe(Effect.flatMap(decodeRows));

  /** What an archive ended and something since would have ended too stays ended on unarchive. */
  const keepEnded = (where: ReturnType<typeof sql.and>) =>
    sql`UPDATE info_items SET archive_ended_at = NULL
      WHERE archive_ended_at IS NOT NULL AND ${where}`;

  const liveKeyRow = (key: string) =>
    selectRows(sql.and([sql`key = ${key}`, sql`replaced_by IS NULL`, sql`ended_at IS NULL`])).pipe(
      Effect.map((rows) => rows.at(0)),
    );

  /** Now plus the median length of the key's earlier runs, once it has a few. */
  const estimateFromHistory = Effect.fnUntraced(function* (key: string, at: string) {
    const rows = yield* sql<{ readonly createdAt: string; readonly endedAt: string | null }>`
      SELECT created_at AS "createdAt", ended_at AS "endedAt" FROM info_items
      WHERE key = ${key} ORDER BY created_at, rowid
    `;
    const durations = keyRunDurations(rows).filter((duration) => duration > 0);
    if (durations.length < DURATION_HISTORY_MIN) return undefined;
    return DateTime.formatIso(
      DateTime.add(DateTime.makeUnsafe(at), { milliseconds: median(durations) }),
    );
  });

  const tell = Effect.fn("InfoItems.tell")(
    function* ({ threadId, input, knownEta, model, source }: TellInput) {
      const at = yield* now;
      const refusal = tellUserRefusal(input, at);
      if (refusal !== null) return yield* new InfoItemRefusedError({ reason: refusal });
      const isStatus = input.kind === "status";
      if (isStatus && threadId === null) {
        return yield* new InfoItemRefusedError({
          reason: "status is a session's state: call tell_user from that session's thread.",
        });
      }
      const key = isStatus && threadId !== null ? statusKey(threadId) : input.key;
      if (input.about !== undefined) {
        const [item] = yield* openItems.list({ state: "open", earlierNotes: false }).pipe(
          Effect.map((items) => items.filter((candidate) => candidate.itemId === input.about)),
          Effect.mapError(storageError("read the open item for")),
        );
        if (item === undefined) {
          return yield* new InfoItemRefusedError({
            reason: `about ${input.about} is no open item. Check \`open_item_list\`, or leave about out.`,
          });
        }
      }
      const itemId = InfoItemId.make(`info:${yield* random.uuidV4()}`);
      const given =
        input.eta === undefined ? undefined : (openItemWaitUntilInstant(input.eta) ?? undefined);
      // The slot's row is read and replaced in one transaction, so two steps of one key at once
      // still leave one live slot.
      const { previous, eta } = yield* sql.withTransaction(
        Effect.gen(function* () {
          const previous = key === undefined ? undefined : yield* liveKeyRow(key);
          // An agent's eta is a guess unless it says a system reported it; T3's own data is
          // known. A step without one has none: an older eta may not fit the new step.
          const stated: Eta | undefined =
            given !== undefined
              ? { eta: given, etaKind: input.etaKind ?? "estimate", source: "agent" }
              : knownEta !== undefined
                ? { eta: knownEta, etaKind: "known", source: "t3" }
                : undefined;
          // A session's statuses are different work each time, so their lengths predict nothing.
          const estimated =
            stated === undefined &&
            key !== undefined &&
            !isStatus &&
            previous === undefined &&
            !input.ended
              ? yield* estimateFromHistory(key, at)
              : undefined;
          const eta: Eta | undefined =
            stated ??
            (estimated === undefined
              ? undefined
              : { eta: estimated, etaKind: "estimate", source: "t3" });
          const earlierHistory =
            previous?.etaHistoryJson == null
              ? []
              : Option.getOrElse(decodeEtaHistory(previous.etaHistoryJson), () => []);
          const slipped =
            previous?.eta != null &&
            previous.etaKind !== null &&
            eta !== undefined &&
            eta.eta !== previous.eta;
          const etaHistory = slipped
            ? [...earlierHistory, { eta: previous.eta!, etaKind: previous.etaKind!, at }].slice(
                -ETA_HISTORY_LIMIT,
              )
            : earlierHistory;
          if (previous !== undefined) {
            yield* sql`UPDATE info_items SET replaced_by = ${itemId} WHERE item_id = ${previous.itemId}`;
          }
          yield* sql`INSERT INTO info_items ${sql.insert({
            item_id: itemId,
            kind: input.kind,
            text: input.text,
            source: source ?? "agent",
            thread_id: threadId,
            about_item_id: input.about ?? null,
            key: key ?? null,
            options_json: input.options === undefined ? null : encodeJson(input.options),
            url: input.url ?? null,
            step: input.step ?? null,
            eta: eta?.eta ?? null,
            eta_kind: eta?.etaKind ?? null,
            eta_source: eta?.source ?? null,
            eta_history_json: etaHistory.length === 0 ? null : encodeJson(etaHistory),
            model: model ?? null,
            created_at: at,
            ended_at: input.ended === true ? at : null,
          })}`;
          // A phone step has no Done: the session telling anything but a decision has moved on.
          if (threadId !== null && input.kind !== "decide") {
            yield* sql`UPDATE info_items SET ended_at = COALESCE(ended_at, ${at}),
              done_at = COALESCE(done_at, ${at})
              WHERE thread_id = ${threadId} AND step = 'phone' AND item_id != ${itemId}
                AND replaced_by IS NULL AND ended_at IS NULL AND done_at IS NULL`;
            yield* keepEnded(sql.and([sql`thread_id = ${threadId}`, sql`step = 'phone'`]));
          }
          return { previous, eta };
        }),
      );
      yield* changed;
      return {
        itemId,
        state: "stored" as const,
        ...(input.about === undefined ? {} : { answers: input.about }),
        ...(previous === undefined
          ? {}
          : { replaced: { itemId: previous.itemId, state: stateOf(previous) } }),
        ...(eta === undefined ? {} : { eta: eta.eta, etaKind: eta.etaKind }),
      };
    },
    Effect.catchTags({
      SqlError: (cause) => Effect.fail(storageError("store")(cause)),
      SchemaError: (cause) => Effect.fail(storageError("store")(cause)),
    }),
  );
  const endKey = Effect.fn("InfoItems.endKey")(
    function* (key: string) {
      const at = yield* now;
      const rows = yield* sql`
        UPDATE info_items SET ended_at = ${at}
        WHERE key = ${key} AND replaced_by IS NULL AND ended_at IS NULL RETURNING item_id
      `;
      if (rows.length > 0) yield* changed;
    },
    Effect.mapError(storageError("end")),
  );

  const mark = (operation: string, column: "delivered_at" | "seen_at" | "done_at") =>
    Effect.fn(`InfoItems.${operation}`)(
      function* (itemIds: ReadonlyArray<InfoItemId>) {
        if (itemIds.length === 0) return 0;
        const at = yield* now;
        // Seen and done imply the steps before, so the state never reads lower than it was.
        const also =
          column === "seen_at"
            ? sql`, delivered_at = COALESCE(delivered_at, ${at})`
            : column === "done_at"
              ? sql`, delivered_at = COALESCE(delivered_at, ${at}), seen_at = COALESCE(seen_at, ${at})`
              : sql``;
        const rows = yield* sql`
          UPDATE info_items SET ${sql(column)} = ${at}${also}
          WHERE item_id IN ${sql.in(itemIds)} AND ${sql(column)} IS NULL RETURNING item_id
        `;
        if (rows.length > 0) yield* changed;
        return rows.length;
      },
      Effect.mapError(storageError(operation)),
    );
  const markDelivered = mark("markDelivered", "delivered_at");
  const markSeen = mark("markSeen", "seen_at");
  const markDone = mark("markDone", "done_at");

  const answer = Effect.fn("InfoItems.answer")(
    function* (itemId: InfoItemId, option: string) {
      const [row] = yield* selectRows(sql.and([sql`item_id = ${itemId}`]));
      if (row === undefined || row.kind !== "decide") {
        return yield* new InfoItemRefusedError({ reason: `${itemId} is no decision.` });
      }
      if (row.doneAt !== null) {
        return yield* new InfoItemRefusedError({ reason: "This decision was already answered." });
      }
      const options = row.optionsJson === null ? undefined : decodeOptions(row.optionsJson);
      if (options?._tag !== "Some" || !options.value.includes(option)) {
        return yield* new InfoItemRefusedError({
          reason: `"${option}" is not one of its options.`,
        });
      }
      const at = yield* now;
      // Only the first answer wins: two devices answering at once must not send two replies.
      const won = yield* sql`
        UPDATE info_items SET answer = ${option}, done_at = ${at},
          delivered_at = COALESCE(delivered_at, ${at}), seen_at = COALESCE(seen_at, ${at})
        WHERE item_id = ${itemId} AND done_at IS NULL
        RETURNING item_id
      `;
      if (won.length === 0) {
        return yield* new InfoItemRefusedError({ reason: "This decision was already answered." });
      }
      yield* changed;
      return { threadId: row.threadId };
    },
    Effect.catchTags({
      SqlError: (cause) => Effect.fail(storageError("answer")(cause)),
      SchemaError: (cause) => Effect.fail(storageError("answer")(cause)),
    }),
  );

  const rateRows = Effect.fnUntraced(function* (model?: string) {
    const at = yield* now;
    const dayAgo = DateTime.formatIso(DateTime.subtract(DateTime.makeUnsafe(at), { hours: 24 }));
    const models = yield* sql<{ readonly model: string }>`
      SELECT DISTINCT model FROM info_turns ${model === undefined ? sql`` : sql`WHERE model = ${model}`}
      UNION SELECT model FROM info_felt_misses WHERE at >= ${dayAgo}
        ${model === undefined ? sql`` : sql`AND model = ${model}`}
    `;
    const rows: Array<InfoMissRate & { lowSince: string | null }> = [];
    for (const { model: name } of models) {
      // Result turns: told, or labelled a miss that the user did not call no result.
      const [counts] = yield* sql<{
        readonly resultTurns: number;
        readonly misses: number;
        readonly falsePositives: number;
      }>`
        SELECT COUNT(*) AS "resultTurns",
          COALESCE(SUM(CASE WHEN told = 0 THEN 1 ELSE 0 END), 0) AS "misses",
          (SELECT COUNT(*) FROM info_turns WHERE model = ${name} AND false_positive = 1)
            AS "falsePositives"
        FROM (
          SELECT told FROM info_turns
          WHERE model = ${name} AND (told = 1 OR (label = 'miss' AND false_positive = 0))
          ORDER BY ended_at DESC, rowid DESC LIMIT ${RATE_WINDOW}
        )
      `;
      const [felt] = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM info_felt_misses WHERE model = ${name} AND at >= ${dayAgo}
      `;
      const [checks] = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM info_turns WHERE model = ${name} AND checked_at >= ${dayAgo}
      `;
      const checkModels = yield* sql<{ readonly model: string; readonly checks: number }>`
        SELECT check_model AS model, COUNT(*) AS checks FROM info_turns
        WHERE model = ${name} AND checked_at >= ${dayAgo} AND check_model IS NOT NULL
        GROUP BY check_model ORDER BY checks DESC, check_model
      `;
      const [state] = yield* sql<{
        readonly showing: number;
        readonly since: string | null;
        readonly lowSince: string | null;
      }>`SELECT showing, since, low_since AS "lowSince" FROM info_models WHERE model = ${name}`;
      rows.push({
        model: name,
        resultTurns: counts?.resultTurns ?? 0,
        misses: counts?.misses ?? 0,
        falsePositives: counts?.falsePositives ?? 0,
        feltMissesToday: felt?.count ?? 0,
        checksToday: checks?.count ?? 0,
        checksPerDay: RESULT_CHECKS_PER_DAY,
        checkCostTodayUsd: (checks?.count ?? 0) * RESULT_CHECK_COST_USD,
        checkModels: checkModels.map(({ model: checkModel, checks: count }) => ({
          model: checkModel,
          checks: count,
        })),
        showing: state?.showing === 1,
        ...(state?.since == null ? {} : { showingSince: state.since }),
        lowSince: state?.lowSince ?? null,
      });
    }
    return rows;
  });

  /** Moves a model's showing state on after a change to its counts. */
  const reconsider = Effect.fnUntraced(function* (model: string) {
    const [row] = yield* rateRows(model);
    if (row === undefined) return;
    const at = yield* now;
    const next = nextShowing({ ...row, now: at });
    if (next.showing === row.showing && next.lowSince === row.lowSince) return;
    yield* sql`
      INSERT INTO info_models (model, showing, since, low_since)
      VALUES (${model}, ${next.showing ? 1 : 0}, ${next.showing ? (row.showingSince ?? at) : null},
        ${next.lowSince})
      ON CONFLICT(model) DO UPDATE SET showing = excluded.showing, since = excluded.since,
        low_since = excluded.low_since
    `;
    if (next.showing !== row.showing) yield* changed;
  });

  const missRates = Effect.fn("InfoItems.missRates")(
    function* () {
      const rows = yield* rateRows();
      return rows.map(({ lowSince: _lowSince, ...row }) => row);
    },
    Effect.mapError(storageError("rate")),
  );

  const claimCheck = Effect.fn("InfoItems.claimCheck")(
    function* (runId: string) {
      const at = yield* now;
      const dayAgo = DateTime.formatIso(DateTime.subtract(DateTime.makeUnsafe(at), { hours: 24 }));
      const claimed = yield* sql`
        UPDATE info_turns SET checked_at = ${at}
        WHERE run_id = ${runId} AND checked_at IS NULL
          AND (SELECT COUNT(*) FROM info_turns AS used
            WHERE used.model = info_turns.model AND used.checked_at >= ${dayAgo})
            < ${RESULT_CHECKS_PER_DAY}
        RETURNING run_id
      `;
      return claimed.length > 0;
    },
    Effect.mapError(storageError("claim a result check in")),
  );

  const recordCheckModel = Effect.fn("InfoItems.recordCheckModel")(
    function* (input: { readonly runId: string; readonly model: string }) {
      yield* sql`UPDATE info_turns SET check_model = ${input.model} WHERE run_id = ${input.runId}`;
    },
    Effect.mapError(storageError("record a check model in")),
  );

  const notAResult = Effect.fn("InfoItems.notAResult")(
    function* (itemId: InfoItemId) {
      const at = yield* now;
      const [row] = yield* sql<{ readonly runId: string | null; readonly model: string | null }>`
        UPDATE info_items SET done_at = COALESCE(done_at, ${at})
        WHERE item_id = ${itemId} AND source = 'inferred'
        RETURNING run_id AS "runId", model
      `;
      if (row === undefined) return;
      if (row.runId !== null) {
        yield* sql`UPDATE info_turns SET false_positive = 1 WHERE run_id = ${row.runId}`;
      }
      if (row.model !== null) yield* reconsider(row.model);
      yield* changed;
    },
    Effect.mapError(storageError("mark no result in")),
  );

  const recordTurnEnd = Effect.fn("InfoItems.recordTurnEnd")(
    function* (input: Parameters<InfoItems["Service"]["recordTurnEnd"]>[0]) {
      const at = yield* now;
      // `latest` marks each thread's newest turn, so the live list reads it by index.
      yield* sql.withTransaction(
        Effect.gen(function* () {
          const inserted = yield* sql`
            INSERT INTO info_turns ${sql.insert({
              run_id: input.runId,
              thread_id: input.threadId,
              model: input.model,
              ended_at: at,
              told: input.told ? 1 : 0,
              last_message: Array.from(input.lastMessage).slice(0, TURN_END_QUOTE_LENGTH).join(""),
              latest: 1,
            })}
            ON CONFLICT(run_id) DO NOTHING
            RETURNING run_id
          `;
          if (inserted.length === 0) return;
          yield* sql`
            UPDATE info_turns SET latest = 0
            WHERE thread_id = ${input.threadId} AND latest = 1 AND run_id != ${input.runId}
          `;
        }),
      );
      if (input.told) yield* reconsider(input.model);
      yield* changed;
    },
    Effect.mapError(storageError("record a turn in")),
  );

  const recordLabel = Effect.fn("InfoItems.recordLabel")(
    function* (input: Parameters<InfoItems["Service"]["recordLabel"]>[0]) {
      const [turn] = yield* sql<{ readonly threadId: ThreadId; readonly model: string }>`
        UPDATE info_turns SET label = ${input.label} WHERE run_id = ${input.runId} AND told = 0
        RETURNING thread_id AS "threadId", model
      `;
      if (turn === undefined) return null;
      let created: { readonly itemId: InfoItemId } | null = null;
      if (input.label === "miss" && input.inferred !== undefined) {
        const itemId = InfoItemId.make(`info:${yield* random.uuidV4()}`);
        // Lands on the request when the thread owns exactly one, as the agent would have named it.
        const owned = yield* openItems
          .list({ state: "open", threadId: turn.threadId, earlierNotes: false })
          .pipe(Effect.mapError(storageError("read open items for")));
        const mine = owned.filter(
          (item) => (item.blockedOnThreadId ?? item.askerThreadId) === turn.threadId,
        );
        yield* sql`INSERT INTO info_items ${sql.insert({
          item_id: itemId,
          kind: input.inferred.kind,
          text: Array.from(input.inferred.text).slice(0, 500).join(""),
          source: "inferred",
          thread_id: turn.threadId,
          about_item_id: mine.length === 1 ? mine[0]!.itemId : null,
          model: turn.model,
          run_id: input.runId,
          created_at: yield* now,
        })}`;
        created = { itemId };
      }
      yield* reconsider(turn.model);
      yield* changed;
      return created;
    },
    Effect.mapError((error) =>
      error._tag === "InfoItemsStorageError" ? error : storageError("label a turn in")(error),
    ),
  );

  const recordFeltMiss = Effect.fn("InfoItems.recordFeltMiss")(
    function* (model: string, reason: string) {
      yield* sql`INSERT INTO info_felt_misses ${sql.insert({ model, at: yield* now, reason })}`;
      yield* reconsider(model);
    },
    Effect.mapError(storageError("record a felt miss in")),
  );

  const previousTurnUntold = Effect.fn("InfoItems.previousTurnUntold")(
    function* (threadId: ThreadId, runId: string) {
      const [row] = yield* sql<{ readonly model: string; readonly told: number }>`
        SELECT model, told FROM info_turns WHERE thread_id = ${threadId} AND run_id != ${runId}
        ORDER BY ended_at DESC, rowid DESC LIMIT 1
      `;
      return row === undefined || row.told === 1 ? null : { model: row.model };
    },
    Effect.mapError(storageError("read turns in")),
  );

  const overdue = Effect.fn("InfoItems.overdue")(
    function* () {
      const at = yield* now;
      const slots = yield* selectRows(
        sql.and([
          sql`key IS NOT NULL`,
          sql`replaced_by IS NULL`,
          sql`ended_at IS NULL`,
          sql`overdue_at IS NULL`,
          sql`eta IS NOT NULL`,
          sql`eta < ${at}`,
          sql`eta >= ${overdueBaseline}`,
          sql`eta_source = 'agent'`,
        ]),
        sql`ORDER BY created_at, rowid`,
      );
      const owed = yield* sql<OwedOverdue>`
        SELECT o.item_id AS "itemId", o.text AS "text",
          COALESCE(o.blocked_on_thread_id, o.asker_thread_id) AS "ownerThreadId",
          o.wait_until AS "waitUntil"
        FROM open_items o
        WHERE o.closed_at IS NULL AND o.wait_until IS NOT NULL AND o.wait_until < ${at}
          AND o.wait_until >= ${overdueBaseline}
          AND NOT EXISTS (SELECT 1 FROM info_owed_alerts a
            WHERE a.item_id = o.item_id AND a.wait_until = o.wait_until)
        ORDER BY o.wait_until, o.item_id
      `;
      return { slots: slots.map(toItem), owed };
    },
    Effect.mapError(storageError("read overdue")),
  );

  const claimOverdue = Effect.fn("InfoItems.claimOverdue")(
    function* (input: Parameters<InfoItems["Service"]["claimOverdue"]>[0]) {
      const at = yield* now;
      // Claimed in one statement each, so two sweeps never count the same wait twice.
      const claimed =
        input.slots.length === 0
          ? []
          : yield* sql<{ readonly model: string | null }>`
              UPDATE info_items SET overdue_at = ${at}
              WHERE item_id IN ${sql.in(input.slots)} AND overdue_at IS NULL
              RETURNING model
            `;
      for (const { model } of claimed) {
        if (model === null) continue;
        yield* sql`INSERT INTO info_felt_misses ${sql.insert({ model, at, reason: "overdue" })}`;
        yield* reconsider(model);
      }
      for (const item of input.owed) {
        yield* sql`
          INSERT INTO info_owed_alerts (item_id, wait_until) VALUES (${item.itemId}, ${item.waitUntil})
          ON CONFLICT(item_id) DO UPDATE SET wait_until = excluded.wait_until
        `;
      }
    },
    Effect.mapError(storageError("claim overdue in")),
  );

  const recordLapsedSecret = Effect.fn("InfoItems.recordLapsedSecret")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly label: string;
      readonly url?: string | undefined;
    }) {
      const at = yield* now;
      const itemId = InfoItemId.make(`info:${yield* random.uuidV4()}`);
      // One lapsed sign-in per thread: asking again and lapsing again replaces the card.
      yield* sql.withTransaction(
        Effect.all([
          sql`UPDATE info_items SET done_at = ${at}
            WHERE thread_id = ${input.threadId} AND kind = 'secret' AND done_at IS NULL`,
          keepEnded(sql.and([sql`thread_id = ${input.threadId}`, sql`kind = 'secret'`])),
          sql`INSERT INTO info_items ${sql.insert({
            item_id: itemId,
            kind: "secret",
            text: Array.from(input.label).slice(0, 500).join(""),
            source: "t3",
            thread_id: input.threadId,
            url: input.url !== undefined && isWebUrl(input.url) ? input.url : null,
            created_at: at,
          })}`,
        ]),
      );
      yield* changed;
    },
    Effect.mapError(storageError("record a lapsed sign-in in")),
  );

  const endLapsedSecrets = Effect.fn("InfoItems.endLapsedSecrets")(
    function* (threadId: ThreadId) {
      const at = yield* now;
      const rows = yield* sql`
        UPDATE info_items SET done_at = ${at}, seen_at = COALESCE(seen_at, ${at}),
          delivered_at = COALESCE(delivered_at, ${at})
        WHERE thread_id = ${threadId} AND kind = 'secret' AND done_at IS NULL RETURNING item_id
      `;
      yield* keepEnded(sql.and([sql`thread_id = ${threadId}`, sql`kind = 'secret'`]));
      if (rows.length > 0) yield* changed;
    },
    Effect.mapError(storageError("end lapsed sign-ins in")),
  );

  const secretToRetry = Effect.fn("InfoItems.secretToRetry")(
    function* (itemId: InfoItemId) {
      const [row] = yield* selectRows(sql.and([sql`item_id = ${itemId}`]));
      if (row === undefined || row.kind !== "secret" || row.threadId === null) {
        return yield* new InfoItemRefusedError({ reason: `${itemId} is no lapsed sign-in.` });
      }
      if (row.doneAt !== null) {
        return yield* new InfoItemRefusedError({ reason: "This sign-in is no longer waiting." });
      }
      return { threadId: row.threadId, label: row.text };
    },
    Effect.catchTags({
      SqlError: (cause) => Effect.fail(storageError("read a lapsed sign-in in")(cause)),
      SchemaError: (cause) => Effect.fail(storageError("read a lapsed sign-in in")(cause)),
    }),
  );

  /** Ends the live phone steps and lapsed sign-ins that match, as done. */
  const endWhere = Effect.fnUntraced(function* (
    where: ReturnType<typeof sql.and>,
    byArchive = false,
  ) {
    const at = yield* now;
    const rows = yield* sql`
      UPDATE info_items SET ended_at = COALESCE(ended_at, ${at}), done_at = ${at},
        seen_at = COALESCE(seen_at, ${at}), delivered_at = COALESCE(delivered_at, ${at}),
        archive_ended_at = ${byArchive ? at : null}
      WHERE replaced_by IS NULL AND ended_at IS NULL AND done_at IS NULL AND ${where}
      RETURNING item_id
    `;
    if (rows.length > 0) yield* changed;
  });

  const endPastPhoneSteps = Effect.fn("InfoItems.endPastPhoneSteps")(
    function* () {
      const at = yield* now;
      yield* endWhere(sql.and([sql`step = 'phone'`, sql`eta IS NOT NULL`, sql`eta < ${at}`]));
    },
    Effect.mapError(storageError("end past phone steps in")),
  );

  const endThread = Effect.fn("InfoItems.endThread")(
    function* (threadId: ThreadId, reason: "archived" | "deleted") {
      if (reason === "deleted") yield* keepEnded(sql.and([sql`thread_id = ${threadId}`]));
      // An archived thread's card is gone with it; its next turn makes a digest again.
      const gone = yield* sql`
        DELETE FROM thread_digests WHERE thread_id = ${threadId} RETURNING thread_id
      `;
      if (gone.length > 0) yield* changed;
      yield* endWhere(
        sql.and([sql`thread_id = ${threadId}`, sql`(step = 'phone' OR kind = 'secret')`]),
        reason === "archived",
      );
    },
    Effect.mapError(storageError("end the items of a session in")),
  );

  const restoreThread = Effect.fn("InfoItems.restoreThread")(
    function* (threadId: ThreadId) {
      const at = yield* now;
      // Done and ended both still read the archive's time: nothing answered or ended it since.
      // Seen and delivered go back only where the archive set them.
      const rows = yield* sql.withTransaction(
        Effect.gen(function* () {
          const restored = yield* sql`
            UPDATE info_items SET ended_at = NULL, done_at = NULL,
              seen_at = CASE WHEN seen_at = archive_ended_at THEN NULL ELSE seen_at END,
              delivered_at = CASE WHEN delivered_at = archive_ended_at THEN NULL
                ELSE delivered_at END,
              archive_ended_at = NULL
            WHERE thread_id = ${threadId} AND archive_ended_at IS NOT NULL
              AND replaced_by IS NULL AND ended_at = archive_ended_at
              AND done_at = archive_ended_at
              AND NOT (step = 'phone' AND eta IS NOT NULL AND eta < ${at})
              AND (key IS NULL OR NOT EXISTS (SELECT 1 FROM info_items AS newer
                WHERE newer.key = info_items.key AND newer.replaced_by IS NULL
                  AND newer.ended_at IS NULL))
            RETURNING item_id
          `;
          yield* keepEnded(sql.and([sql`thread_id = ${threadId}`]));
          return restored;
        }),
      );
      if (rows.length > 0) yield* changed;
    },
    Effect.mapError(storageError("restore the items of a session in")),
  );

  const statesAbout = Effect.fn("InfoItems.statesAbout")(
    function* (itemIds: ReadonlyArray<OpenItemId>) {
      const byItem = new Map<
        OpenItemId,
        Array<{ itemId: InfoItemId; kind: AboutKind; state: InfoItemState }>
      >();
      if (itemIds.length === 0) return byItem;
      const rows = yield* selectRows(
        sql.and([sql`about_item_id IN ${sql.in(itemIds)}`, sql`source != 'inferred'`]),
        sql`ORDER BY created_at DESC, rowid DESC`,
      );
      for (const row of rows) {
        if (row.about === null || row.kind === "status" || row.kind === "secret") continue;
        const list = byItem.get(row.about) ?? [];
        list.push({ itemId: row.itemId, kind: row.kind, state: stateOf(row) });
        byItem.set(row.about, list);
      }
      return byItem;
    },
    Effect.mapError(storageError("read states in")),
  );

  const readDigestRows = () =>
    sql<DigestRow>`
      SELECT thread_id AS "threadId", run_id AS "runId", status, created_at AS "createdAt", model,
        message_ids_json AS "messageIdsJson", payload_json AS "payloadJson"
      FROM thread_digests ORDER BY ended_at DESC LIMIT ${LIVE_DIGEST_LIMIT}
    `;

  const listLiveWith = Effect.fn("InfoItems.listLive")(
    function* (options: { readonly digests?: boolean }) {
      const at = yield* now;
      const seenKept = DateTime.formatIso(
        DateTime.subtract(DateTime.makeUnsafe(at), { hours: SEEN_KEPT_HOURS }),
      );
      const rows = yield* selectRows(
        sql.and([
          sql`replaced_by IS NULL`,
          sql`(source != 'inferred' OR model IN (SELECT model FROM info_models WHERE showing = 1))`,
          sql`(
            (key IS NOT NULL AND ended_at IS NULL)
            OR (about_item_id IS NOT NULL AND about_item_id IN
              (SELECT item_id FROM open_items WHERE closed_at IS NULL))
            OR (key IS NULL AND about_item_id IS NULL AND kind IN ('decide', 'act', 'secret')
              AND done_at IS NULL)
            OR (key IS NULL AND about_item_id IS NULL AND kind IN ('result', 'failure')
              AND done_at IS NULL AND (seen_at IS NULL OR seen_at >= ${seenKept}))
          )`,
          // An inferred item the user called no result is gone.
          sql`NOT (source = 'inferred' AND done_at IS NOT NULL)`,
        ]),
        sql`ORDER BY created_at DESC, rowid DESC LIMIT ${LIVE_INFO_LIMIT}`,
      );
      const keys = [...new Set(rows.flatMap((row) => (row.key === null ? [] : [row.key])))];
      const earlier =
        keys.length === 0
          ? []
          : yield* sql<{
              readonly key: string;
              readonly kind: InfoItem["kind"];
              readonly text: string;
              readonly at: string;
              readonly eta: string | null;
              readonly etaKind: InfoItemEtaKind | null;
            }>`
              SELECT key, kind, text, at, eta, eta_kind AS "etaKind" FROM (
                SELECT key, kind, text, created_at AS at, eta, eta_kind, replaced_by,
                  ROW_NUMBER() OVER (PARTITION BY key ORDER BY created_at DESC, rowid DESC) AS n
                FROM info_items WHERE key IN ${sql.in(keys)} AND replaced_by IS NOT NULL
              ) WHERE n <= ${EARLIER_LIMIT} ORDER BY at DESC
            `;
      const earlierByKey = new Map<string, Array<NonNullable<InfoItem["earlier"]>[number]>>();
      for (const row of earlier) {
        const list = earlierByKey.get(row.key) ?? [];
        list.push({
          kind: row.kind,
          text: row.text,
          at: row.at,
          ...(row.eta === null || row.etaKind === null
            ? {}
            : { eta: row.eta, etaKind: row.etaKind }),
        });
        earlierByKey.set(row.key, list);
      }
      const items = rows.map((row) => {
        const item = toItem(row);
        const before = row.key === null ? undefined : earlierByKey.get(row.key);
        return before === undefined ? item : { ...item, earlier: before };
      });
      const turnEnds = yield* sql<{
        readonly threadId: ThreadId;
        readonly endedAt: string;
        readonly lastMessage: string;
      }>`
        SELECT t.thread_id AS "threadId", t.ended_at AS "endedAt", t.last_message AS "lastMessage"
        FROM info_turns t
        WHERE t.latest = 1 AND t.told = 0
          AND EXISTS (
            SELECT 1 FROM open_items o WHERE o.closed_at IS NULL
              AND COALESCE(o.blocked_on_thread_id, o.asker_thread_id) = t.thread_id
          )
        ORDER BY t.ended_at DESC LIMIT ${LIVE_INFO_LIMIT}
      `;
      const digests = options.digests === false ? [] : (yield* readDigestRows()).map(toDigest);
      return { items, turnEnds, ...(digests.length === 0 ? {} : { digests }) };
    },
    Effect.mapError(storageError("list")),
  );
  const listLive = (options: { readonly digests?: boolean } = {}) => listLiveWith(options);

  // Every subscriber reads the same list after a change, so it is read once per change. Digest
  // rows are read only for a subscriber that asks and stay raw: it decodes the ones that changed.
  let cached:
    | {
        readonly key: string;
        readonly value: InfoItemsListResult;
        rows?: ReadonlyArray<DigestRow>;
      }
    | undefined;
  const liveFor = Effect.fnUntraced(function* (openKey: string, withDigests: boolean) {
    const key = `${version}|${openKey}`;
    if (cached?.key !== key) cached = { key, value: yield* listLiveWith({ digests: false }) };
    const entry = cached;
    if (withDigests && entry.rows === undefined) entry.rows = yield* readDigestRows();
    return { live: entry.value, rows: withDigests ? (entry.rows ?? []) : undefined };
  });

  // A subscriber gets the list once, then only the items that changed and the ids that left.
  const subscribeLive = (options: { readonly digests?: boolean } = {}) =>
    Stream.unwrap(
      Effect.map(PubSub.subscribe(changes), (subscription) => {
        let openKey = "";
        let sent: Map<InfoItemId, string> | undefined;
        let sentTurnEnds = "";
        let sentDigests = new Map<ThreadId, string>();
        return Stream.merge(
          Stream.fromSubscription(subscription),
          openItems.subscribeOpen().pipe(
            Stream.map((open) => {
              openKey = `${open.total}:${open.items.map((item) => item.itemId).join(",")}`;
            }),
          ),
        ).pipe(
          Stream.prepend([undefined]),
          Stream.mapEffect(() => liveFor(openKey, options.digests === true)),
          Stream.map(({ live, rows }): InfoItemsLiveEvent | null => {
            const next = new Map(live.items.map((item) => [item.itemId, encodeJson(item)]));
            const turnEnds = encodeJson(live.turnEnds);
            const nextDigests = new Map(
              (rows ?? []).map((row) => [row.threadId, digestRowKey(row)]),
            );
            if (sent === undefined) {
              sent = next;
              sentTurnEnds = turnEnds;
              sentDigests = nextDigests;
              const digests = (rows ?? []).map(toDigest);
              return {
                kind: "snapshot",
                items: live.items,
                turnEnds: live.turnEnds,
                ...(digests.length === 0 ? {} : { digests }),
              };
            }
            const previous = sent;
            const upserted = live.items.filter(
              (item) => previous.get(item.itemId) !== next.get(item.itemId),
            );
            const removed = [...previous.keys()].filter((itemId) => !next.has(itemId));
            const turnEndsChanged = turnEnds !== sentTurnEnds;
            const digests = (rows ?? [])
              .filter((row) => sentDigests.get(row.threadId) !== nextDigests.get(row.threadId))
              .map(toDigest);
            const removedDigests = [...sentDigests.keys()].filter((id) => !nextDigests.has(id));
            sent = next;
            sentTurnEnds = turnEnds;
            sentDigests = nextDigests;
            if (
              upserted.length === 0 &&
              removed.length === 0 &&
              !turnEndsChanged &&
              digests.length === 0 &&
              removedDigests.length === 0
            ) {
              return null;
            }
            return {
              kind: "delta",
              upserted,
              removed,
              ...(turnEndsChanged ? { turnEnds: live.turnEnds } : {}),
              ...(digests.length === 0 ? {} : { digests }),
              ...(removedDigests.length === 0 ? {} : { removedDigests }),
            };
          }),
          Stream.filter((event): event is InfoItemsLiveEvent => event !== null),
        );
      }),
    ).pipe(
      Stream.mapError((error) =>
        error._tag === "InfoItemsStorageError" ? error : storageError("follow")(error),
      ),
    );

  const limitSlotNeeded = Effect.fn("InfoItems.limitSlotNeeded")(
    function* (key: string, eta: string) {
      // The newest row of the key, live or dismissed: a dismissal holds until the reset moves.
      const [row] = yield* sql<{ readonly eta: string | null }>`
        SELECT eta FROM info_items WHERE key = ${key} ORDER BY created_at DESC, rowid DESC LIMIT 1
      `;
      return row === undefined || row.eta !== eta;
    },
    Effect.mapError(storageError("read a slot in")),
  );

  const beginDigest = Effect.fn("InfoItems.beginDigest")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly runId: string;
      readonly endedAt: string;
      readonly messageIds: ReadonlyArray<MessageId>;
    }) {
      const at = yield* now;
      // The row is the thread's one digest: a run that completed earlier than the held one never
      // replaces it, and the same run is recorded once.
      const claimed = yield* sql`
        INSERT INTO thread_digests
          (thread_id, run_id, status, ended_at, created_at, model, message_ids_json, payload_json)
        VALUES (${input.threadId}, ${input.runId}, 'pending', ${input.endedAt}, ${at}, NULL,
          ${encodeJson(input.messageIds)}, NULL)
        ON CONFLICT(thread_id) DO UPDATE SET
          run_id = excluded.run_id, status = 'pending', ended_at = excluded.ended_at,
          created_at = excluded.created_at, model = NULL,
          message_ids_json = excluded.message_ids_json, payload_json = NULL
        WHERE excluded.ended_at >= thread_digests.ended_at
          AND excluded.run_id != thread_digests.run_id
        RETURNING run_id
      `;
      if (claimed.length === 0) return false;
      yield* changed;
      return true;
    },
    Effect.mapError(storageError("begin a digest in")),
  );

  const skipDigest = Effect.fn("InfoItems.skipDigest")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly runId: string;
      readonly endedAt: string;
    }) {
      const at = yield* now;
      const claimed = yield* sql`
        INSERT INTO thread_digests
          (thread_id, run_id, status, ended_at, created_at, model, message_ids_json, payload_json)
        VALUES (${input.threadId}, ${input.runId}, 'skipped', ${input.endedAt}, ${at}, NULL, '[]', NULL)
        ON CONFLICT(thread_id) DO UPDATE SET
          run_id = excluded.run_id, status = 'skipped', ended_at = excluded.ended_at,
          created_at = excluded.created_at, model = NULL,
          message_ids_json = '[]', payload_json = NULL
        WHERE excluded.ended_at >= thread_digests.ended_at
          AND excluded.run_id != thread_digests.run_id
        RETURNING run_id
      `;
      if (claimed.length === 0) return false;
      yield* changed;
      return true;
    },
    Effect.mapError(storageError("record a skipped digest in")),
  );

  const failRunDigest = Effect.fn("InfoItems.failRunDigest")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly runId: string;
      readonly endedAt: string;
      readonly failure: ZenDigestRunFailure;
    }) {
      const at = yield* now;
      const payload = encodeJson({ asks: [], parts: [], blocks: [], runFailure: input.failure });
      const claimed = yield* sql`
        INSERT INTO thread_digests
          (thread_id, run_id, status, ended_at, created_at, model, message_ids_json, payload_json)
        VALUES (${input.threadId}, ${input.runId}, 'failed', ${input.endedAt}, ${at}, NULL, '[]', ${payload})
        ON CONFLICT(thread_id) DO UPDATE SET
          run_id = excluded.run_id, status = 'failed', ended_at = excluded.ended_at,
          created_at = excluded.created_at, model = NULL,
          message_ids_json = '[]', payload_json = excluded.payload_json
        WHERE excluded.ended_at >= thread_digests.ended_at
          AND excluded.run_id != thread_digests.run_id
        RETURNING run_id
      `;
      if (claimed.length === 0) return false;
      yield* changed;
      return true;
    },
    Effect.mapError(storageError("record a failed run in")),
  );

  const pendingDigests = Effect.fn("InfoItems.pendingDigests")(
    function* () {
      return yield* sql<{
        readonly threadId: ThreadId;
        readonly runId: string;
        readonly endedAt: string;
      }>`
        SELECT thread_id AS "threadId", run_id AS "runId", ended_at AS "endedAt" FROM thread_digests
        WHERE status = 'pending' ORDER BY ended_at
      `;
    },
    Effect.mapError(storageError("read the pending digests of")),
  );

  const earlierDigest = Effect.fn("InfoItems.earlierDigest")(
    function* (
      threadId: ThreadId,
      input: { readonly before: string; readonly since: string | null },
    ) {
      const [row] = yield* sql<{
        readonly threadId: ThreadId;
        readonly runId: string;
        readonly status: ThreadDigest["status"];
        readonly createdAt: string;
        readonly model: string | null;
        readonly messageIdsJson: string;
        readonly payloadJson: string | null;
      }>`
        SELECT thread_id AS "threadId", run_id AS "runId", status, created_at AS "createdAt", model,
          message_ids_json AS "messageIdsJson", payload_json AS "payloadJson"
        FROM thread_digests
        WHERE thread_id = ${threadId} AND status = 'ready' AND ended_at < ${input.before}
          AND ended_at > ${input.since ?? ""}
      `;
      if (row === undefined) return null;
      const digest = toDigest(row);
      if (digest.status !== "ready") return null;
      return {
        title: digest.title,
        headlines: digest.parts.map((part) => part.headline).slice(0, EARLIER_HEADLINES),
        messageIds: digest.messageIds,
      };
    },
    Effect.mapError(storageError("read the earlier digest of")),
  );

  const finishDigest = Effect.fn("InfoItems.finishDigest")(
    function* (
      input:
        | { readonly runId: string; readonly status: "failed" }
        | {
            readonly runId: string;
            readonly status: "ready";
            readonly model: string | undefined;
            readonly digest: Pick<
              ThreadDigest,
              | "asks"
              | "parts"
              | "blocks"
              | "decided"
              | "title"
              | "startedByHim"
              | "context"
              | "contextMissing"
              | "followUpOf"
            >;
          },
    ) {
      const kept =
        input.status === "failed"
          ? yield* sql`
              UPDATE thread_digests SET status = 'failed'
              WHERE run_id = ${input.runId} AND status = 'pending' RETURNING run_id`
          : yield* sql`
              UPDATE thread_digests SET status = 'ready', model = ${input.model ?? null},
                payload_json = ${encodeJson(input.digest)}
              WHERE run_id = ${input.runId} AND status = 'pending' RETURNING run_id`;
      if (kept.length === 0) return false;
      yield* changed;
      return true;
    },
    Effect.mapError(storageError("finish a digest in")),
  );

  const openRequests = Effect.fn("InfoItems.openRequests")(
    function* (threadId: ThreadId, limit: number) {
      return yield* sql<{ readonly at: string; readonly text: string }>`
        SELECT created_at AS "at", text FROM open_items
        WHERE closed_at IS NULL AND (asker_thread_id = ${threadId} OR blocked_on_thread_id = ${threadId})
        ORDER BY created_at LIMIT ${limit}
      `;
    },
    Effect.mapError(storageError("read the open requests of")),
  );

  const openDecision = Effect.fn("InfoItems.openDecision")(
    function* (threadId: ThreadId, before: string) {
      const [row] = yield* selectRows(
        sql.and([
          sql`thread_id = ${threadId}`,
          sql`kind = 'decide'`,
          sql`replaced_by IS NULL`,
          sql`ended_at IS NULL`,
          sql`done_at IS NULL`,
          sql`created_at < ${before}`,
        ]),
        sql`ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      );
      if (row === undefined) return null;
      const options = row.optionsJson === null ? undefined : decodeOptions(row.optionsJson);
      if (options?._tag !== "Some") return null;
      return { itemId: row.itemId, text: row.text, options: options.value };
    },
    Effect.mapError(storageError("read the open decision of")),
  );

  const prune = Effect.fn("InfoItems.prune")(
    function* () {
      const at = yield* now;
      const cutoff = DateTime.formatIso(
        DateTime.subtract(DateTime.makeUnsafe(at), { days: KEEP_DAYS }),
      );
      const feltCutoff = DateTime.formatIso(
        DateTime.subtract(DateTime.makeUnsafe(at), { days: 2 }),
      );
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
      // A thread's latest turn stays: it is what a request card reads.
      const turns = yield* sql`
        DELETE FROM info_turns WHERE ended_at < ${cutoff} AND latest = 0 RETURNING run_id
      `;
      yield* sql`DELETE FROM info_felt_misses WHERE at < ${feltCutoff}`;
      const digestCutoff = DateTime.formatIso(
        DateTime.subtract(DateTime.makeUnsafe(at), { days: DIGEST_KEPT_DAYS }),
      );
      const digests = yield* sql`
        DELETE FROM thread_digests WHERE ended_at < ${digestCutoff} RETURNING thread_id
      `;
      if (items.length > 0 || turns.length > 0 || digests.length > 0) yield* changed;
      return { items: items.length, turns: turns.length };
    },
    Effect.mapError(storageError("prune")),
  );

  return InfoItems.of({
    tell,
    endKey,
    markDelivered,
    markSeen,
    markDone,
    answer,
    notAResult,
    listLive,
    subscribeLive,
    statesAbout,
    recordTurnEnd,
    recordLabel,
    claimCheck,
    recordCheckModel,
    recordFeltMiss,
    previousTurnUntold,
    overdue,
    claimOverdue,
    recordLapsedSecret,
    endLapsedSecrets,
    secretToRetry,
    endPastPhoneSteps,
    endThread,
    restoreThread,
    missRates,
    limitSlotNeeded,
    beginDigest,
    skipDigest,
    failRunDigest,
    pendingDigests,
    earlierDigest,
    openRequests,
    finishDigest,
    openDecision,
    prune,
  });
});

export const layer = Layer.effect(InfoItems, make);

/** One reference for every place that provides it, so agents, clients and reactors share one instance. */
export const layerProvided = layer.pipe(Layer.provide(OpenItems.layer));
