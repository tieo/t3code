import {
  EnvironmentId,
  LINKER_OUTBOX_MAX_QUEUED_PER_SESSION,
  LINKER_OUTBOX_MAX_WAIT_MS,
  LINKER_OUTBOX_MESSAGE_MAX_CHARACTERS,
  LINKER_OUTBOX_MESSAGE_TTL_MS,
  type LinkerOutboxAck,
  type LinkerOutboxAckResult,
  type LinkerOutboxMessage,
  type LinkerOutboxOperation,
  type LinkerOutboxPullRequest,
  type LinkerOutboxPullResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as SessionStore from "../auth/SessionStore.ts";

/** A linker that has not pulled for this long no longer counts as answering. */
const LINKER_SEEN_WINDOW = Duration.seconds(90);
/** How often rows past their end, or whose link was revoked, are settled without anyone asking. */
const SWEEP_INTERVAL = Duration.seconds(30);
/** How long a sender waits for the linking environment to pick its message up before it hears `queued`. */
const SUBMIT_WAIT = Duration.seconds(20);
/** A search is only worth an answer now. */
const SEARCH_TTL_MS = 60_000;

export interface LinkerPull {
  readonly sessionId: string;
  /** The environment the link's session named when it was approved. */
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

export interface LinkerEntry {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly accepting: boolean;
  readonly answering: boolean;
  readonly queued: number;
  /** When the link's session ends unless used again. */
  readonly expiresAt: DateTime.Utc | undefined;
}

export type SubmitOutcome =
  | { readonly state: "delivered"; readonly result: Record<string, unknown> }
  | { readonly state: "queued"; readonly id: string; readonly queued: number };

interface OutboxRow {
  readonly id: string;
  readonly session_id: string;
  readonly environment_id: string;
  readonly operation: string;
  readonly payload_json: string;
  readonly sender_json: string | null;
  readonly state: string;
  readonly result_json: string | null;
  readonly reason: string | null;
  readonly created_at: string;
  readonly expires_at: string;
}

interface PeerRow {
  readonly session_id: string;
  readonly environment_id: string;
  readonly label: string;
  readonly accepting: number;
  readonly seen_at: string;
}

const failure = (code: OrchestratorMcpFailure["code"], message: string) =>
  new OrchestratorMcpFailure({ code, message });

const REFUSED_SWITCH_OFF =
  "The environment that linked this one does not take messages from here. Its user turns that on for this link in its Settings → Linked environments.";

const decodeJsonObject = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)),
);
const encodeJson = (value: unknown) => JSON.stringify(value);

/**
 * What this environment's agents ask of the environment that linked it. The linking environment is
 * the only one that dials: it pulls from here over its own link and answers each message, so this
 * environment holds no credential for it. Rows belong to the link's session, which names the
 * environment, so no other link session reads them.
 */
export class LinkerOutbox extends Context.Service<
  LinkerOutbox,
  {
    /** Records a pull from a linking environment and returns what waits for it, holding the call open up to `waitMs`. */
    readonly pull: (
      from: LinkerPull,
      request: LinkerOutboxPullRequest,
    ) => Effect.Effect<LinkerOutboxPullResult>;
    /** Records the linking environment's answer to a message it pulled. */
    readonly ack: (sessionId: string, ack: LinkerOutboxAck) => Effect.Effect<LinkerOutboxAckResult>;
    /** The environments that linked this one, as far as they pulled while their session is live. */
    readonly linkers: Effect.Effect<ReadonlyArray<LinkerEntry>>;
    /** Whether the environment has linked this one and its messages are still kept, revoked or not. */
    readonly isLinker: (environmentId: EnvironmentId) => Effect.Effect<boolean>;
    /**
     * Queues an operation for a linking environment and waits for it up to `SUBMIT_WAIT`. A message
     * it refused or that ran out of time fails; `requestId` makes a retry read the same row.
     */
    readonly submit: (input: {
      readonly environmentId: EnvironmentId;
      readonly operation: LinkerOutboxOperation;
      readonly payload: Record<string, unknown>;
      readonly sender?: { readonly threadId: string; readonly title: string } | undefined;
      readonly requestId: string;
    }) => Effect.Effect<SubmitOutcome, OrchestratorMcpFailure>;
    /** Settles expired rows and rows whose link session ended. */
    readonly sweep: Effect.Effect<void>;
  }
