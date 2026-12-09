// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

import type { AuthSessionId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";

/**
 * Issuing a session writes its row, and the running server can hold the database's write lock
 * for longer than a command waits. Commands therefore reuse one kept session per kind, which
 * only needs a read to check, and issue a new one about twice a day.
 */
export const CLI_SESSION_TTL = Duration.days(1);
/** A command started on a reused token must finish before the token expires. */
const MIN_REMAINING = Duration.hours(12);

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const secretName = (key: string) =>
  `cli-session-${NodeCrypto.createHash("sha256").update(key).digest("hex").slice(0, 32)}`;

/**
 * The kept token for `key` while it is live, fits and has `MIN_REMAINING` left; else a new one
 * from `issue`, kept in its place. A replaced session stays valid for whoever still uses it.
 * A command that finds another's token kept first uses it and revokes its own, never handed out.
 */
export const reuseCliSession = Effect.fn("cli.reuseCliSession")(function* <E, R, E2, R2>(input: {
  readonly key: string;
  readonly fits: (session: SessionStore.VerifiedSession) => boolean;
  readonly issue: Effect.Effect<
    { readonly sessionId: AuthSessionId; readonly token: string },
    E,
    R
  >;
  readonly revoke: (sessionId: AuthSessionId) => Effect.Effect<unknown, E2, R2>;
}) {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const name = secretName(input.key);
  const readKept = secrets.get(name).pipe(Effect.map(Option.map((bytes) => decoder.decode(bytes))));
  // Only a token the server no longer accepts is replaced; any other failure, a database lock
  // included, is the command's error.
  const check = (token: string) =>
    SessionStore.SessionStore.use((sessions) => sessions.verify(token)).pipe(
      Effect.asSome,
      Effect.catchIf(SessionStore.isSessionCredentialInvalidError, () => Effect.succeedNone),
    );
  const usable = Effect.fn("cli.reuseCliSession.usable")(function* (token: Option.Option<string>) {
    if (Option.isNone(token)) return Option.none<string>();
    const session = yield* check(token.value);
    if (Option.isNone(session)) return Option.none<string>();
    const now = yield* DateTime.now;
    return input.fits(session.value) &&
      session.value.expiresAt !== undefined &&
      session.value.expiresAt.epochMilliseconds - now.epochMilliseconds >=
        Duration.toMillis(MIN_REMAINING)
      ? Option.some(session.value.token)
      : Option.none<string>();
  });

  const kept = yield* readKept;
  const reused = yield* usable(kept);
  if (Option.isSome(reused)) return reused.value;

  const issued = yield* input.issue;
  // Another command may have kept a token while this one was issuing.
  const takeTheirs = Effect.fn("cli.reuseCliSession.takeTheirs")(function* (
    stored: Option.Option<string>,
  ) {
    if (Option.isNone(stored) || stored.value === issued.token) return Option.none<string>();
    const theirs = yield* usable(stored);
    if (Option.isSome(theirs)) {
      yield* input
        .revoke(issued.sessionId)
        .pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not revoke an unused CLI session", { cause }),
          ),
        );
    }
    return theirs;
  });
  const before = yield* readKept;
  if (Option.getOrUndefined(before) !== Option.getOrUndefined(kept)) {
    const theirs = yield* takeTheirs(before);
    if (Option.isSome(theirs)) return theirs.value;
  }
  const encoded = encoder.encode(issued.token);
  const keepWarning = (cause: unknown) =>
    Effect.logWarning("Could not keep the CLI session for the next command", { cause });
  yield* (Option.isNone(before) ? secrets.create(name, encoded) : secrets.set(name, encoded)).pipe(
    Effect.catch((cause) =>
      ServerSecretStore.isSecretAlreadyExistsError(cause) ? Effect.void : keepWarning(cause),
    ),
  );
  const after = yield* readKept;
  const theirs = yield* takeTheirs(after);
  if (Option.isSome(theirs)) return theirs.value;
  if (Option.isSome(after) && after.value !== issued.token) {
    yield* secrets.set(name, encoded).pipe(Effect.catch(keepWarning));
  }
  return issued.token;
});
