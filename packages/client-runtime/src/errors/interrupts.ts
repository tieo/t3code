import * as Cause from "effect/Cause";

/** Effect's text for a squashed cause that holds nothing but interruptions. */
const EFFECT_INTERRUPT_MESSAGE = "All fibers interrupted without error";

/** The stand-in error `Effect.runPromise` rejects with, and `Cause.squash` returns, for an interrupt. */
export function isEffectInterruptError(error: unknown): boolean {
  return error instanceof Error && error.message === EFFECT_INTERRUPT_MESSAGE;
}

/** A cause that only stopped work, including an interrupted `runPromise` caught as a defect. */
export function isInterruptedCause(cause: Cause.Cause<unknown>): boolean {
  return (
    cause.reasons.length > 0 &&
    cause.reasons.every((reason) =>
      reason._tag === "Interrupt"
        ? true
        : isEffectInterruptError(reason._tag === "Fail" ? reason.error : reason.defect),
    )
  );
}

/**
 * What an interrupted cause squashes to. It carries no text, so a display falls back to the
 * action's own words instead of Effect's.
 */
class InterruptedWithoutError {
  readonly _tag = "InterruptedWithoutError";
}

// Callers run outside Effect, so there is no Effect logger here.
const reporter: Pick<Console, "warn"> = console;

/**
 * `Cause.squash` for errors that reach people: an interrupted cause becomes
 * `InterruptedWithoutError` and is logged, since a shown result should never have been cut off,
 * and a server `Effect.die("text")`, which decodes over RPC as a bare string, becomes an `Error`.
 */
export function squashCause(cause: Cause.Cause<unknown>): unknown {
  if (isInterruptedCause(cause)) {
    reporter.warn("[cause] work stopped by an interrupt reached a result", Cause.pretty(cause));
    return new InterruptedWithoutError();
  }
  const squashed = Cause.squash(cause);
  return typeof squashed === "string" ? new Error(squashed) : squashed;
}