>()("t3/peer/LinkerOutbox") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const sessions = yield* SessionStore.SessionStore;
  const changed = yield* PubSub.sliding<void>(1);

  const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const liveSessions = sessions.listActive().pipe(
    Effect.map((list) => new Map(list.map((session) => [session.sessionId as string, session]))),
    // Unknown must not read as revoked: a row is dropped only for a session the store says is gone.
    Effect.asSome,
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not list sessions for the linker outbox", cause).pipe(
        Effect.as(Option.none<Map<string, { readonly expiresAt: DateTime.Utc }>>()),
      ),
    ),
  );

  const readRow = (id: string) =>
    sql<OutboxRow>`SELECT * FROM linker_outbox WHERE id = ${id}`.pipe(
      Effect.map((rows) => Option.fromNullishOr(rows[0])),
      Effect.orDie,
    );

  const settle = Effect.fn("LinkerOutbox.settle")(function* (
    id: string,
    state: "delivered" | "rejected" | "expired",
    detail: { readonly result?: unknown; readonly reason?: string },
    /** The state the row must be in: a delivery the sweep already expired still counts. */
    from: "queued" | "expired" = "queued",
  ) {
    const at = yield* now;
    yield* sql`
      UPDATE linker_outbox
      SET state = ${state},
          result_json = ${detail.result === undefined ? null : encodeJson(detail.result)},
          reason = ${detail.reason ?? null},
          updated_at = ${at}
      WHERE id = ${id} AND state = ${from}
    `.pipe(Effect.orDie);
    yield* PubSub.publish(changed, undefined);
  });

  const queuedFor = (sessionId: string, limit: number) =>
    now.pipe(
      Effect.flatMap(
        (at) => sql<OutboxRow>`
          SELECT * FROM linker_outbox
          WHERE session_id = ${sessionId} AND state = 'queued' AND expires_at > ${at}
          ORDER BY created_at, id LIMIT ${limit}
        `,
      ),
      Effect.orDie,
    );

  const rowCount = (sessionId: string) =>
    sql<{ readonly n: number }>`
      SELECT COUNT(*) AS n FROM linker_outbox WHERE session_id = ${sessionId} AND state = 'queued'
    `.pipe(
      Effect.map((rows) => rows[0]?.n ?? 0),
      Effect.orDie,
    );

  const toMessage = (row: OutboxRow): LinkerOutboxMessage => ({
    id: row.id,
    operation: row.operation,
    payload: decodeJsonObject(row.payload_json),
    ...(row.sender_json === null
      ? {}
      : { sender: JSON.parse(row.sender_json) as { threadId: never; title: string } }),
  });

  const pull: LinkerOutbox["Service"]["pull"] = Effect.fn("LinkerOutbox.pull")(
    function* (from, request) {
      const at = yield* now;
      yield* sql`
        INSERT INTO linker_peers (session_id, environment_id, label, accepting, seen_at)
        VALUES (${from.sessionId}, ${from.environmentId}, ${from.label}, ${request.accepting ? 1 : 0}, ${at})
        ON CONFLICT(session_id) DO UPDATE SET
          environment_id = excluded.environment_id, label = excluded.label,
          accepting = excluded.accepting, seen_at = excluded.seen_at
      `.pipe(Effect.orDie);
      if (!request.accepting) {
        // A linking environment that takes nothing answers at once: what waits is refused, so the
        // sender hears why instead of waiting out a day.
        yield* sql<{ readonly id: string }>`
          SELECT id FROM linker_outbox WHERE session_id = ${from.sessionId} AND state = 'queued'
        `.pipe(
          Effect.flatMap((rows) =>
            Effect.forEach(
              rows,
              (row) => settle(row.id, "rejected", { reason: REFUSED_SWITCH_OFF }),
              {
                discard: true,
              },
            ),
          ),
          Effect.orDie,
        );
        return { messages: [], queued: 0 };
      }
      // Subscribed before the first look, so a message queued in between wakes the wait instead of
      // sitting until the poll runs out.
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(changed);
          const first = yield* queuedFor(from.sessionId, request.max);
          if (first.length > 0 || request.waitMs <= 0) {
            return { messages: first.map(toMessage), queued: yield* rowCount(from.sessionId) };
          }
          yield* PubSub.take(subscription).pipe(
            Effect.timeoutOption(
              Duration.millis(Math.min(request.waitMs, LINKER_OUTBOX_MAX_WAIT_MS)),
            ),
          );
          const after = yield* queuedFor(from.sessionId, request.max);
          return { messages: after.map(toMessage), queued: yield* rowCount(from.sessionId) };
        }),
      );
    },
  );

  const ack: LinkerOutbox["Service"]["ack"] = Effect.fn("LinkerOutbox.ack")(
    function* (sessionId, answer) {
      const row = yield* readRow(answer.id);
      // A session answers only its own rows, and a settled row stays as it was settled.
      if (Option.isNone(row) || row.value.session_id !== sessionId) return { recorded: false };
      // The linking side delivered it after the sweep expired the row: it was sent, so it reads as sent.
      if (row.value.state === "expired" && answer.outcome.state === "delivered") {
        yield* settle(answer.id, "delivered", { result: answer.outcome.result }, "expired");
        return { recorded: true };
      }
      if (row.value.state !== "queued") return { recorded: false };
      yield* answer.outcome.state === "delivered"
        ? settle(answer.id, "delivered", { result: answer.outcome.result })
        : settle(answer.id, "rejected", { reason: answer.outcome.reason });
      return { recorded: true };
    },
  );

  const peers = sql<PeerRow>`SELECT * FROM linker_peers`.pipe(Effect.orDie);

  const linkers: LinkerOutbox["Service"]["linkers"] = Effect.gen(function* () {
    const live = yield* liveSessions;
    const at = DateTime.toEpochMillis(yield* DateTime.now);
    const rows = yield* peers;
    const entries = yield* Effect.forEach(
      rows.filter((row) => Option.isNone(live) || live.value.has(row.session_id)),
      (row) =>
        rowCount(row.session_id).pipe(
          Effect.map((queued): LinkerEntry => ({
            environmentId: EnvironmentId.make(row.environment_id),
            label: row.label,
            accepting: row.accepting === 1,
            answering: at - Date.parse(row.seen_at) < Duration.toMillis(LINKER_SEEN_WINDOW),
            queued,
            expiresAt: Option.isSome(live) ? live.value.get(row.session_id)?.expiresAt : undefined,
          })),
        ),
    );
    // One entry per environment: the session that pulled last.
    const byEnvironment = new Map<string, LinkerEntry>();
    for (const entry of entries) byEnvironment.set(entry.environmentId, entry);
    return [...byEnvironment.values()];
  });

  /** The live session of the linking environment that pulled most recently. */
  const sessionOf = Effect.fn("LinkerOutbox.sessionOf")(function* (environmentId: EnvironmentId) {
    const live = yield* liveSessions;
    const rows = yield* sql<PeerRow>`
      SELECT * FROM linker_peers WHERE environment_id = ${environmentId} ORDER BY seen_at DESC
    `.pipe(Effect.orDie);
    return Option.fromNullishOr(
      rows.find((row) => Option.isNone(live) || live.value.has(row.session_id)),
    );
  });

  // Known until its rows are swept, past a revocation, so a send still reads how it ended.
  const isLinker: LinkerOutbox["Service"]["isLinker"] = (environmentId) =>
    sql<{ readonly n: number }>`
      SELECT COUNT(*) AS n FROM linker_peers WHERE environment_id = ${environmentId}
    `.pipe(
      Effect.map((rows) => (rows[0]?.n ?? 0) > 0),
      Effect.orDie,
    );

  const finished = (row: OutboxRow) => {
    if (row.state === "delivered") {
      return Option.some({
        state: "delivered" as const,
        result: row.result_json === null ? {} : decodeJsonObject(row.result_json),
      });
    }
    return Option.none();
  };

  const failureOf = (row: OutboxRow) =>
    row.state === "rejected"
      ? failure("capability_denied", `Rejected: ${row.reason ?? "no reason given"}`)
      : failure(
          "orchestration_error",
          "Not delivered: the environment that linked this one did not pick the message up in time. Nothing was sent.",
        );

  const submit: LinkerOutbox["Service"]["submit"] = Effect.fn("LinkerOutbox.submit")(
    function* (input) {
      const text = typeof input.payload.message === "string" ? input.payload.message : "";
      if (Array.from(text).length > LINKER_OUTBOX_MESSAGE_MAX_CHARACTERS) {
        return yield* failure(
          "invalid_request",
          `A message to the environment that linked this one is at most ${LINKER_OUTBOX_MESSAGE_MAX_CHARACTERS} characters.`,
        );
      }
      const id = input.requestId;
      const existing = yield* readRow(id);
      if (Option.isSome(existing) && existing.value.environment_id !== input.environmentId) {
        return yield* failure("invalid_request", "That request id belongs to another message.");
      }
      const peer = yield* sessionOf(input.environmentId);
      if (Option.isNone(existing)) {
        if (Option.isNone(peer)) {
          return yield* failure(
            "invalid_request",
            "That environment has not linked this one, or its link was revoked.",
          );
        }
        if (peer.value.accepting === 0)
          return yield* failure("capability_denied", REFUSED_SWITCH_OFF);
        if ((yield* rowCount(peer.value.session_id)) >= LINKER_OUTBOX_MAX_QUEUED_PER_SESSION) {
          return yield* failure(
            "invalid_request",
            `${LINKER_OUTBOX_MAX_QUEUED_PER_SESSION} messages already wait for the environment that linked this one. Send again once it has picked some up.`,
          );
        }
        const created = yield* now;
        const ttl = input.operation === "search" ? SEARCH_TTL_MS : LINKER_OUTBOX_MESSAGE_TTL_MS;
        yield* sql`
          INSERT OR IGNORE INTO linker_outbox (
            id, session_id, environment_id, operation, payload_json, sender_json,
            state, created_at, expires_at, updated_at
          ) VALUES (
            ${id}, ${peer.value.session_id}, ${input.environmentId}, ${input.operation},
            ${encodeJson(input.payload)},
            ${input.sender === undefined ? null : encodeJson(input.sender)},
            'queued', ${created},
            ${DateTime.formatIso(DateTime.add(DateTime.makeUnsafe(created), { milliseconds: ttl }))},
            ${created}
          )
        `.pipe(Effect.orDie);
        yield* PubSub.publish(changed, undefined);
      }
      const wait = Effect.scoped(
        PubSub.subscribe(changed).pipe(
          Effect.flatMap((subscription) =>
            Effect.gen(function* () {
              while (true) {
                const row = yield* readRow(id);
                if (Option.isNone(row)) return Option.none<OutboxRow>();
                if (row.value.state !== "queued") return row;
                yield* PubSub.take(subscription);
              }
            }),
          ),
        ),
      ).pipe(Effect.timeoutOption(SUBMIT_WAIT), Effect.map(Option.flatten));
      const settled = yield* wait;
      const row = Option.isSome(settled)
        ? settled.value
        : Option.getOrUndefined(yield* readRow(id));
      if (row === undefined) return yield* failure("orchestration_error", "The message was lost.");
      if (row.state === "queued") {
        return { state: "queued" as const, id, queued: yield* rowCount(row.session_id) };
      }
      const done = finished(row);
      return Option.isSome(done) ? done.value : yield* failureOf(row);
    },
  );

  const sweep: LinkerOutbox["Service"]["sweep"] = Effect.gen(function* () {
    const at = yield* now;
    const due = yield* sql<OutboxRow>`
      SELECT * FROM linker_outbox WHERE state = 'queued' AND expires_at <= ${at}
    `.pipe(Effect.orDie);
    yield* Effect.forEach(due, (row) => settle(row.id, "expired", { reason: "expired" }), {
      discard: true,
    });
    const live = yield* liveSessions;
    if (Option.isNone(live)) return;
    const queued = yield* sql<OutboxRow>`
      SELECT * FROM linker_outbox WHERE state = 'queued'
    `.pipe(Effect.orDie);
    yield* Effect.forEach(
      queued.filter((row) => !live.value.has(row.session_id)),
      (row) => settle(row.id, "rejected", { reason: "the link was revoked" }),
      { discard: true },
    );
    // Settled rows are kept a week so a retry still reads its outcome, then go.
    const week = DateTime.formatIso(DateTime.subtract(DateTime.makeUnsafe(at), { days: 7 }));
    yield* sql`
      DELETE FROM linker_outbox WHERE state != 'queued' AND updated_at < ${week}
    `.pipe(Effect.orDie);
    yield* sql`
      DELETE FROM linker_peers WHERE session_id NOT IN (SELECT session_id FROM linker_outbox)
        AND seen_at < ${week}
    `.pipe(Effect.orDie);
  });

  return LinkerOutbox.of({ pull, ack, linkers, isLinker, submit, sweep });
});

/** A test layer whose sweep runs only when a test calls it, instead of every 30 seconds of a TestClock a test advances by days. */
export const layerWithoutSweeping = Layer.effect(LinkerOutbox, make);

/** The outbox, with its sweep running for as long as the layer lives. */
export const layer = Layer.effect(
  LinkerOutbox,
  Effect.gen(function* () {
    const outbox = yield* make;
    yield* outbox.sweep.pipe(
      Effect.catchCause((cause) => Effect.logWarning("Linker outbox sweep failed", cause)),
      Effect.repeat(Schedule.spaced(SWEEP_INTERVAL)),
      Effect.forkScoped,
    );
    return outbox;
  }),
);
