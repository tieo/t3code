import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as ByteSize from "effect/ByteSize";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as ServerSettings from "../serverSettings.ts";
import { PersonalSettings } from "./PersonalSettings.ts";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { managedCapabilityDenial } from "@t3tools/contracts/managedPolicy";
import { PeerLinkError } from "@t3tools/contracts/peerLink";
import {
  PERSONAL_SETTINGS_MAX_BYTES,
  PERSONAL_SETTINGS_SYNC_ROUTE,
  PersonalSettingsSyncRequest,
  PersonalSettingsSyncResponse,
} from "@t3tools/contracts/personalSettings";

/** A linked environment changed on its own is heard within this, since the link is one-way. */
const SYNC_INTERVAL = Duration.minutes(1);
/** Several edits in a row go out as one exchange. */
const LOCAL_CHANGE_DEBOUNCE = Duration.seconds(2);
const EXCHANGE_TIMEOUT = Duration.seconds(20);
const NO_STORE = { "cache-control": "no-store" };

/** How the last exchange with one linked environment went; the Settings status row reads this. */
export interface PersonalSettingsLinkStatus {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly lastSyncedAt: DateTime.Utc | null;
  /** Why the last attempt failed, in words for the person; null after a success. */
  readonly problem: string | null;
}

interface ExchangeStatus extends PersonalSettingsLinkStatus {
  readonly unreachableSinceMs: number | null;
  readonly warned: boolean;
}

export class PersonalSettingsSync extends Context.Service<
  PersonalSettingsSync,
  {
    /** Exchanges with every linked environment now. */
    readonly syncNow: Effect.Effect<void>;
    readonly status: Effect.Effect<ReadonlyArray<PersonalSettingsLinkStatus>>;
  }
>()("t3/personalSettings/PersonalSettingsSync") {}

const encodeRequest = Schema.encodeEffect(Schema.fromJsonString(PersonalSettingsSyncRequest));
const decodeResponse = Schema.decodeUnknownEffect(
  Schema.fromJsonString(PersonalSettingsSyncResponse),
);
const decodeRequest = Schema.decodeUnknownEffect(PersonalSettingsSyncRequest);
const encodeResponse = Schema.encodeEffect(PersonalSettingsSyncResponse);

class ReplyTooLarge extends Schema.TaggedError<ReplyTooLarge>()("ReplyTooLarge", {}) {}

class ExchangeRefused extends Schema.TaggedError<ExchangeRefused>()("ExchangeRefused", {
  environmentId: Schema.String,
  label: Schema.String,
  peerVersion: Schema.NullOr(Schema.String),
  status: Schema.Number,
  /** The peer's `error` code, such as `needs_full_access`, when its reply named one. */
  reason: Schema.NullOr(Schema.String),
}) {
  override get message(): string {
    const version = this.peerVersion === null ? "" : `, T3 Code ${this.peerVersion}`;
    const reason = this.reason === null ? "" : ` ${this.reason}`;
    return `'${this.label}' (${this.environmentId}${version}) refused settings sync: HTTP ${this.status}${reason}`;
  }
}

const RefusalReply = Schema.fromJsonString(Schema.Struct({ error: Schema.String }));
const decodeRefusal = Schema.decodeUnknownEffect(RefusalReply);

const isExchangeRefused = Schema.is(ExchangeRefused);
const isReplyTooLarge = Schema.is(ReplyTooLarge);
const isPeerLinkError = Schema.is(PeerLinkError);

const isTransportFailure = (error: unknown): boolean =>
  HttpClientError.isHttpClientError(error) && error.reason._tag === "TransportError";

const isOffline = (error: unknown): boolean =>
  isPeerLinkError(error) && error.reason === "unreachable";

const isUnreachable = (error: unknown): boolean => isOffline(error) || isTransportFailure(error);

const problemOf = (error: unknown): string => {
  if (isExchangeRefused(error)) {
    return error.status === 403
      ? "This link may not change settings there. Link it with full access."
      : error.status === 404
        ? "That environment runs a version without settings sync."
        : error.status === 401
          ? "That environment no longer accepts this link. Link it again."
          : `That environment answered HTTP ${error.status}.`;
  }
  if (isReplyTooLarge(error)) return "That environment sent more settings than sync accepts.";
  return "That environment could not be reached.";
};

