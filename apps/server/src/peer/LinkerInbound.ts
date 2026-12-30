import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import { quoteLinkedText } from "./linkedText.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { cleanName, ENVIRONMENT_LABEL_MAX } from "./untrustedName.ts";
import { CommandId, type EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import {
  LINKER_OUTBOX_MAX_MESSAGES_PER_PULL,
  LINKER_OUTBOX_MESSAGE_MAX_CHARACTERS,
  LinkerSearchPayload,
  LinkerSendPayload,
  type LinkerOutboxMessage,
  type LinkerOutboxOutcome,
  type PeerLinkInbound,
  PeerLinkInboundError,
  type PeerLinkInboundState,
  type PeerLinkInboundSetInput,
  PEER_LINK_INBOUND_DAILY_LIMIT,
  PEER_LINK_INBOUND_NEEDS_THREADS,
} from "@t3tools/contracts/peerLinkOutbox";
import { type RuntimeMode, runsUnattended } from "@t3tools/contracts/providerPolicy";
import { startsWithCommand } from "@t3tools/contracts/orchestrationV2";

/** Messages one link may deliver or have refused per minute, so a loop on the other side cannot flood a thread. */
const INBOUND_RATE_LIMIT_PER_MINUTE = 30;
const SEARCH_RESULT_LIMIT = 10;
const SEARCH_QUERY_MAX = 500;
/** Delivered searches one link may make in a day; each leaves an audit row, so this bounds the table. */
const SEARCH_DAILY_LIMIT = 500;
/** How long a linking environment with its switch off waits between hellos; a switch change wakes it sooner. */
const IDLE_HELLO = Duration.seconds(20);
/** A link whose switch is off and that has nothing queued is asked this rarely; a switch change wakes it sooner. */
const QUIET_HELLO = Duration.minutes(5);
/** How often a link whose switch is off has the stored switch read again. */
const SWITCH_BEAT = Duration.seconds(5);
/** The least time between the starts of two pulls, so a peer that answers at once is not asked in a tight loop. */
const MIN_PULL_SPACING_MS = 1000;
const PULL_WAIT = Duration.seconds(25);
const PULL_BATCH = LINKER_OUTBOX_MAX_MESSAGES_PER_PULL;
/** The largest pull reply read: ten messages of the largest size, as JSON. */
const PULL_REPLY_MAX_BYTES = 1024 * 1024;
const ACK_TIMEOUT = Duration.seconds(10);
const BACKOFF_CAP_SECONDS = 30;
const SENDER_THREAD_ID_MAX = 128;
const SENDER_TITLE_MAX = 200;
/** Titles from the search are matched against many threads, then filtered to the whitelist. */
const SEARCH_CANDIDATES = 100;
const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([101, 204, 205, 304]);
const MESSAGE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const OPERATION_MAX = 64;
const SUPERVISE_INTERVAL = Duration.seconds(15);
const LOG_RETENTION_DAYS = 30;

const PeerPullApi = HttpApi.make(EnvironmentHttpApi.identifier)
  .add(EnvironmentHttpApi.groups.metadata)
  .add(EnvironmentHttpApi.groups.peerLink)
  .annotateMerge(EnvironmentHttpApi.annotations);

export const REFUSED = {
  switchOff:
    "This environment does not take messages from the linked environment. Its user turns that on for the link in Settings → Linked environments.",
  rateLimit: "Too many messages from this link in the last minute. Wait, then send again.",
  operation: (operation: string) =>
    `The operation "${operation}" is not allowed over this path. Only sending to a thread and searching thread titles are.`,
  malformed: "The message could not be read.",
  tooLarge: `A message is at most ${LINKER_OUTBOX_MESSAGE_MAX_CHARACTERS} characters.`,
  noThread: "That thread does not exist here.",
  archived: "That thread is archived here.",
  notAllowedThread: "This link may not send to that thread.",
  noThreads:
    "This environment takes no messages from the linked environment until its user picks the threads that may receive them, in Settings → Linked environments.",
  noSender: "The message does not say which thread sent it.",
  badSender: "The message names a sending thread in a form this environment does not accept.",
  badMessageId: "The message id is not one this environment accepts.",
  dailyLimit: `This link already delivered ${PEER_LINK_INBOUND_DAILY_LIMIT} messages in the last day. Wait, then send again.`,
  fullAccess:
    "That thread can act without asking its user, and its user has not confirmed that messages from the other machine may reach it. They confirm that in Settings → Linked environments.",
  queryTooLong: `A search is at most ${SEARCH_QUERY_MAX} characters.`,
  searchDailyLimit: `This link already searched ${SEARCH_DAILY_LIMIT} times in the last day. Wait, then search again.`,
} as const;

/** The seconds to wait before the next pull after pulls that brought nothing new: 1, 2, 4 … up to 30. */
export const nextBackoffSeconds = (previous: number, useful: boolean) =>
  useful ? 0 : Math.min(BACKOFF_CAP_SECONDS, previous === 0 ? 1 : previous * 2);

/** Said before laptop text that a provider would read as a command, so it reads as text and is labelled. */
const NOT_A_COMMAND_LINE = "(Text from another machine's agent follows.)";

const encodeJson = (value: unknown) => JSON.stringify(value);
const clip = (text: string, max: number) => Array.from(text).slice(0, max).join("");
const decodeSend = Schema.decodeUnknownOption(LinkerSendPayload);
const decodeSearch = Schema.decodeUnknownOption(LinkerSearchPayload);

type Parsed =
  | { readonly _tag: "send"; readonly payload: LinkerSendPayload }
  | { readonly _tag: "search"; readonly payload: LinkerSearchPayload }
  | { readonly _tag: "refuse"; readonly reason: string };

/** What a message asks for, or why it is refused before anything is looked up. */
const parse = (message: LinkerOutboxMessage): Parsed => {
  if (message.operation === "send") {
    const payload = decodeSend(message.payload);
    if (Option.isNone(payload)) return { _tag: "refuse", reason: REFUSED.malformed };
    if (Array.from(payload.value.message).length > LINKER_OUTBOX_MESSAGE_MAX_CHARACTERS) {
      return { _tag: "refuse", reason: REFUSED.tooLarge };
    }
    return { _tag: "send", payload: payload.value };
  }
  if (message.operation === "search") {
    const payload = decodeSearch(message.payload);
    if (Option.isNone(payload) || (payload.value.limit !== undefined && payload.value.limit < 0)) {
      return { _tag: "refuse", reason: REFUSED.malformed };
    }
    if (Array.from(payload.value.query).length > SEARCH_QUERY_MAX) {
      return { _tag: "refuse", reason: REFUSED.queryTooLong };
    }
    return { _tag: "search", payload: payload.value };
  }
  return { _tag: "refuse", reason: REFUSED.operation(message.operation) };
};

/** A thread whose mode is not known is treated as one that acts without asking. */
const needsUnattendedConfirmation = (mode: RuntimeMode | undefined) =>
  mode === undefined || runsUnattended(mode);

/** Why a thread cannot take a message from this link, if it cannot. An empty whitelist takes none. */
const threadRefusal = (
  threadId: string,
  inbound: PeerLinkInbound,
  shell: {
    readonly deletedAt: unknown;
    readonly archivedAt: unknown;
    readonly runtimeMode?: RuntimeMode | undefined;
  } | null,
) => {
  if (!inbound.threadIds.includes(ThreadId.make(threadId))) return REFUSED.notAllowedThread;
  if (shell === null || shell.deletedAt !== null) return REFUSED.noThread;
  if (shell.archivedAt !== null) return REFUSED.archived;
  // Messages from another machine reach a thread that acts without asking only once its user said so.
  if (
    needsUnattendedConfirmation(shell.runtimeMode) &&
    !inbound.fullAccessThreadIds.includes(ThreadId.make(threadId))
  ) {
    return REFUSED.fullAccess;
  }
  return undefined;
};

/** A pull from a linked environment that did not complete. */
export class LinkerPullError extends Schema.TaggedError<LinkerPullError>()("LinkerPullError", {
  message: Schema.String,
}) {}

export class LinkerInbound extends Context.Service<
  LinkerInbound,
  {
    /** The link's switch and thread whitelist; off, with no whitelist, until set. */
    readonly get: (environmentId: EnvironmentId) => Effect.Effect<PeerLinkInbound>;
    /** Turning the switch on needs a whitelist of at least one thread. */
    readonly set: (
      input: PeerLinkInboundSetInput,
    ) => Effect.Effect<PeerLinkInbound, PeerLinkInboundError>;
    /**
     * What this environment does with one message the linked environment queued: refuses or does
     * it, records the outcome, and answers the same outcome for a message it already handled.
     */
    /** The link's switch as Settings shows it, with what the server knows of its traffic. */
    readonly stateOf: (environmentId: EnvironmentId) => Effect.Effect<PeerLinkInboundState>;
    /** `stateOf` for every link this environment holds. */
    readonly states: Effect.Effect<ReadonlyArray<PeerLinkInboundState>>;
    readonly handle: (
      link: { readonly environmentId: EnvironmentId; readonly label: string },
      message: LinkerOutboxMessage,
    ) => Effect.Effect<LinkerOutboxOutcome>;
    /** One pull from the linked environment, answered; whether it brought messages. */
    readonly pullNow: (link: {
      readonly environmentId: EnvironmentId;
      readonly label: string;
    }) => Effect.Effect<
      {
        readonly brought: boolean;
        readonly accepting: boolean;
        /** Whether the pull delivered something new; replays and refusals are not. */
        readonly useful: boolean;
        /** Messages still waiting at the linked environment, `null` when it did not say. */
        readonly queued: number | null;
      },
      LinkerPullError
    >;
  }
>()("t3/peer/LinkerInbound") {}

interface InboundRow {
  readonly environment_id: string;
  readonly enabled: number;
  readonly thread_ids_json: string;
  readonly full_access_thread_ids_json: string;
}

interface LogRow {
  readonly outcome: string;
  readonly reason: string | null;
  readonly result_json: string | null;
}

const decodeThreadIds = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(ThreadId)));
const decodeResult = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)),
);

