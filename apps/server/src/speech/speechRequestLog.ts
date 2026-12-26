import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type { SpeechAudioEncoding } from "@t3tools/contracts/speech";

export type SpeechRequestKind = "transcribe" | "stream" | "synthesize";
export type SpeechRequestBackend = "local" | "remote" | "cloud";
export type SpeechRequestOutcome = "ok" | "failed" | "interrupted" | "closed";

/**
 * One speech request, logged as `speech.request` when it starts and when it ends, so a speech
 * worker that keeps a CPU busy with no request open can be told from one doing its work.
 */
export interface SpeechRequest {
  readonly id: number;
  readonly kind: SpeechRequestKind;
  readonly startedAt: number;
  backend: SpeechRequestBackend;
  audioSeconds: number;
  workerPid: number | undefined;
}

const SAMPLE_RATE = 16_000;

export const speechAudioSeconds = (byteLength: number, encoding: SpeechAudioEncoding) =>
  byteLength / (encoding === "pcm16" ? 2 : 4) / SAMPLE_RATE;

// Unique per server process, which is what pairs a start with its end in the log.
let lastRequestId = 0;

const fields = (request: SpeechRequest) => ({
  requestId: request.id,
  kind: request.kind,
  backend: request.backend,
  audioSeconds: Math.round(request.audioSeconds * 10) / 10,
  ...(request.workerPid === undefined ? {} : { workerPid: request.workerPid }),
});

export const startSpeechRequest = Effect.fnUntraced(function* (
  kind: SpeechRequestKind,
  backend: SpeechRequestBackend,
  audioSeconds = 0,
  workerPid?: number,
) {
  const request: SpeechRequest = {
    kind,
    id: ++lastRequestId,
    startedAt: yield* Clock.currentTimeMillis,
    backend,
    audioSeconds,
    workerPid,
  };
  yield* Effect.logInfo("speech.request").pipe(
    Effect.annotateLogs({ phase: "start", ...fields(request) }),
  );
  return request;
});

export const endSpeechRequest = Effect.fnUntraced(function* (
  request: SpeechRequest,
  outcome: SpeechRequestOutcome,
) {
  const now = yield* Clock.currentTimeMillis;
  yield* Effect.logInfo("speech.request").pipe(
    Effect.annotateLogs({
      phase: "end",
      ...fields(request),
      wallMs: now - request.startedAt,
      outcome,
    }),
  );
});

export const exitOutcome = (exit: Exit.Exit<unknown, unknown>): SpeechRequestOutcome =>
  Exit.isSuccess(exit) ? "ok" : Cause.hasInterrupts(exit.cause) ? "interrupted" : "failed";

/** Runs `effect` as one request, logging its start and how it ended. */
export const asSpeechRequest =
  (
    kind: SpeechRequestKind,
    backend: SpeechRequestBackend,
    audioSeconds: number,
    workerPid?: () => number | undefined,
  ) =>
  <A, E, R>(effect: (request: SpeechRequest) => Effect.Effect<A, E, R>) =>
    Effect.flatMap(startSpeechRequest(kind, backend, audioSeconds, workerPid?.()), (request) =>
      effect(request).pipe(
        Effect.onExit((exit) =>
          Effect.suspend(() => {
            const pid = workerPid?.();
            if (request.backend === "local" && pid !== undefined) request.workerPid = pid;
            return endSpeechRequest(request, exitOutcome(exit));
          }),
        ),
      ),
    );
