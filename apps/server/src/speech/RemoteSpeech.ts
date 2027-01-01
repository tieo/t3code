import { resolveEnvironmentUrl } from "@t3tools/shared/advertisedEndpoint";
import { encodeSpeechPcmRequest } from "@t3tools/shared/speech";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";

import { upstreamWebSocketConstructor } from "../device/DeviceHubProxy.ts";
import * as PeerEnvironmentForward from "../peer/PeerEnvironmentForward.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  EnvironmentSpeechStatus,
  EnvironmentSpeechTranscriptionResult,
  SPEECH_STREAM_PATH,
  type SpeechAudioEncoding,
  SpeechStreamCommand,
  SpeechStreamEvent,
  type SpeechStreamText,
  type SpeechTranscriptionOptions,
} from "@t3tools/contracts/speech";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PeerLinkName } from "@t3tools/contracts/peerLink";

/**
 * Why a linked environment did not transcribe: it cannot be reached or refused this one's session
 * (`unavailable`, `refused`), it answered something this version cannot read (`protocol`), or it
 * reported its own failure (`failed`). Deadlines are the caller's.
 */
export class RemoteSpeechError extends Schema.TaggedError<RemoteSpeechError>()(
  "RemoteSpeechError",
  {
    reason: Schema.Literals(["unavailable", "refused", "protocol", "failed"]),
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export type RemoteSpeechUpdate = {
  readonly revision: number;
  readonly text: SpeechStreamText | null;
};

/** One live recording on a linked environment. Closing its scope ends it there. */
export type RemoteSpeechStream = {
  readonly feed: (pcm: Uint8Array) => Effect.Effect<RemoteSpeechUpdate, RemoteSpeechError>;
  readonly finish: Effect.Effect<string, RemoteSpeechError>;
};

export type RemoteSpeechWire = {
  readonly audioEncoding: SpeechAudioEncoding;
  readonly partialText: boolean;
};

/**
 * Speech on a linked environment, over the same `/ws/voice` and `/api/voice/*` routes its own
 * clients use, with the client session this environment forwards it with.
 */
export class RemoteSpeech extends Context.Service<
  RemoteSpeech,
  {
    /** The linked environments that could transcribe. */
    readonly links: Effect.Effect<ReadonlyArray<PeerLinkName>, RemoteSpeechError>;
    readonly status: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<
      { readonly label: string; readonly status: EnvironmentSpeechStatus },
      RemoteSpeechError
    >;
    readonly openStream: (
      environmentId: EnvironmentId,
      options: SpeechTranscriptionOptions,
      wire: RemoteSpeechWire,
    ) => Effect.Effect<RemoteSpeechStream, RemoteSpeechError, Scope.Scope>;
    /** `pcm` is 16 kHz mono Float32 PCM. */
    readonly transcribe: (
      environmentId: EnvironmentId,
      pcm: Uint8Array,
      options: SpeechTranscriptionOptions,
    ) => Effect.Effect<string, RemoteSpeechError>;
  }
>()("t3/speech/RemoteSpeech") {}

/**
 * Pairs a stream's events with the one request waiting for each. Every audio frame is answered by
 * exactly one update with a newer revision, so an update that is not newer, or a second `ready` or
 * `finished`, is an answer that came twice and is dropped rather than taken for the next frame's.
 */
export function makeReplyFilter() {
  let revision = 0;
  let ready = false;
  let finished = false;
  let dropped = 0;
  return {
    accept(event: SpeechStreamEvent): boolean {
      const fresh =
        event.type === "ready"
          ? !ready
          : event.type === "update"
            ? event.revision > revision
            : event.type === "finished"
              ? !finished
              : true;
      if (!fresh) {
        dropped += 1;
        return false;
      }
      if (event.type === "ready") ready = true;
      if (event.type === "update") revision = event.revision;
      if (event.type === "finished") finished = true;
      return true;
    },
    get dropped() {
      return dropped;
    },
  };
}

const decodeEvent = Schema.decodeUnknownOption(Schema.fromJsonString(SpeechStreamEvent));
const encodeCommand = Schema.encodeEffect(Schema.fromJsonString(SpeechStreamCommand));
const decodeStatus = Schema.decodeUnknownEffect(EnvironmentSpeechStatus);
const decodeTranscription = Schema.decodeUnknownEffect(EnvironmentSpeechTranscriptionResult);

const make = Effect.gen(function* () {
  const forward = yield* PeerEnvironmentForward.PeerEnvironmentForward;
  const peerLinks = yield* PeerLinks.PeerLinks;
  // The session's token goes only to the address that answered as the linked environment.
  const httpClient = HttpClient.transform(yield* HttpClient.HttpClient, (response) =>
    Effect.provideService(response, FetchHttpClient.RequestInit, { redirect: "manual" }),
  );

  const target = Effect.fnUntraced(function* (environmentId: EnvironmentId) {
    const resolved = yield* forward.target(environmentId).pipe(
      Effect.mapError(
        (error) =>
          new RemoteSpeechError({
            reason: error.reason === "unreachable" ? "unavailable" : "refused",
            message: error.message,
          }),
      ),
    );
    if (!resolved.scopes.includes(AuthOrchestrationOperateScope))
      return yield* new RemoteSpeechError({
        reason: "refused",
        message: `The session ${resolved.label} gave this environment cannot record.`,
      });
    return resolved;
  });

  const request = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
    build: (url: string) => HttpClientRequest.HttpClientRequest,
    path: string,
  ) {
    const resolved = yield* target(environmentId);
    const response = yield* httpClient
      .execute(
        build(resolveEnvironmentUrl(resolved.url, path).toString()).pipe(
          HttpClientRequest.bearerToken(resolved.token),
        ),
      )
      .pipe(
        Effect.mapError(
          (cause) =>
            new RemoteSpeechError({
              reason: "unavailable",
              message: `${resolved.label} did not answer.`,
              cause,
            }),
        ),
      );
    if (response.status === 401) {
      yield* forward.invalidate(environmentId, resolved.token);
      return yield* new RemoteSpeechError({
        reason: "refused",
        message: `${resolved.label} refused this environment's session.`,
      });
    }
    if (response.status !== 200)
      return yield* new RemoteSpeechError({
        reason: "failed",
        message: `${resolved.label} answered ${response.status}.`,
      });
    const body = yield* response.json.pipe(
      Effect.mapError(
        (cause) =>
          new RemoteSpeechError({
            reason: "protocol",
            message: `${resolved.label} sent an unreadable answer.`,
            cause,
          }),
      ),
    );
    return { label: resolved.label, body };
  });

  const unreadable = (label: string) => (cause: unknown) =>
    new RemoteSpeechError({
      reason: "protocol",
      message: `${label} sent an unreadable answer.`,
      cause,
    });

  const status: RemoteSpeech["Service"]["status"] = Effect.fn("RemoteSpeech.status")(
    function* (environmentId) {
      const { label, body } = yield* request(
        environmentId,
        (url) => HttpClientRequest.get(url),
        "/api/voice/status",
      );
      return { label, status: yield* decodeStatus(body).pipe(Effect.mapError(unreadable(label))) };
    },
  );

  const transcribe: RemoteSpeech["Service"]["transcribe"] = Effect.fn("RemoteSpeech.transcribe")(
    function* (environmentId, pcm, options) {
      const { label, body } = yield* request(
        environmentId,
        (url) =>
          HttpClientRequest.post(url).pipe(
            HttpClientRequest.bodyUint8Array(
              encodeSpeechPcmRequest(pcm, options),
              "application/octet-stream",
            ),
          ),
        "/api/voice/transcribe",
      );
      const result = yield* decodeTranscription(body).pipe(Effect.mapError(unreadable(label)));
      return result.text;
    },
  );

  const openStream: RemoteSpeech["Service"]["openStream"] = Effect.fn("RemoteSpeech.openStream")(
    function* (environmentId, options, wire) {
      const resolved = yield* target(environmentId);
      const { label } = resolved;
      const gone = new RemoteSpeechError({
        reason: "unavailable",
        message: `${label} ended the recording.`,
      });
      const socket = yield* Socket.makeWebSocket(
        resolveEnvironmentUrl(resolved.url, SPEECH_STREAM_PATH).toString().replace(/^http/, "ws"),
        { openTimeout: "10 seconds", headers: { authorization: `Bearer ${resolved.token}` } },
      ).pipe(Effect.provide(upstreamWebSocketConstructor));
      const writer = yield* socket.writer;
      const reader = yield* socket.reader;
      const events = yield* Queue.unbounded<SpeechStreamEvent | undefined>();
      const replies = makeReplyFilter();
      yield* Effect.gen(function* () {
        while (true) {
          for (const frame of yield* reader.pull) {
            if (typeof frame !== "string") continue;
            const event = decodeEvent(frame);
            if (event._tag === "None") {
              yield* Queue.offer(events, {
                type: "error",
                message: `${label} sent an unreadable stream event.`,
              });
              continue;
            }
            if (replies.accept(event.value)) yield* Queue.offer(events, event.value);
            else
              yield* Effect.logWarning("linked speech host answered twice", {
                environmentId,
                event: event.value.type,
              });
          }
        }
      }).pipe(
        Effect.ignoreCause,
        Effect.andThen(Queue.offer(events, undefined)),
        Effect.forkScoped,
      );
      const next = <T extends SpeechStreamEvent["type"]>(type: T) =>
        Queue.take(events).pipe(
          Effect.flatMap((event) => {
            if (event === undefined) return Effect.fail(gone);
            if (event.type === type)
              return Effect.succeed(event as Extract<SpeechStreamEvent, { type: T }>);
            return Effect.fail(
              new RemoteSpeechError({
                reason: event.type === "error" ? "failed" : "protocol",
                message:
                  event.type === "error"
                    ? `${label}: ${event.message}`
                    : `${label} answered ${event.type} instead of ${type}.`,
              }),
            );
          }),
        );
      const write = (data: string | Uint8Array) =>
        writer
          .write(data)
          .pipe(
            Effect.mapError(
              (cause) =>
                new RemoteSpeechError({ reason: "unavailable", message: gone.message, cause }),
            ),
          );
      const command = (value: typeof SpeechStreamCommand.Type) =>
        encodeCommand(value).pipe(Effect.mapError(unreadable(label)), Effect.flatMap(write));
      yield* command({
        type: "start",
        options,
        audioEncoding: wire.audioEncoding,
        partialText: wire.partialText,
      });
      yield* next("ready");
      const stream: RemoteSpeechStream = {
        feed: (pcm) =>
          write(pcm).pipe(
            Effect.andThen(next("update")),
            Effect.map(({ revision, text }) => ({ revision, text })),
          ),
        finish: command({ type: "finish" }).pipe(
          Effect.andThen(next("finished")),
          Effect.map(({ text }) => text),
        ),
      };
      return stream;
    },
    Effect.catchTags({
      SocketError: (error) =>
        Effect.fail(
          new RemoteSpeechError({ reason: "unavailable", message: error.message, cause: error }),
        ),
    }),
  );

  const links = peerLinks.names.pipe(
    Effect.mapError(
      (cause) => new RemoteSpeechError({ reason: "failed", message: cause.message, cause }),
    ),
  );

  return RemoteSpeech.of({ links, status, openStream, transcribe });
});

export const layer = Layer.effect(RemoteSpeech, make);
