import {
  CommandId,
  EnvironmentHttpApi,
  type EnvironmentId,
  LINKER_OUTBOX_MESSAGE_MAX_CHARACTERS,
  LinkerSearchPayload,
  LinkerSendPayload,
  type LinkerOutboxMessage,
  type LinkerOutboxOutcome,
  MessageId,
  type PeerLinkInbound,
  PeerLinkInboundError,
  type PeerLinkInboundState,
  type PeerLinkInboundSetInput,
  PEER_LINK_INBOUND_NEEDS_THREADS,
  ThreadId,
} from "@t3tools/contracts";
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
import * as SqlClient from "effect/sql/SqlClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as PeerLinks from "./PeerLinks.ts";

/** Messages one link may deliver or have refused per minute, so a loop on the other side cannot flood a thread. */
export const INBOUND_RATE_LIMIT_PER_MINUTE = 30;
const SEARCH_RESULT_LIMIT = 10;
/** How long a linking environment with its switch off waits between hellos; a switch change wakes it sooner. */
const IDLE_HELLO = Duration.seconds(20);
const PULL_WAIT = Duration.seconds(25);
const PULL_BATCH = 10;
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
} as const;

const encodeJson = (value: unknown) => JSON.stringify(value);
const decodeSend = Schema.decodeUnknownOption(LinkerSendPayload);
const decodeSearch = Schema.decodeUnknownOption(LinkerSearchPayload);

type Parsed =
  | { readonly _tag: "send"; readonly payload: LinkerSendPayload }
  | { readonly _tag: "search"; readonly payload: LinkerSearchPayload }
  | { readonly _tag: "refuse"; readonly reason: string };

/** What a message asks for, or why it is refused before anything is looked up. */
export const parse = (message: LinkerOutboxMessage): Parsed => {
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
    return Option.isNone(payload)
      ? { _tag: "refuse", reason: REFUSED.malformed }
      : { _tag: "search", payload: payload.value };
  }
  return { _tag: "refuse", reason: REFUSED.operation(message.operation) };
};

/** Why a thread cannot take a message from this link, if it cannot. An empty whitelist takes none. */
export const threadRefusal = (
  threadId: string,
  whitelist: ReadonlyArray<string>,
  shell: { readonly deletedAt: unknown; readonly archivedAt: unknown } | null,
) => {
  if (!whitelist.includes(threadId)) return REFUSED.notAllowedThread;
  if (shell === null || shell.deletedAt !== null) return REFUSED.noThread;
  if (shell.archivedAt !== null) return REFUSED.archived;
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
      { readonly brought: boolean; readonly accepting: boolean },
      LinkerPullError
    >;
  }
>()("t3/peer/LinkerInbound") {}

interface InboundRow {
  readonly environment_id: string;
  readonly enabled: number;
  readonly thread_ids_json: string;
}

interface LogRow {
  readonly outcome: string;
  readonly reason: string | null;
  readonly result_json: string | null;
}

const decodeThreadIds = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(ThreadId)),
);
const decodeResult = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)),
);

