// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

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
 * A token for the session `key` names: the kept one while it is live, fits and has at least
 * `MIN_REMAINING` left, else a new one from `issue`, which is kept for the next command.
 * Revoking the kept session in Sharing & access makes the next command issue another.
 */
export const reuseCliSession = Effect.fn("cli.reuseCliSession")(function* <E, R>(input: {
  readonly key: string;
  readonly fits: (session: SessionStore.VerifiedSession) => boolean;
  readonly issue: Effect.Effect<{ readonly token: string }, E, R>;
}) {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const name = secretName(input.key);
  const kept = yield* secrets.get(name).pipe(
    Effect.map(Option.map((bytes) => decoder.decode(bytes))),
    Effect.tapError((cause) => Effect.logWarning("Could not read the kept CLI session", { cause })),
    Effect.orElseSucceed(Option.none<string>),
  );
  if (Option.isSome(kept)) {
    const sessions = yield* SessionStore.SessionStore;
    const verified = yield* sessions.verify(kept.value).pipe(
      Effect.asSome,
      Effect.catchIf(SessionStore.isSessionCredentialInvalidError, () => Effect.succeedNone),
      Effect.tapError((cause) =>
        Effect.logWarning("Could not check the kept CLI session", { cause }),
      ),
      Effect.orElseSucceed(Option.none<SessionStore.VerifiedSession>),
    );
    const now = yield* DateTime.now;
    const usable = Option.filter(
      verified,
      (session) =>
        input.fits(session) &&
        session.expiresAt !== undefined &&
        session.expiresAt.epochMilliseconds - now.epochMilliseconds >=
          Duration.toMillis(MIN_REMAINING),
    );
    if (Option.isSome(usable)) return usable.value.token;
  }
  const issued = yield* input.issue;
  yield* secrets
    .set(name, encoder.encode(issued.token))
    .pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not keep the CLI session for the next command", { cause }),
      ),
    );
  return issued.token;
});
