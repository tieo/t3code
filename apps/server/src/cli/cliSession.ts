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
 * from `issue`, kept in its place, and the replaced session revoked. Of two commands issuing at
 * once, the one whose token was not kept revokes its own and uses the kept one.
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
  const readKept = secrets.get(name).pipe(
    Effect.map(Option.map((bytes) => decoder.decode(bytes))),
    Effect.tapError((cause) => Effect.logWarning("Could not read the kept CLI session", { cause })),
    Effect.orElseSucceed(Option.none<string>),
  );
  // Only a token the server no longer accepts is replaced; any other failure, a database lock
  // included, is the command's error.
  const check = (token: string) =>
    SessionStore.SessionStore.use((sessions) => sessions.verify(token)).pipe(
      Effect.asSome,
      Effect.catchIf(SessionStore.isSessionCredentialInvalidError, () => Effect.succeedNone),
    );
  const isUsable = Effect.fn("cli.reuseCliSession.isUsable")(function* (
    session: SessionStore.VerifiedSession,
  ) {
    const now = yield* DateTime.now;
    return (
      input.fits(session) &&
      session.expiresAt !== undefined &&
      session.expiresAt.epochMilliseconds - now.epochMilliseconds >=
        Duration.toMillis(MIN_REMAINING)
    );
  });
  const revokeQuietly = (sessionId: AuthSessionId) =>
    input
      .revoke(sessionId)
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not revoke a replaced CLI session", { cause }),
        ),
      );

  const kept = yield* readKept;
  const replaced = Option.isSome(kept) ? yield* check(kept.value) : Option.none();
  if (Option.isSome(replaced) && (yield* isUsable(replaced.value))) return replaced.value.token;

  const issued = yield* input.issue;
  const encoded = encoder.encode(issued.token);
  yield* (Option.isNone(kept) ? secrets.create(name, encoded) : secrets.set(name, encoded)).pipe(
    Effect.catch((cause) =>
      ServerSecretStore.isSecretAlreadyExistsError(cause)
        ? Effect.void
        : Effect.logWarning("Could not keep the CLI session for the next command", { cause }),
    ),
  );
  const stored = yield* readKept;
  if (Option.isSome(stored) && stored.value !== issued.token) {
    const theirs = yield* check(stored.value);
    if (Option.isSome(theirs) && (yield* isUsable(theirs.value))) {
      yield* revokeQuietly(issued.sessionId);
      return theirs.value.token;
    }
    yield* secrets
      .set(name, encoded)
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not keep the CLI session for the next command", { cause }),
        ),
      );
  }
  if (Option.isSome(replaced)) yield* revokeQuietly(replaced.value.sessionId);
  return issued.token;
});
