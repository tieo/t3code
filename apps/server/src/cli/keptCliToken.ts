// oxlint-disable effecttsgo/node-builtin-import -- the secret name is a synchronous hash of the key, computed outside any Effect.
import * as NodeCrypto from "node:crypto";

import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";

/** A command started on a reused token must finish before the token expires. */
export const MIN_REMAINING = Duration.hours(12);

export const keptCliSessionSecretName = (key: string) =>
  `cli-session-${NodeCrypto.createHash("sha256").update(key).digest("hex").slice(0, 32)}`;

const decodeExpiry = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ exp: Schema.Number })),
);

/**
 * The token kept for `key` while its signed expiry leaves `MIN_REMAINING`, read without the
 * database. The server still checks its signature and whether it was revoked, so a caller that
 * gets a 401 with it signs in through `reuseCliSession`.
 */
export const readKeptCliToken = Effect.fn("cli.readKeptCliToken")(function* (key: string) {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const kept = yield* secrets
    .get(keptCliSessionSecretName(key))
    .pipe(Effect.orElseSucceed(Option.none<Uint8Array>));
  if (Option.isNone(kept)) return Option.none<string>();
  const token = new TextDecoder().decode(kept.value);
  const payload = Base64Url.decodeString(token.split(".")[0] ?? "");
  const expiry = Result.isSuccess(payload) ? decodeExpiry(payload.success) : Option.none();
  const now = yield* DateTime.now;
  return Option.isSome(expiry) &&
    expiry.value.exp - now.epochMilliseconds >= Duration.toMillis(MIN_REMAINING)
    ? Option.some(token)
    : Option.none<string>();
});
