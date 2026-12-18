import * as Schema from "effect/Schema";

/** Raised when a value a call needs did not load in time. */
export class ValueUnavailableError extends Schema.TaggedError<ValueUnavailableError>()(
  "ValueUnavailableError",
  { message: Schema.String },
) {}

/**
 * Resolves with `read()` once it is not null, checking on every tick of `every`. Never a default:
 * a value that does not load in `timeoutMs` rejects.
 */
export function awaitValue<T>(
  read: () => T | null,
  options: {
    readonly every: (ms: number, tick: () => void) => () => void;
    readonly now: () => number;
    readonly timeoutMs: number;
    readonly pollMs?: number;
  },
): Promise<T> {
  const first = read();
  if (first !== null) return Promise.resolve(first);
  return new Promise<T>((resolve, reject) => {
    const began = options.now();
    const stop = options.every(options.pollMs ?? 100, () => {
      const value = read();
      if (value !== null) {
        stop();
        resolve(value);
      } else if (options.now() - began >= options.timeoutMs) {
        stop();
        reject(new ValueUnavailableError({ message: "The value did not load in time." }));
      }
    });
  });
}
