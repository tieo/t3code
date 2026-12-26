// oxlint-disable-next-line effecttsgo/node-builtin-import -- streaming large NDJSON chunks directly to disk requires bounded fd writes.
import * as NodeFS from "node:fs";
import * as NodeReadline from "node:readline";
import * as Effect from "effect/Effect";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type { ResolvedPeerLink } from "../PeerLinks.ts";
import { MAX_HANDOFF_BUNDLE_BYTES } from "./HandoffGit.ts";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { GitRefName, ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { OrchestratorMcpImportedMessage } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { ThreadHandoffError } from "@t3tools/contracts/peerLink";
import { ThreadHandoffPullInput } from "@t3tools/contracts/rpc";

export const isHandoffError = Schema.is(ThreadHandoffError);
export const route = "/api/peer-link/thread-handoff";
export const maxAttachments = 100 * 1024 * 1024;
export const MAX_HANDOFF_INLINE_BYTES = 16 * 1024 * 1024;
export const MAX_HANDOFF_CHUNK_BYTES = 4 * 1024 * 1024;
const maxHeader = MAX_HANDOFF_INLINE_BYTES;
const maxBytes = maxHeader + MAX_HANDOFF_BUNDLE_BYTES + maxAttachments;
const id = Schema.String.check(Schema.isPattern(/^pull-[0-9a-f]{32}$/));
export const Request = Schema.Struct({
  sourceEnvironmentId: ThreadHandoffPullInput.fields.sourceEnvironmentId,
  threadId: ThreadHandoffPullInput.fields.threadId,
  turnItemId: ThreadHandoffPullInput.fields.turnItemId,
  projectId: ThreadHandoffPullInput.fields.projectId,
  step: Schema.Literals(["prepare", "export", "export-chunk", "complete", "abort"]),
  cursor: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});
export type Request = typeof Request.Type;
const commit = Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/));
const bundleSchema = Schema.Struct({
  branch: Schema.NullOr(GitRefName),
  tip: commit,
  snapshot: commit,
  sizeBytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_HANDOFF_BUNDLE_BYTES })),
});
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
    bundle: bundleSchema,
  }),
  Schema.Struct({
    state: Schema.Literal("chunked"),
    handoffId: id,
    title: TrimmedNonEmptyString.check(Schema.isMaxLength(512)),
    modelSelection: ModelSelection,
    runtimeMode: RuntimeMode,
    interactionMode: ProviderInteractionMode,
    continuationPrompt: TrimmedNonEmptyString.check(Schema.isMaxLength(120_000)),
    totalMessages: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    bundle: bundleSchema,
  }),
  Schema.Struct({
    state: Schema.Literal("chunk"),
    handoffId: id,
    cursor: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    nextCursor: Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    done: Schema.Boolean,
    chunkBytes: Schema.Int.check(
      Schema.isBetween({ minimum: 0, maximum: MAX_HANDOFF_CHUNK_BYTES }),
    ),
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

export const encodedHeaderBytes = (value: Header): Effect.Effect<number, ThreadHandoffError> =>
  Schema.encodeEffect(codec)(value).pipe(
    Effect.mapError(invalid),
    Effect.map((json) => Buffer.byteLength(json + "\n", "utf8")),
  );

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
    } else if (result.state === "chunked") {
      if (bytes.length !== result.bundle.sizeBytes) return yield* invalid();
    } else if (result.state === "chunk") {
      if (bytes.length !== result.chunkBytes || bytes.length > MAX_HANDOFF_CHUNK_BYTES)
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

export interface PaginatedNdjsonChunk {
  readonly chunk: Buffer;
  readonly cursor: number;
  readonly nextCursor: number | null;
  readonly done: boolean;
  readonly lineCount: number;
}

/**
 * Paginates an ordered array of JSON-serializable records into bounded NDJSON chunks
 * (`<= maxChunkBytes`, default 4 MB) by index cursor so large transcripts stream without
 * exceeding MAX_HANDOFF_INLINE_BYTES.
 */
export function paginateRecordsToNdjsonChunk(
  records: ReadonlyArray<unknown>,
  cursor: number,
  maxChunkBytes: number = MAX_HANDOFF_CHUNK_BYTES,
): PaginatedNdjsonChunk {
  const start = Math.max(0, Math.min(cursor, records.length));
  const parts: Array<Buffer> = [];
  let totalBytes = 0;
  let index = start;
  while (index < records.length) {
    const line = Buffer.from(JSON.stringify(records[index]) + "\n", "utf8");
    if (line.length > maxChunkBytes) {
      if (parts.length > 0) break;
      // Truncate a single record that alone exceeds the chunk bound so streaming always progresses.
      const truncated = Buffer.from(
        JSON.stringify({ truncated: true, originalBytes: line.length }) + "\n",
        "utf8",
      );
      parts.push(truncated);
      totalBytes += truncated.length;
      index += 1;
      break;
    }
    if (totalBytes + line.length > maxChunkBytes) {
      break;
    }
    parts.push(line);
    totalBytes += line.length;
    index += 1;
  }
  const done = index >= records.length;
  return {
    chunk: parts.length === 0 ? Buffer.alloc(0) : Buffer.concat(parts, totalBytes),
    cursor: start,
    nextCursor: done ? null : index,
    done,
    lineCount: parts.length,
  };
}

/**
 * Pulls cursor-paginated NDJSON chunks (`<= MAX_HANDOFF_CHUNK_BYTES` each) and writes every
 * chunk directly to `destinationPath` on disk so memory stays bounded regardless of total size.
 */
export const streamNdjsonChunksToFile = Effect.fn("PullProtocol.streamNdjsonChunksToFile")(
  function* (input: {
    readonly destinationPath: string;
    readonly fetchChunk: (cursor: number) => Effect.Effect<
      {
        readonly nextCursor: number | null;
        readonly done: boolean;
        readonly bytes: Uint8Array;
      },
      ThreadHandoffError
    >;
  }) {
    const fd = yield* Effect.try({
      try: () => NodeFS.openSync(input.destinationPath, "w", 0o600),
      catch: () =>
        new ThreadHandoffError({
          reason: "failed",
          message: "Could not open handoff transcript file for streaming.",
        }),
    });
    return yield* Effect.ensuring(
      Effect.gen(function* () {
        let cursor: number | null = 0;
        let totalBytes = 0;
        let chunkCount = 0;
        while (cursor !== null) {
          const page: {
            readonly nextCursor: number | null;
            readonly done: boolean;
            readonly bytes: Uint8Array;
          } = yield* input.fetchChunk(cursor);
          if (page.bytes.length > MAX_HANDOFF_CHUNK_BYTES) {
            return yield* invalid();
          }
          if (page.bytes.length > 0) {
            yield* Effect.try({
              try: () => {
                NodeFS.writeSync(fd, page.bytes);
              },
              catch: () =>
                new ThreadHandoffError({
                  reason: "failed",
                  message: "Could not write handoff transcript chunk to disk.",
                }),
            });
            totalBytes += page.bytes.length;
          }
          chunkCount += 1;
          if (page.done || page.nextCursor === null) {
            break;
          }
          if (page.nextCursor <= cursor) {
            return yield* invalid();
          }
          cursor = page.nextCursor;
        }
        return { totalBytes, chunkCount };
      }),
      Effect.sync(() => {
        try {
          NodeFS.closeSync(fd);
        } catch {}
      }),
    );
  },
);

/**
 * Streams an NDJSON file from disk line-by-line with bounded memory.
 */
export const readNdjsonFileLines = (
  filePath: string,
  onLine: (line: string, index: number) => void,
): Effect.Effect<{ readonly lineCount: number }, ThreadHandoffError> =>
  Effect.tryPromise({
    try: () =>
      new Promise<{ readonly lineCount: number }>((resolve, reject) => {
        const stream = NodeFS.createReadStream(filePath, {
          encoding: "utf8",
          highWaterMark: 64 * 1024,
        });
        const rl = NodeReadline.createInterface({ input: stream, crlfDelay: Infinity });
        let lineCount = 0;
        rl.on("line", (line) => {
          if (line.length === 0) return;
          try {
            onLine(line, lineCount);
            lineCount += 1;
          } catch (error) {
            rl.close();
            stream.destroy();
            reject(error);
          }
        });
        rl.on("close", () => resolve({ lineCount }));
        rl.on("error", reject);
        stream.on("error", reject);
      }),
    catch: () =>
      new ThreadHandoffError({
        reason: "failed",
        message: "Could not read streamed handoff transcript from disk.",
      }),
  });
