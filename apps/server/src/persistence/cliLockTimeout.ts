import * as Duration from "effect/Duration";
import * as Predicate from "effect/Predicate";
import * as SqlError from "effect/sql/SqlError";

/**
 * How long a CLI command waits for the server to release the write lock. A server on a machine
 * under memory pressure can hold it for a minute; agent shells kill a command at 2 minutes by
 * default, and a command killed between issuing and keeping a session leaves the row behind.
 */
export const CLI_BUSY_TIMEOUT = Duration.seconds(60);

/** Whether SQLite's lock wait ran out somewhere in a failure's chain of causes. */
export const isLockTimeout = (error: unknown): boolean => {
  const seen = new Set<unknown>();
  let cause: unknown = error;
  while (Predicate.isObject(cause) && !seen.has(cause)) {
    seen.add(cause);
    if (SqlError.isSqlError(cause) && cause.reason._tag === "LockTimeoutError") return true;
    cause = cause.cause;
  }
  return false;
};

export const CLI_LOCK_TIMEOUT_MESSAGE = `Another process, usually the running T3 Code server, held the write lock on the T3 Code database for more than ${Duration.toSeconds(CLI_BUSY_TIMEOUT)} seconds (SQLite: database is locked), so this command stopped. Retry once the server responds again.`;