/** Reads a reply up to the cap, stopping as soon as it passes it, with or without a length header. */
const readCapped = <E>(body: Stream.Stream<Uint8Array, E>) =>
  body.pipe(
    Stream.runFoldEffect(
      () => ({ chunks: [] as Uint8Array[], bytes: 0 }),
      (read, chunk) => {
        const bytes = read.bytes + chunk.byteLength;
        if (bytes > PERSONAL_SETTINGS_MAX_BYTES) return Effect.fail(new ReplyTooLarge());
        read.chunks.push(chunk);
        return Effect.succeed({ chunks: read.chunks, bytes });
      },
    ),
    Effect.map(({ chunks, bytes }) => {
      const joined = new Uint8Array(bytes);
      let offset = 0;
      for (const chunk of chunks) {
        joined.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return new TextDecoder().decode(joined);
    }),
  );

const make = Effect.gen(function* () {
  const personal = yield* PersonalSettings;
  const links = yield* PeerLinks.PeerLinks;
  const httpClient = yield* HttpClient.HttpClient;
  const statuses = yield* Ref.make(new Map<EnvironmentId, ExchangeStatus>());

  /**
   * Sends this environment's document to one it links to, which merges it as a trusted caller.
   * The reply changes this environment only when it comes from the configured seed: a machine
   * this one links to is trusted there, not here.
   */
  const exchangeWith = Effect.fn("PersonalSettingsSync.exchangeWith")(function* (
    environmentId: EnvironmentId,
    label: string,
  ) {
    const outcome = yield* Effect.gen(function* () {
      const resolved = yield* links.resolve(environmentId);
      const body = yield* encodeRequest({ document: yield* personal.document });
      const response = yield* httpClient.execute(
        HttpClientRequest.post(`${resolved.url}${PERSONAL_SETTINGS_SYNC_ROUTE}`).pipe(
          HttpClientRequest.setHeaders({ authorization: `Bearer ${resolved.token}` }),
          HttpClientRequest.setBody(HttpBody.text(body, "application/json")),
        ),
      );
      if (response.status !== 200) {
        const reason = yield* readCapped(response.stream).pipe(
          Effect.flatMap(decodeRefusal),
          Effect.map((reply) => reply.error),
          // Older peers and proxies answer refusals without this body; the status still says it.
          Effect.orElseSucceed(() => null),
        );
        return yield* new ExchangeRefused({
          environmentId,
          label,
          peerVersion: resolved.serverVersion ?? null,
          status: response.status,
          reason,
        });
      }
      if ((yield* personal.seed) !== environmentId) return;
      const text = yield* readCapped(response.stream);
      const answer = yield* decodeResponse(text);
      yield* personal.merge(answer.document, environmentId);
    }).pipe(
      // A repeated POST is safe because peers merge only newer settings entries.
      Effect.retry({
        times: 1,
        while: isTransportFailure,
      }),
      Effect.timeout(EXCHANGE_TIMEOUT),
      Effect.result,
    );
    const now = yield* DateTime.now;
    const problem = outcome._tag === "Success" ? null : problemOf(outcome.failure);
    const unreachable = outcome._tag === "Failure" && isUnreachable(outcome.failure);
    // A peer that answers nothing is asleep, offline or restarting: Settings shows that, and the
    // next round recovers it. Only a peer that answered yet still could not sync is unexpected.
    const offline = outcome._tag === "Failure" && isOffline(outcome.failure);
    const nowMs = DateTime.toEpochMillis(now);
    const warn = yield* Ref.modify(statuses, (current) => {
      const previous = current.get(environmentId);
      const sameFailure =
        previous?.problem === problem && (previous?.unreachableSinceMs != null) === unreachable;
      const unreachableSinceMs = unreachable
        ? ((sameFailure ? previous?.unreachableSinceMs : null) ?? nowMs)
        : null;
      const warned = sameFailure && previous?.warned === true;
      // The status updates on every attempt. A restart can recover by the next periodic exchange.
      const report =
        problem !== null &&
        !offline &&
        !warned &&
        (unreachableSinceMs === null ||
          nowMs - unreachableSinceMs >= Duration.toMillis(SYNC_INTERVAL));
      const next = new Map(current);
      next.set(environmentId, {
        environmentId,
        label,
        lastSyncedAt: problem === null ? now : (previous?.lastSyncedAt ?? null),
        problem,
        unreachableSinceMs,
        warned: warned || report,
      });
      return [report, next];
    });
    if (warn) {
      yield* Effect.logWarning("Personal settings did not sync with a linked environment.", {
        environmentId,
        problem,
        cause: outcome._tag === "Failure" ? outcome.failure : undefined,
      });
    }
  });

  const syncNow = Effect.gen(function* () {
    const names =
      links.disabled === undefined ? yield* links.names.pipe(Effect.orElseSucceed(() => [])) : [];
    yield* Ref.update(
      statuses,
      (current) =>
        new Map(
          names.map(({ environmentId, label }) => [
            environmentId,
            current.get(environmentId) ?? {
              environmentId,
              label,
              lastSyncedAt: null,
              problem: null,
              unreachableSinceMs: null,
              warned: false,
            },
          ]),
        ),
    );
    yield* Effect.forEach(names, (link) => exchangeWith(link.environmentId, link.label), {
      concurrency: 4,
      discard: true,
    });
  }).pipe(Effect.withSpan("PersonalSettingsSync.syncNow"));

  yield* personal.changes.pipe(
    Stream.debounce(LOCAL_CHANGE_DEBOUNCE),
    Stream.runForEach(() => syncNow),
    Effect.forkScoped,
  );
  yield* syncNow.pipe(Effect.repeat(Schedule.spaced(SYNC_INTERVAL)), Effect.forkScoped);

  return PersonalSettingsSync.of({
    syncNow,
    status: Ref.get(statuses).pipe(
      Effect.map((current) =>
        [...current.values()].map(({ environmentId, label, lastSyncedAt, problem }) => ({
          environmentId,
          label,
          lastSyncedAt,
          problem,
        })),
      ),
    ),
  });
});

export const layer = Layer.effect(PersonalSettingsSync, make);

const refusal = (status: number, error: string) =>
  HttpServerResponse.jsonUnsafe({ error }, { status, headers: NO_STORE });

/**
 * Admits a linked environment's exchange: its own link session, no browser origin, the beta on,
 * and full access, since merging writes this environment's settings. Sync has no narrower scope:
 * a link that may not do everything here may not change its settings either.
 */
const syncRoute = (links: PeerLinks.PeerLinks["Service"], self: EnvironmentId) =>
  HttpRouter.add(
    "POST",
    PERSONAL_SETTINGS_SYNC_ROUTE,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      if (request.headers.origin !== undefined) return refusal(403, "origin_not_allowed");
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const client = yield* auth.authenticateMcpClient(request).pipe(Effect.option);
      if (client._tag === "None") return refusal(401, "unauthorized");
      if (!client.value.peerLink) return refusal(403, "not_a_link_session");
      if (client.value.access !== "full-access") return refusal(403, "needs_full_access");
      const settings = yield* ServerSettings.ServerSettingsService;
      if (managedCapabilityDenial(settings.managedPolicy, "linkedEnvironments") !== undefined) {
        return refusal(403, "linked_environments_off");
      }
      const body = yield* request.json.pipe(
        Effect.provideService(
          HttpIncomingMessage.MaxBodySize,
          ByteSize.bytes(PERSONAL_SETTINGS_MAX_BYTES),
        ),
        Effect.flatMap(decodeRequest),
        Effect.option,
      );
      if (body._tag === "None") return refusal(400, "invalid_request");
      const personal = yield* PersonalSettings;
      // Registration supplies a claim. Only a live reverse link has checked the peer descriptor.
      const claimed = client.value.verifiedPeer ? client.value.peerEnvironmentId : undefined;
      const from =
        claimed === undefined || claimed === self
          ? null
          : yield* links.names.pipe(
              Effect.map((names) =>
                names.some((link) => link.environmentId === claimed) ? claimed : null,
              ),
              Effect.orElseSucceed(() => null),
            );
      const merged = yield* personal.merge(body.value.document, from).pipe(Effect.option);
      if (merged._tag === "None") return refusal(500, "merge_failed");
      const encoded = yield* encodeResponse({ document: merged.value }).pipe(Effect.option);
      if (encoded._tag === "None") return refusal(500, "merge_failed");
      return HttpServerResponse.jsonUnsafe(encoded.value, { headers: NO_STORE });
    }),
  );

/** Where linked environments exchange personal settings with this one. */
export const routeLayer = Layer.unwrap(
  Effect.gen(function* () {
    const links = yield* PeerLinks.PeerLinks;
    const self = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
    return syncRoute(links, self);
  }),
);
