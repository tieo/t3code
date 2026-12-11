import type { EnvironmentSpeechInstallFailure, EnvironmentSpeechStatus } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { msg } from "gt-i18n";

import type { PreparedConnection } from "../connection/model.ts";
import { translatableMessage, type Marked } from "../errors/translatable.ts";
import { getEnvironmentSpeechStatus, startEnvironmentSpeechModelInstall } from "./environment.ts";
import { VoiceTranscriptionError } from "./transcription.ts";

const POLL_MILLISECONDS = 1_000;
// A status read that fails once is a blip; the install runs on the environment either way.
const POLL_FAILURES_ALLOWED = 5;
// The install request can lose the environment's single operation slot to a running transcription.
const START_ATTEMPTS = 5;

/** What the environment reports about the install it runs: the source of every progress element. */
export type SpeechModelInstallProgress = {
  readonly phase: "starting" | "downloading" | "verifying";
  readonly model: string | null;
  readonly downloaded: number;
  readonly size: number;
  /** The default model this one stands in for because the environment has no room for it. */
  readonly replaces: string | null;
};

/** The share of the install done, 0 to 1; null while the environment has not reported a size. */
export function speechModelInstallFraction(progress: SpeechModelInstallProgress): number | null {
  return progress.size > 0 ? Math.min(1, progress.downloaded / progress.size) : null;
}

const failureText = (failure: EnvironmentSpeechInstallFailure | undefined) => {
  switch (failure) {
    case "offline":
      return msg(
        "Could not download the speech model. Check this environment's internet connection and try again.",
      );
    case "no-space":
      return msg(
        "This environment has no room for the speech model. Free some disk space and try again.",
      );
    case "verification":
      return msg(
        "The downloaded speech model did not match its checksum and was discarded. Try again.",
      );
    case "rejected":
      return msg("The model host refused the download. Try again later.");
    default:
      return msg("The speech model could not be installed on this environment. Try again.");
  }
};

const unavailable = (text: Marked, cause?: unknown) =>
  new VoiceTranscriptionError({ code: "unavailable", ...translatableMessage(text), cause });

type SupportedStatus = Extract<EnvironmentSpeechStatus, { supported: true }>;

/**
 * Makes the environment's transcription model ready, installing it first when it is missing, and
 * reports the environment's own progress while it runs. Resolves with the status of the ready
 * environment; fails with the reason the environment gives when the install does not finish.
 */
export const ensureEnvironmentSpeechModel = Effect.fn(
  "clientRuntime.voiceInput.ensureEnvironmentSpeechModel",
)(function* (
  prepared: PreparedConnection,
  onProgress?: (progress: SpeechModelInstallProgress) => void,
) {
  onProgress?.({ phase: "starting", model: null, downloaded: 0, size: 0, replaces: null });
  let status: EnvironmentSpeechStatus = yield* startEnvironmentSpeechModelInstall(prepared).pipe(
    // An environment without this endpoint cannot install by itself.
    Effect.mapError((cause) =>
      unavailable(
        msg(
          "Install a transcription model for this environment in Settings → Voice, then try again.",
        ),
        cause,
      ),
    ),
  );
  let pollFailures = 0;
  let idle = 0;
  for (;;) {
    if (!status.supported)
      return yield* new VoiceTranscriptionError({ code: "unavailable", message: status.reason });
    if (status.state !== "missing-model") return status as SupportedStatus;
    const install = status.install;
    if (install?.phase === "failed") return yield* unavailable(failureText(install.failure));
    if (install) {
      idle = 0;
      onProgress?.({
        phase: install.phase,
        model: install.model,
        downloaded: install.downloaded ?? 0,
        size: install.size,
        replaces: install.replaces ?? null,
      });
    } else if (++idle >= START_ATTEMPTS) {
      return yield* unavailable(failureText(undefined));
    } else {
      status = yield* startEnvironmentSpeechModelInstall(prepared).pipe(
        Effect.orElseSucceed(() => status),
      );
    }
    yield* Effect.sleep(POLL_MILLISECONDS);
    const next = yield* getEnvironmentSpeechStatus(prepared).pipe(
      Effect.map((value) => ({ value }) as const),
      Effect.catch((cause) =>
        ++pollFailures >= POLL_FAILURES_ALLOWED
          ? Effect.fail(
              unavailable(
                msg(
                  "Lost the connection to this environment while it installed the speech model. Try again.",
                ),
                cause,
              ),
            )
          : Effect.undefined,
      ),
    );
    if (next) {
      pollFailures = 0;
      status = next.value;
    }
  }
});

/** A framework-neutral cell the install progress is published to; `useSyncExternalStore` reads it. */
export function createSpeechModelInstallStore() {
  let current: SpeechModelInstallProgress | null = null;
  const listeners = new Set<() => void>();
  return {
    get: () => current,
    set: (next: SpeechModelInstallProgress | null) => {
      current = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}
