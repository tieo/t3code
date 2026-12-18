import {
  ChatAttachment,
  GitRefName,
  ModelSelection,
  OrchestratorMcpImportedMessage,
  ProviderInteractionMode,
  RuntimeMode,
  ThreadHandoffError,
  ThreadHandoffPullInput,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientRequest } from "effect/http";
import type { ResolvedPeerLink } from "../PeerLinks.ts";
import { MAX_HANDOFF_BUNDLE_BYTES } from "./HandoffGit.ts";

export const isHandoffError = Schema.is(ThreadHandoffError);
export const route = "/api/peer-link/thread-handoff";
export const maxAttachments = 100 * 1024 * 1024;
const maxHeader = 16 * 1024 * 1024;
const maxBytes = maxHeader + MAX_HANDOFF_BUNDLE_BYTES + maxAttachments;
const id = Schema.String.check(Schema.isPattern(/^pull-[0-9a-f]{32}$/));
export const Request = Schema.Struct({
  sourceEnvironmentId: ThreadHandoffPullInput.fields.sourceEnvironmentId,
  threadId: ThreadHandoffPullInput.fields.threadId,
  turnItemId: ThreadHandoffPullInput.fields.turnItemId,
  projectId: ThreadHandoffPullInput.fields.projectId,
  step: Schema.Literals(["prepare", "export", "complete", "abort"]),
});
export type Request = typeof Request.Type;
const commit = Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/));
const header = Schema.Union([
  Schema.Struct({ state: Schema.Literal("ready"), handoffId: id }),
  Schema.Struct({ state: Schema.Literal("departed"), handoffId: id, threadId: ThreadId }),
  Schema.Struct({ state: Schema.Literal("aborted"), handoffId: id }),
  Schema.Struct({
    state: Schema.Literal("package"),
    handoffId: id,
    title: TrimmedNonEmptyString.check(Schema.isMaxLength(512)),
    modelSelection: ModelSelection,
    runtimeMode: RuntimeMode,
    interactionMode: ProviderInteractionMode,
    continuationPrompt: TrimmedNonEmptyString.check(Schema.isMaxLength(120_000)),
    messages: Schema.Array(
      Schema.Struct({
        ...OrchestratorMcpImportedMessage.fields,
        attachments: Schema.Array(ChatAttachment),
      }),
    ).check(Schema.isMaxLength(2_000)),
    bundle: Schema.Struct({
      branch: Schema.NullOr(GitRefName),
      tip: commit,
      snapshot: commit,
      sizeBytes: Schema.Int.check(
        Schema.isBetween({ minimum: 1, maximum: MAX_HANDOFF_BUNDLE_BYTES }),
      ),
    }),
  }),
]);
export type Header = typeof header.Type;
export const refused = (message: string) => new ThreadHandoffError({ reason: "refused", message });
const invalid = () =>
  new ThreadHandoffError({
    reason: "failed",
    message: "The linked environment returned an incomplete or invalid handoff.",
  });
const codec = Schema.fromJsonString(header);

// A single bounded response carries the manifest, then the bundle and attachment bytes in order.
// No download URL or reusable credential is minted for the source files.
export const encode = (value: Header, files: ReadonlyArray<Uint8Array> = []) =>
  Schema.encodeEffect(codec)(value).pipe(
    Effect.mapError(invalid),
    Effect.flatMap((json) => {
      const prefix = Buffer.from(json + "\n");
      return prefix.length > maxHeader
        ? Effect.fail(refused("The handoff history is too large."))
        : Effect.succeed(Buffer.concat([prefix, ...files]));
    }),
  );

export const exchange = Effect.fn("ThreadPull.exchange")(
  function* (peer: ResolvedPeerLink, input: Request) {
    const http = yield* HttpClient.HttpClient;
    const response = yield* http.execute(
      HttpClientRequest.post(peer.url + route).pipe(
        HttpClientRequest.bearerToken(peer.token),
        HttpClientRequest.bodyJsonUnsafe(input),
      ),
    );
    const parts: Uint8Array[] = [];
    let length = 0;
    yield* response.stream.pipe(
      Stream.runForEach((chunk) => {
        length += chunk.length;
        if (length > (response.status === 200 ? maxBytes : 4096)) return Effect.fail(invalid());
        parts.push(chunk);
        return Effect.void;
      }),
    );
    const data = Buffer.concat(parts);
    if (response.status === 409) return yield* refused(data.toString().slice(0, 512));
    if (response.status === 401 || response.status === 403)
      return yield* refused("The source requires a current full-access link to this environment.");
    if (response.status !== 200) return yield* invalid();
    const end = data.indexOf(10);
    if (end < 0 || end >= maxHeader) return yield* invalid();
    const result = yield* Schema.decodeEffect(codec)(data.toString("utf8", 0, end)).pipe(
      Effect.mapError(invalid),
    );
    const bytes = data.subarray(end + 1);
    if (result.state === "package") {
      const size = result.messages.reduce(
        (total, m) => total + m.attachments.reduce((n, a) => n + a.sizeBytes, 0),
        0,
      );
      if (size > maxAttachments || bytes.length !== size + result.bundle.sizeBytes)
        return yield* invalid();
    } else if (bytes.length !== 0) return yield* invalid();
    return { result, bytes };
  },
  Effect.timeout("2 minutes"),
  Effect.mapError((error) =>
    isHandoffError(error)
      ? error
      : new ThreadHandoffError({
          reason: "failed",
          message: "The linked environment stopped answering during the move.",
        }),
  ),
);

export const makeDigest = Effect.gen(function* () {
  const crypto = yield* Digest.Digest;
  return (...values: string[]) =>
    crypto
      .digest(
        Digest.sha256,
        new TextEncoder().encode(values.map((v) => v.length + ":" + v).join("")),
      )
      .pipe(Effect.map(Hex.encode), Effect.orDie);
});
