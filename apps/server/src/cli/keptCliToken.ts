// oxlint-disable effecttsgo/node-builtin-import -- the secret name is a synchronous hash of the key, computed outside any Effect.
import * as NodeCrypto from "node:crypto";

import { UserId } from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";

/** A command started on a reused token must finish before the token expires. */
export const MIN_REMAINING = Duration.hours(12);

const secretName = (key: string) =>
  `cli-session-${NodeCrypto.createHash("sha256").update(key).digest("hex").slice(0, 32)}`;

export const keptCliSessionSecretName = Effect.fn("cli.keptCliSessionSecretName")(function* (
  key: string,
) {
  const { directory } = yield* ServerSecretStore.ServerSecretStore;
  const uid = yield* UserId;
  if (directory === undefined || uid === undefined) return secretName(key);
  const fs = yield* FileSystem.FileSystem;
  const stat = yield* fs.stat(directory).pipe(Effect.option);
  // A privileged invocation can issue its own token without replacing the state owner's cache.
  return Option.isSome(stat) && Option.contains(stat.value.uid, uid)
    ? secretName(key)
    : secretName(`${uid}\0${key}`);
});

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
  const name = yield* keptCliSessionSecretName(key);
  const kept = yield* secrets.get(name).pipe(Effect.orElseSucceed(Option.none<Uint8Array>));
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