/** The per-link switch and whitelist: a table, readable and writable without a running server. */
export const inboundStore = (sql: SqlClient.SqlClient) => ({
  get: (environmentId: EnvironmentId): Effect.Effect<PeerLinkInbound> =>
    sql<InboundRow>`SELECT * FROM peer_link_inbound WHERE environment_id = ${environmentId}`.pipe(
      Effect.map((rows): PeerLinkInbound => ({
        environmentId,
        enabled: rows[0]?.enabled === 1,
        threadIds: rows[0] === undefined ? [] : decodeThreadIds(rows[0].thread_ids_json),
        fullAccessThreadIds:
          rows[0] === undefined ? [] : decodeThreadIds(rows[0].full_access_thread_ids_json),
      })),
      Effect.orDie,
    ),
  set: (input: PeerLinkInboundSetInput): Effect.Effect<PeerLinkInbound, PeerLinkInboundError> =>
    input.enabled && input.threadIds.length === 0
      ? Effect.fail(new PeerLinkInboundError({ message: PEER_LINK_INBOUND_NEEDS_THREADS }))
      : Effect.gen(function* () {
          const at = DateTime.formatIso(yield* DateTime.now);
          const rows = yield* sql<InboundRow>`
            SELECT * FROM peer_link_inbound WHERE environment_id = ${input.environmentId}
          `;
          // A confirmation belongs to a listed thread: left out, the stored ones stay.
          const confirmed = (
            input.fullAccessThreadIds ??
            (rows[0] === undefined ? [] : decodeThreadIds(rows[0].full_access_thread_ids_json))
          ).filter((threadId) => input.threadIds.includes(threadId));
          yield* sql`
        INSERT INTO peer_link_inbound (
          environment_id, enabled, thread_ids_json, full_access_thread_ids_json, updated_at
        )
        VALUES (
          ${input.environmentId}, ${input.enabled ? 1 : 0}, ${encodeJson(input.threadIds)},
          ${encodeJson(confirmed)}, ${at}
        )
        ON CONFLICT(environment_id) DO UPDATE SET
          enabled = excluded.enabled, thread_ids_json = excluded.thread_ids_json,
          full_access_thread_ids_json = excluded.full_access_thread_ids_json,
          updated_at = excluded.updated_at
      `;
          return {
            environmentId: input.environmentId,
            enabled: input.enabled,
            threadIds: input.threadIds,
            fullAccessThreadIds: confirmed,
          };
        }).pipe(Effect.orDie),
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const search = yield* ThreadSearch.ThreadSearch;
  const links = yield* PeerLinks.PeerLinks;
  const httpClient = yield* HttpClient.HttpClient;
  const changes = yield* PubSub.sliding<void>(1);

  // The link's token goes only to the origin the link resolved, never along a redirect.
  const pullClient = HttpClient.transformResponse(
    HttpClient.transform(httpClient, (response) =>
      Effect.provideService(response, FetchHttpClient.RequestInit, { redirect: "manual" }),
    ),
    (response) => Effect.flatMap(response, (received) => limitBody(received)),
  );

  // What each link's last pull learned, kept for Settings; `null` queued after a pull failed.
  const lastPulls = yield* Ref.make<
    ReadonlyMap<string, { readonly at: string; readonly queued: number | null }>
  >(new Map());
  const notePull = Effect.fn("LinkerInbound.notePull")(function* (
    environmentId: EnvironmentId,
    queued: number | null,
  ) {
    const stamp = DateTime.formatIso(yield* DateTime.now);
    yield* Ref.update(lastPulls, (all) => new Map(all).set(environmentId, { at: stamp, queued }));
  });

  const store = inboundStore(sql);
  const get = store.get;
  const set: LinkerInbound["Service"]["set"] = (input) =>
    store.set(input).pipe(Effect.tap(() => PubSub.publish(changes, undefined)));

  const stateOf: LinkerInbound["Service"]["stateOf"] = Effect.fn("LinkerInbound.stateOf")(
    function* (environmentId) {
      const inbound = yield* get(environmentId);
      const dayAgo = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { days: 1 }));
      const traffic = yield* sql<{ readonly n: number; readonly last: string | null }>`
        SELECT COUNT(*) AS n, MAX(at) AS last FROM peer_link_inbound_log
        WHERE environment_id = ${environmentId} AND outcome = 'delivered'
          AND operation = 'send' AND at > ${dayAgo}
      `.pipe(Effect.orDie);
      const chosen = yield* Effect.forEach(inbound.threadIds, (threadId) =>
        threads.getThreadShell(threadId).pipe(
          Effect.map((shell) => ({
            threadId,
            title: shell?.title ?? null,
            runtimeMode: shell?.runtimeMode ?? null,
            needsFullAccessConfirmation:
              shell !== null &&
              needsUnattendedConfirmation(shell.runtimeMode) &&
              !inbound.fullAccessThreadIds.includes(threadId),
          })),
          // A thread that cannot be read shows without its title, never as gone.
          Effect.orElseSucceed(() => ({
            threadId,
            title: null,
            runtimeMode: null,
            needsFullAccessConfirmation: false,
          })),
        ),
      );
      const pulled = (yield* Ref.get(lastPulls)).get(environmentId);
      return {
        environmentId,
        enabled: inbound.enabled,
        threads: chosen,
        deliveredLastDay: traffic[0]?.n ?? 0,
        dailyLimit: PEER_LINK_INBOUND_DAILY_LIMIT,
        lastDeliveryAt: traffic[0]?.last ?? null,
        queued: pulled?.queued ?? null,
        lastPulledAt: pulled?.at ?? null,
      };
    },
  );

  const states: LinkerInbound["Service"]["states"] = Effect.gen(function* () {
    const names = yield* links.names.pipe(Effect.orElseSucceed(() => []));
    return yield* Effect.forEach(names, (link) => stateOf(link.environmentId));
  });

  const outcomeOf = (row: LogRow): LinkerOutboxOutcome =>
    row.outcome === "delivered"
      ? {
          state: "delivered",
          result: row.result_json === null ? {} : decodeResult(row.result_json),
        }
      : { state: "rejected", reason: row.reason ?? "rejected" };

  /**
   * Refusals that need no look at a thread share one audit row a minute, with a count. The key
   * starts with a character no message id may contain, so a laptop cannot choose a colliding id.
   */
  const recordRefusal = (
    link: { readonly environmentId: EnvironmentId },
    reason: string,
    message: { readonly operation: string },
    nowAt: DateTime.Utc,
  ) =>
    sql`
      INSERT INTO peer_link_inbound_log (
        environment_id, message_id, operation, outcome, reason, at, repeated
      ) VALUES (
        ${link.environmentId}, ${`~rejected:${Math.floor(DateTime.toEpochMillis(nowAt) / 60_000)}`},
        ${clip(message.operation, OPERATION_MAX)}, 'rejected', ${reason}, ${DateTime.formatIso(nowAt)}, 1
      )
      ON CONFLICT(environment_id, message_id) DO UPDATE SET repeated = repeated + 1
    `.pipe(Effect.asVoid, Effect.orDie);

  const handleDetailed = Effect.fn("LinkerInbound.handle")(function* (
    link: { readonly environmentId: EnvironmentId; readonly label: string },
    message: LinkerOutboxMessage,
  ) {
    // The id keys the audit row and the delivery's command id, so it is a short plain token.
    if (!MESSAGE_ID_PATTERN.test(message.id)) {
      return {
        outcome: { state: "rejected", reason: REFUSED.badMessageId } as LinkerOutboxOutcome,
        replayed: false,
      };
    }
    const previous = yield* sql<LogRow>`
      SELECT outcome, reason, result_json FROM peer_link_inbound_log
      WHERE environment_id = ${link.environmentId} AND message_id = ${message.id}
    `.pipe(Effect.orDie);
    if (previous[0] !== undefined) return { outcome: outcomeOf(previous[0]), replayed: true };

    const parsed = parse(message);
    const inbound = yield* get(link.environmentId);
    const nowAt = yield* DateTime.now;
    const minuteAgo = DateTime.formatIso(DateTime.subtract(nowAt, { minutes: 1 }));
    const dayAgo = DateTime.formatIso(DateTime.subtract(nowAt, { days: 1 }));
    const recent = yield* sql<{ readonly n: number }>`
      SELECT COUNT(*) AS n FROM peer_link_inbound_log
      WHERE environment_id = ${link.environmentId} AND at > ${minuteAgo}
    `.pipe(
      Effect.map((rows) => rows[0]?.n ?? 0),
      Effect.orDie,
    );

    const decideOutcome = Effect.fnUntraced(function* () {
      if (!inbound.enabled) return { state: "rejected" as const, reason: REFUSED.switchOff };
      // A switch left on with no threads (an older row) takes nothing either.
      if (inbound.threadIds.length === 0) {
        return { state: "rejected" as const, reason: REFUSED.noThreads };
      }
      if (recent >= INBOUND_RATE_LIMIT_PER_MINUTE) {
        return { state: "rejected" as const, reason: REFUSED.rateLimit };
      }
      if (parsed._tag === "refuse") return { state: "rejected" as const, reason: parsed.reason };
      if (parsed._tag === "search") {
        const searchedToday = yield* sql<{ readonly n: number }>`
          SELECT COUNT(*) AS n FROM peer_link_inbound_log
          WHERE environment_id = ${link.environmentId} AND outcome = 'delivered'
            AND operation = 'search' AND at > ${dayAgo}
        `.pipe(
          Effect.map((rows) => rows[0]?.n ?? 0),
          Effect.orDie,
        );
        if (searchedToday >= SEARCH_DAILY_LIMIT) {
          return { state: "rejected" as const, reason: REFUSED.searchDailyLimit };
        }
        // Titles only, and never a look into message text, which only the filter below would hide.
        const found = yield* search
          .searchThreads({ query: parsed.payload.query, limit: SEARCH_CANDIDATES, titleOnly: true })
          .pipe(Effect.orDie);
        // Titles only: a message-text hit would tell the other side what threads here contain.
        const matches = found.matches
          .filter((hit) => hit.source === "title" && inbound.threadIds.includes(hit.threadId))
          .slice(
            0,
            Math.max(1, Math.min(parsed.payload.limit ?? SEARCH_RESULT_LIMIT, SEARCH_RESULT_LIMIT)),
          )
          .map((hit) => ({
            threadId: hit.threadId,
            projectId: hit.projectId,
            title: hit.title,
            source: "title" as const,
          }));
        return { state: "delivered" as const, result: { matches } };
      }
      const sender = message.sender;
      if (sender === undefined) return { state: "rejected" as const, reason: REFUSED.noSender };
      if (!MESSAGE_ID_PATTERN.test(sender.threadId)) {
        return { state: "rejected" as const, reason: REFUSED.badSender };
      }
      const deliveredToday = yield* sql<{ readonly n: number }>`
        SELECT COUNT(*) AS n FROM peer_link_inbound_log
        WHERE environment_id = ${link.environmentId} AND outcome = 'delivered'
          AND operation = 'send' AND at > ${dayAgo}
      `.pipe(
        Effect.map((rows) => rows[0]?.n ?? 0),
        Effect.orDie,
      );
      if (deliveredToday >= PEER_LINK_INBOUND_DAILY_LIMIT) {
        return { state: "rejected" as const, reason: REFUSED.dailyLimit };
      }
      const target = ThreadId.make(parsed.payload.threadId);
      const shell = yield* threads.getThreadShell(target).pipe(Effect.orDie);
      const refusal = threadRefusal(target, inbound, shell);
      if (refusal !== undefined || shell === null) {
        return { state: "rejected" as const, reason: refusal ?? REFUSED.noThread };
      }
      const text = parsed.payload.message;
      const sent = yield* threads
        .sendToThread({
          projectId: shell.projectId,
          commandId: CommandId.make(`command:linker:${link.environmentId}:${message.id}`),
          threadId: target,
          messageId: MessageId.make(`message:linker:${link.environmentId}:${message.id}`),
          // The environment is the one this link reaches, named as this environment names the
          // link, never what the message says it is: the agent reads it as not the user's words.
          linkedSender: {
            environmentId: link.environmentId,
            environmentLabel: cleanName(link.label, ENVIRONMENT_LABEL_MAX),
            threadId: ThreadId.make(sender.threadId),
            title: cleanName(sender.title, SENDER_TITLE_MAX),
          },
          // Providers run a command or `$skill` found in the text, so every one is quoted; a message
          // that opens like one also gets a line before it, for the parsers that read the first line.
          text: startsWithCommand(text)
            ? `${NOT_A_COMMAND_LINE}\n${quoteLinkedText(text)}`
            : quoteLinkedText(text),
          attachments: [],
          // Another machine never interrupts or steers a running turn; an idle thread starts its next one.
          mode: "queue",
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(
          Effect.map((result) => ({
            state: "delivered" as const,
            result: {
              threadId: target,
              messageId: result.message.id,
              runId: result.run.id,
              ...(result.run.delegatedTaskId === undefined
                ? {}
                : { taskId: result.run.delegatedTaskId }),
              status: result.run.status,
              delivery: result.delivery,
            },
          })),
          Effect.catch((error) =>
            Effect.succeed({
              state: "rejected" as const,
              reason: `The thread could not take the message: ${error.message ?? "refused"}`,
            }),
          ),
        );
      return sent;
    });
    const outcome: LinkerOutboxOutcome = yield* decideOutcome();

    if (outcome.state === "rejected") {
      // A refusal is answered again for the same message by looking at it again; what is kept is
      // one row a minute with a count, so a flood of refusals cannot grow the audit.
      yield* recordRefusal(link, outcome.reason, message, nowAt);
    } else {
      yield* sql`
        INSERT OR IGNORE INTO peer_link_inbound_log (
          environment_id, message_id, operation, thread_id, outcome, reason, result_json,
          sender_json, text_length, at
        ) VALUES (
          ${link.environmentId}, ${message.id}, ${clip(message.operation, OPERATION_MAX)},
          ${typeof message.payload.threadId === "string" ? clip(message.payload.threadId, SENDER_THREAD_ID_MAX) : null},
          ${outcome.state}, NULL, ${encodeJson(outcome.result)},
          ${
            message.sender === undefined
              ? null
              : encodeJson({
                  environmentId: link.environmentId,
                  threadId: clip(message.sender.threadId, SENDER_THREAD_ID_MAX),
                  title: cleanName(message.sender.title, SENDER_TITLE_MAX),
                })
          },
          ${typeof message.payload.message === "string" ? Array.from(message.payload.message).length : null},
          ${DateTime.formatIso(nowAt)}
        )
      `.pipe(Effect.orDie);
    }
    return { outcome, replayed: false };
  });

  const handle: LinkerInbound["Service"]["handle"] = (link, message) =>
    handleDetailed(link, message).pipe(Effect.map((handled) => handled.outcome));

  /** Reads a response body up to the limit, so a peer cannot make this environment hold what it sends. */
  const limitBody = Effect.fn("LinkerInbound.limitBody")(function* (
    response: HttpClientResponse.HttpClientResponse,
  ) {
    const tooLarge = () =>
      new HttpClientError.HttpClientError({
        reason: new HttpClientError.TransportError({
          request: response.request,
          description: `The linked environment's reply is larger than ${PULL_REPLY_MAX_BYTES} bytes.`,
        }),
      });
    // The web Response constructor refuses a body with these statuses, and a pull's answer is JSON.
    if (NULL_BODY_STATUSES.has(response.status)) {
      return yield* new HttpClientError.HttpClientError({
        reason: new HttpClientError.TransportError({
          request: response.request,
          description: `The linked environment answered the pull with status ${response.status}, which carries no reply.`,
        }),
      });
    }
    if (Number(response.headers["content-length"]) > PULL_REPLY_MAX_BYTES) {
      return yield* tooLarge();
    }
    const chunks: Array<Uint8Array> = [];
    let total = 0;
    yield* Stream.runForEachWhile(response.stream, (chunk) =>
      Effect.sync(() => {
        total += chunk.byteLength;
        if (total > PULL_REPLY_MAX_BYTES) return false;
        chunks.push(chunk);
        return true;
      }),
    ).pipe(Effect.mapError(() => tooLarge()));
    if (total > PULL_REPLY_MAX_BYTES) return yield* tooLarge();
    return HttpClientResponse.fromWeb(
      response.request,
      new Response(new Blob(chunks), {
        status: response.status,
        headers: new Headers(response.headers as Record<string, string>),
      }),
    );
  });

  /** One pull from a linked environment, answered; true when it brought messages. */
  const pullOnce = Effect.fn("LinkerInbound.pullOnce")(function* (link: {
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }) {
    const inbound = yield* get(link.environmentId);
    // Switch on with no thread to receive: the other side hears "not taking" at once.
    const accepting = inbound.enabled && inbound.threadIds.length > 0;
    const resolved = yield* links.resolve(link.environmentId);
    const client = yield* HttpApiClient.make(PeerPullApi, { baseUrl: resolved.url }).pipe(
      Effect.provideService(HttpClient.HttpClient, pullClient),
    );
    const headers = { authorization: `Bearer ${resolved.token}` };
    const pulled = yield* client.peerLink
      .outboxPull({
        headers,
        payload: {
          accepting,
          waitMs: accepting ? Duration.toMillis(PULL_WAIT) : 0,
          max: PULL_BATCH,
        },
      })
      .pipe(Effect.timeout(Duration.sum(PULL_WAIT, Duration.seconds(15))));
    // The reply is the other side's: only as many messages as were asked for are looked at.
    const batch = pulled.messages.slice(0, PULL_BATCH);
    const answered = yield* Effect.forEach(batch, (message) =>
      Effect.gen(function* () {
        // A link that takes nothing is not asked what the message says: no lookup, no thread, no row each.
        const handled = accepting
          ? yield* handleDetailed(
              { environmentId: link.environmentId, label: resolved.link.label },
              message,
            )
          : yield* recordRefusal(link, REFUSED.switchOff, message, yield* DateTime.now).pipe(
              Effect.as({
                outcome: { state: "rejected", reason: REFUSED.switchOff } as LinkerOutboxOutcome,
                replayed: false,
              }),
            );
        yield* client.peerLink
          .outboxAck({ headers, payload: { id: message.id, outcome: handled.outcome } })
          .pipe(Effect.timeout(ACK_TIMEOUT));
        return handled.outcome.state === "delivered" && !handled.replayed;
      }).pipe(
        // An answer that did not arrive leaves the message queued there; the next pull
        // offers it again and the recorded outcome is answered, nothing is done twice.
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not answer a linked environment's message", {
            environmentId: link.environmentId,
            cause,
          }).pipe(Effect.as(false)),
        ),
      ),
    );
    // What the pull counted, less what this round just answered.
    const queued = pulled.queued === undefined ? null : Math.max(0, pulled.queued - batch.length);
    yield* notePull(link.environmentId, queued);
    return {
      brought: pulled.messages.length > 0,
      accepting,
      useful: answered.some(Boolean),
      queued,
    };
  });

  const follow = (link: { readonly environmentId: EnvironmentId; readonly label: string }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const woken = yield* PubSub.subscribe(changes);
        let failures = 0;
        let unproductive = 0;
        let lastQueued: number | null = null;
        while (true) {
          const pulledAt = yield* Clock.currentTimeMillis;
          const result = yield* pullOnce(link).pipe(Effect.result);
          const pullMillis = (yield* Clock.currentTimeMillis) - pulledAt;
          if (result._tag === "Failure") {
            failures += 1;
            // An answer that failed leaves the count unknown, not as it was.
            yield* Ref.update(lastPulls, (all) => {
              const held = all.get(link.environmentId);
              return held === undefined
                ? all
                : new Map(all).set(link.environmentId, { at: held.at, queued: null });
            });
            // A silent peer is the common case (asleep, offline); a log line per change of state, not per try.
            if (failures === 1) {
              yield* Effect.logDebug("A linked environment's outbox could not be pulled", {
                environmentId: link.environmentId,
                error: result.failure,
              });
            }
            yield* Effect.sleep(Duration.seconds(Math.min(60, 5 * 2 ** Math.min(failures - 1, 4))));
            continue;
          }
          failures = 0;
          lastQueued = result.success.queued;
          if (result.success.accepting) {
            // A peer that keeps returning messages that were seen or refused is asked less often each time.
            unproductive = result.success.brought
              ? nextBackoffSeconds(unproductive, result.success.useful)
              : 0;
            // The long pull paces itself; only a peer that answered at once waits out the rest of a second.
            if (!result.success.brought) {
              yield* Effect.sleep(Duration.millis(Math.max(0, MIN_PULL_SPACING_MS - pullMillis)));
            } else if (unproductive > 0) yield* Effect.sleep(Duration.seconds(unproductive));
            continue;
          }
          // A switch that is off with nothing waiting at the other side is greeted rarely: turning it on wakes the loop.
          // The CLI writes the switch from another process and wakes nothing, so it is read again on a short beat.
          const hello = Duration.toMillis(lastQueued === 0 ? QUIET_HELLO : IDLE_HELLO);
          for (let waited = 0; waited < hello; waited += Duration.toMillis(SWITCH_BEAT)) {
            const wake = yield* PubSub.take(woken).pipe(Effect.timeoutOption(SWITCH_BEAT));
            if (Option.isSome(wake)) break;
            const current = yield* get(link.environmentId);
            if (current.enabled && current.threadIds.length > 0) break;
          }
        }
      }),
    );

  const supervise = Effect.gen(function* () {
    const running = yield* FiberMap.make<string>();
    yield* Effect.gen(function* () {
      const enabled = links.disabled === undefined;
      const names = enabled ? yield* links.names : [];
      const wanted = new Set(names.map((link) => link.environmentId as string));
      for (const environmentId of Array.from(running, ([key]) => key)) {
        if (!wanted.has(environmentId)) yield* FiberMap.remove(running, environmentId);
      }
      for (const link of names) {
        yield* FiberMap.run(running, link.environmentId, { onlyIfMissing: true })(follow(link));
      }
      // The audit is kept for its retention whether or not the beta is on.
      const before = DateTime.formatIso(
        DateTime.subtract(yield* DateTime.now, { days: LOG_RETENTION_DAYS }),
      );
      yield* sql`DELETE FROM peer_link_inbound_log WHERE at < ${before}`;
      if (enabled) {
        // What a forgotten link left behind goes with it.
        const held = yield* sql<{
          readonly environment_id: string;
        }>`SELECT environment_id FROM peer_link_inbound`;
        yield* Effect.forEach(
          held.filter((row) => !wanted.has(row.environment_id)),
          (row) => sql`DELETE FROM peer_link_inbound WHERE environment_id = ${row.environment_id}`,
          { discard: true },
        );
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Linked environments' outboxes: supervise failed", cause),
      ),
      Effect.repeat(Schedule.spaced(SUPERVISE_INTERVAL)),
    );
  });

  return {
    service: LinkerInbound.of({
      get,
      set,
      stateOf,
      states,
      handle,
      pullNow: Effect.fn("LinkerInbound.pullNow")((link) =>
        pullOnce(link).pipe(
          Effect.mapError((error) => new LinkerPullError({ message: String(error) })),
        ),
      ),
    }),
    supervise,
  };
});

/** The service, with a puller per link running for as long as the layer lives. */
export const layer = Layer.effect(
  LinkerInbound,
  Effect.gen(function* () {
    const { service, supervise } = yield* make;
    yield* supervise.pipe(Effect.forkScoped);
    return service;
  }),
);

/** A test layer that handles messages and sets switches but pulls nothing. */
export const layerWithoutPulling = Layer.effect(
  LinkerInbound,
  make.pipe(Effect.map(({ service }) => service)),
);