/** The per-link switch and whitelist: a table, readable and writable without a running server. */
export const inboundStore = (sql: SqlClient.SqlClient) => ({
  get: (environmentId: EnvironmentId): Effect.Effect<PeerLinkInbound> =>
    sql<InboundRow>`SELECT * FROM peer_link_inbound WHERE environment_id = ${environmentId}`.pipe(
      Effect.map(
        (rows): PeerLinkInbound => ({
          environmentId,
          enabled: rows[0]?.enabled === 1,
          threadIds: rows[0] === undefined ? [] : decodeThreadIds(rows[0].thread_ids_json),
        }),
      ),
      Effect.orDie,
    ),
  set: (input: PeerLinkInboundSetInput): Effect.Effect<PeerLinkInbound, PeerLinkInboundError> =>
    input.enabled && input.threadIds.length === 0
      ? Effect.fail(new PeerLinkInboundError({ message: PEER_LINK_INBOUND_NEEDS_THREADS }))
      : Effect.gen(function* () {
      const at = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT INTO peer_link_inbound (environment_id, enabled, thread_ids_json, updated_at)
        VALUES (${input.environmentId}, ${input.enabled ? 1 : 0}, ${encodeJson(input.threadIds)}, ${at})
        ON CONFLICT(environment_id) DO UPDATE SET
          enabled = excluded.enabled, thread_ids_json = excluded.thread_ids_json,
          updated_at = excluded.updated_at
      `;
      return {
        environmentId: input.environmentId,
        enabled: input.enabled,
        threadIds: input.threadIds,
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
  const pullClient = HttpClient.transform(httpClient, (response) =>
    Effect.provideService(response, FetchHttpClient.RequestInit, { redirect: "manual" }),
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
        WHERE environment_id = ${environmentId} AND outcome = 'delivered' AND at > ${dayAgo}
      `.pipe(Effect.orDie);
      const chosen = yield* Effect.forEach(inbound.threadIds, (threadId) =>
        threads.getThreadShell(threadId).pipe(
          Effect.map((shell) => ({ threadId, title: shell?.title ?? null })),
          // A thread that cannot be read shows without its title, never as gone.
          Effect.orElseSucceed(() => ({ threadId, title: null })),
        ),
      );
      const pulled = (yield* Ref.get(lastPulls)).get(environmentId);
      return {
        environmentId,
        enabled: inbound.enabled,
        threads: chosen,
        deliveredLastDay: traffic[0]?.n ?? 0,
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

  const handle: LinkerInbound["Service"]["handle"] = Effect.fn("LinkerInbound.handle")(
    function* (link, message) {
      const previous = yield* sql<LogRow>`
        SELECT outcome, reason, result_json FROM peer_link_inbound_log
        WHERE environment_id = ${link.environmentId} AND message_id = ${message.id}
      `.pipe(Effect.orDie);
      if (previous[0] !== undefined) return outcomeOf(previous[0]);

      const parsed = parse(message);
      const inbound = yield* get(link.environmentId);
      const nowAt = yield* DateTime.now;
      const minuteAgo = DateTime.formatIso(DateTime.subtract(nowAt, { minutes: 1 }));
      const recent = yield* sql<{ readonly n: number }>`
        SELECT COUNT(*) AS n FROM peer_link_inbound_log
        WHERE environment_id = ${link.environmentId} AND at > ${minuteAgo}
      `.pipe(
        Effect.map((rows) => rows[0]?.n ?? 0),
        Effect.orDie,
      );

      const outcome: LinkerOutboxOutcome = yield* Effect.gen(function* () {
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
          const found = yield* search
            .searchThreads({
              query: parsed.payload.query,
              limit: 50,
            })
            .pipe(Effect.orDie);
          // Titles only: a message-text hit would tell the other side what threads here contain.
          const matches = found.matches
            .filter(
              (hit) => hit.source === "title" && inbound.threadIds.includes(hit.threadId),
            )
            .slice(0, Math.min(parsed.payload.limit ?? SEARCH_RESULT_LIMIT, SEARCH_RESULT_LIMIT))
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
        const target = ThreadId.make(parsed.payload.threadId);
        const shell = yield* threads.getThreadShell(target).pipe(Effect.orDie);
        const refusal = threadRefusal(target, inbound.threadIds, shell);
        if (refusal !== undefined || shell === null) {
          return { state: "rejected" as const, reason: refusal ?? REFUSED.noThread };
        }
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
              environmentLabel: link.label,
              threadId: sender.threadId,
              title: sender.title,
            },
            text: parsed.payload.message,
            attachments: [],
            mode: parsed.payload.mode ?? "auto",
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

      yield* sql`
        INSERT OR IGNORE INTO peer_link_inbound_log (
          environment_id, message_id, operation, thread_id, outcome, reason, result_json,
          sender_json, text_length, at
        ) VALUES (
          ${link.environmentId}, ${message.id}, ${message.operation},
          ${typeof message.payload.threadId === "string" ? message.payload.threadId : null},
          ${outcome.state}, ${outcome.state === "rejected" ? outcome.reason : null},
          ${outcome.state === "delivered" ? encodeJson(outcome.result) : null},
          ${message.sender === undefined ? null : encodeJson({ environmentId: link.environmentId, ...message.sender })},
          ${typeof message.payload.message === "string" ? Array.from(message.payload.message).length : null},
          ${DateTime.formatIso(nowAt)}
        )
      `.pipe(Effect.orDie);
      return outcome;
    },
  );

  /** One pull from a linked environment, answered; true when it brought messages. */
  const pullOnce = Effect.fn("LinkerInbound.pullOnce")(function* (
    link: { readonly environmentId: EnvironmentId; readonly label: string },
  ) {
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
      .pipe(
        Effect.timeout(Duration.sum(PULL_WAIT, Duration.seconds(15))),
      );
    const answered = yield* Effect.forEach(
      pulled.messages,
      (message) =>
        handle({ environmentId: link.environmentId, label: resolved.link.label }, message).pipe(
          Effect.flatMap((outcome) =>
            client.peerLink.outboxAck({ headers, payload: { id: message.id, outcome } }),
          ),
          Effect.as(1),
          // An answer that did not arrive leaves the message queued there; the next pull
          // offers it again and the recorded outcome is answered, nothing is done twice.
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not answer a linked environment's message", {
              environmentId: link.environmentId,
              cause,
            }).pipe(Effect.as(0)),
          ),
        ),
    );
    // What the pull counted, less what this round just answered.
    yield* notePull(
      link.environmentId,
      pulled.queued === undefined
        ? null
        : Math.max(0, pulled.queued - answered.reduce((total, one) => total + one, 0)),
    );
    return { brought: pulled.messages.length > 0, accepting };
  });

  const follow = (link: { readonly environmentId: EnvironmentId; readonly label: string }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const woken = yield* PubSub.subscribe(changes);
        let failures = 0;
        while (true) {
          const result = yield* pullOnce(link).pipe(Effect.result);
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
          if (result.success.accepting) {
            // The long pull paces itself; a peer that answers at once is not asked again at once.
            if (!result.success.brought) yield* Effect.sleep(Duration.seconds(1));
            continue;
          }
          yield* PubSub.take(woken).pipe(Effect.timeoutOption(IDLE_HELLO));
        }
      }),
    );

  const supervise = Effect.gen(function* () {
    const running = yield* FiberMap.make<string>();
    yield* Effect.gen(function* () {
      const enabled = yield* links.enabled;
      const names = enabled ? yield* links.names : [];
      const wanted = new Set(names.map((link) => link.environmentId as string));
      for (const environmentId of Array.from(running, ([key]) => key)) {
        if (!wanted.has(environmentId)) yield* FiberMap.remove(running, environmentId);
      }
      for (const link of names) {
        yield* FiberMap.run(running, link.environmentId, { onlyIfMissing: true })(follow(link));
      }
      if (enabled) {
        // What a forgotten link left behind goes with it, as does an audit older than the retention.
        const before = DateTime.formatIso(
          DateTime.subtract(yield* DateTime.now, { days: LOG_RETENTION_DAYS }),
        );
        const held = yield* sql<{
          readonly environment_id: string;
        }>`SELECT environment_id FROM peer_link_inbound`;
        yield* Effect.forEach(
          held.filter((row) => !wanted.has(row.environment_id)),
          (row) =>
            sql`DELETE FROM peer_link_inbound WHERE environment_id = ${row.environment_id}`,
          { discard: true },
        );
        yield* sql`DELETE FROM peer_link_inbound_log WHERE at < ${before}`;
      }
    }).pipe(
      Effect.catchCause((cause) => Effect.logWarning("Linked environments' outboxes: supervise failed", cause)),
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
