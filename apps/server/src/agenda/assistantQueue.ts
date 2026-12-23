// Decisions of the Agenda assistant's queue that depend on nothing but their inputs, so each
// failure case of the proposal's section 9 has one function a test calls.
import { isUsageLimitFailureText } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";

/** A pass that failed on its own waits this long before each retry; after the last it fails. */
const RETRY_MINUTES = [1, 10, 60] as const;

/** The ISO time `millis` after (or, negative, before) the ISO time `at`. */
export const isoPlus = (at: string, millis: number) =>
  DateTime.formatIso(DateTime.add(DateTime.makeUnsafe(at), { milliseconds: millis }));

export type RowFailure =
  | { readonly state: "waiting"; readonly nextAt: string; readonly attempts: number }
  | { readonly state: "failed"; readonly attempts: number };

/** A call that did not answer (timeout, a provider error on this call) is retried, then failed. */
export function afterRowFailure(attempts: number, now: string): RowFailure {
  const next = attempts + 1;
  const wait = RETRY_MINUTES[next - 1];
  return wait === undefined
    ? { state: "failed", attempts: next }
    : { state: "waiting", attempts: next, nextAt: isoPlus(now, wait * 60_000) };
}

/**
 * An invalid answer is retried while invalid answers remain in its budget, counted apart from
 * row failures: a timeout before the invalid answer must not spend the invalid retry.
 */
export function afterInvalidAnswer(
  attempts: number,
  priorInvalid: number,
  now: string,
): RowFailure {
  const next = attempts + 1;
  const wait = RETRY_MINUTES[priorInvalid];
  return wait === undefined
    ? { state: "failed", attempts: next }
    : { state: "waiting", attempts: next, nextAt: isoPlus(now, wait * 60_000) };
}

/**
 * A failure no retry of the same row can help: the model cannot be used here at all (not
 * available on this host, signed out, at its usage limit, no provider). Rows wait and the
 * assistant pauses as a whole, reported once.
 */
export function isExtractorDown(message: string): boolean {
  return (
    isUsageLimitFailureText(message) ||
    /not available|no text generation provider|not authenticated|unauthenticated|not signed in|sign in|log ?in|no provider instance/i.test(
      message,
    )
  );
}

/** List price of the check models (Claude Haiku 5.5, GPT-6 Luna) per million tokens. */
const INPUT_USD = 0.1;
const OUTPUT_USD = 0.5;
const CACHED_SHARE = 0.1;

/**
 * Tokens and cost of a call, estimated at four characters a token, since text generation reports
 * no usage. The system prompt counts as cached when the same pack ran within the cache window.
 */
export function estimateCall(input: {
  readonly system: number;
  readonly prompt: number;
  readonly answer: number;
  readonly systemCached: boolean;
}) {
  const system = Math.ceil(input.system / 4);
  const prompt = Math.ceil(input.prompt / 4);
  const output = Math.ceil(input.answer / 4);
  const cached = input.systemCached ? system : 0;
  const uncached = system + prompt - cached;
  const costUsd =
    ((uncached + cached * CACHED_SHARE) * INPUT_USD + output * OUTPUT_USD) / 1_000_000;
  return { inputTokens: system + prompt, cachedTokens: cached, outputTokens: output, costUsd };
}
