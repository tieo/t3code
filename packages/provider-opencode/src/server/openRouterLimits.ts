import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import * as Cause from "effect/Cause";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import * as HostProcess from "@t3tools/shared/HostProcess";

const InlineConfig = Schema.Struct({
  provider: Schema.optionalKey(
    Schema.Struct({
      openrouter: Schema.optionalKey(
        Schema.Struct({
          options: Schema.optionalKey(Schema.Struct({ apiKey: Schema.optionalKey(Schema.String) })),
        }),
      ),
    }),
  ),
});
const decodeInlineConfig = Schema.decodeOption(Schema.fromJsonString(InlineConfig));
const AuthFile = Schema.Struct({
  openrouter: Schema.optionalKey(Schema.Struct({ key: Schema.optionalKey(Schema.String) })),
});
const decodeAuthFile = Schema.decodeOption(Schema.fromJsonString(AuthFile));

const KeyResponse = Schema.Struct({
  data: Schema.Struct({
    limit: Schema.NullOr(Schema.Finite),
    limit_remaining: Schema.NullOr(Schema.Finite),
    limit_reset: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
});
const CreditsResponse = Schema.Struct({
  data: Schema.Struct({ total_credits: Schema.Finite, total_usage: Schema.Finite }),
});

const KEY_BUDGETS: Record<string, Pick<ServerProviderUsageWindow, "kind" | "label">> = {
  daily: { kind: "daily", label: "OpenRouter · Daily key limit" },
  weekly: { kind: "weekly", label: "OpenRouter · Weekly key limit" },
  monthly: { kind: "monthly", label: "OpenRouter · Monthly key limit" },
};
const KEY_BUDGET = { kind: "other", label: "OpenRouter · Key limit" } as const;

/** The key in the order OpenCode applies it: its config, the stored sign-in, the environment. */
const findKey = Effect.fn("findOpenRouterKey")(function* (environment: NodeJS.ProcessEnv) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = environment.HOME || environment.USERPROFILE || (yield* HostProcess.HomeDirectory);
  const readFile = (file: string) =>
    fs.readFileString(file).pipe(
      Effect.catchTags({
        PlatformError: (error) =>
          error.reason._tag === "NotFound" ? Effect.succeed("") : Effect.fail(error),
      }),
    );
  const configured = Option.getOrUndefined(
    decodeInlineConfig(environment.OPENCODE_CONFIG_CONTENT ?? "{}"),
  )?.provider?.openrouter?.options?.apiKey;
  const reference = /^\{(file|env):(.+)\}$/.exec(configured ?? "");
  const fromConfig =
    reference === null
      ? configured
      : reference[1] === "env"
        ? environment[reference[2]!]
        : yield* readFile(expandHomePath(reference[2]!, home));
  if (fromConfig?.trim()) return fromConfig.trim();
  const dataHome = environment.XDG_DATA_HOME || path.join(home, ".local", "share");
  const auth =
    environment.OPENCODE_AUTH_CONTENT ||
    (yield* readFile(path.join(dataHome, "opencode", "auth.json"))) ||
    "{}";
  const stored = Option.getOrUndefined(decodeAuthFile(auth))?.openrouter?.key;
  return stored?.trim() || environment.OPENROUTER_API_KEY?.trim() || undefined;
});

/**
 * OpenRouter bills prepaid credits, so the reading is the share of bought credits already spent,
 * plus the spending limit of the key where one is set. "unsupported" means no key or no budget.
 */
export const readOpenRouterUsageLimits = Effect.fn("readOpenRouterUsageLimits")(function* (input: {
  readonly enabled: boolean;
  readonly serverUrl: string;
  readonly environment: NodeJS.ProcessEnv;
}) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const unsupported = makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
  const failed = (message: string) =>
    makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed", message });
  // An external OpenCode server owns its credentials; never read this host's key for it.
  if (!input.enabled || input.serverUrl.trim()) return unsupported;

  return yield* Effect.gen(function* () {
    const key = yield* findKey(input.environment);
    if (key === undefined) return unsupported;
    const client = yield* HttpClient.HttpClient;
    const get = (endpoint: "key" | "credits") =>
      client.execute(
        HttpClientRequest.get(`https://openrouter.ai/api/v1/${endpoint}`).pipe(
          HttpClientRequest.bearerToken(key),
        ),
      );
    const [keyResponse, creditsResponse] = yield* Effect.all([get("key"), get("credits")], {
      concurrency: 2,
    });
    if (keyResponse.status !== 200) {
      return failed(
        `OpenRouter credit request failed (HTTP ${keyResponse.status}).${
          keyResponse.status === 401 ? " Check the OpenRouter API key." : ""
        }`,
      );
    }
    const budget = yield* HttpClientResponse.schemaBodyJson(KeyResponse)(keyResponse).pipe(
      Effect.option,
    );
    // Some keys may not read the account's credits; their own limit still counts.
    const mayReadCredits = creditsResponse.status !== 401 && creditsResponse.status !== 403;
    if (mayReadCredits && creditsResponse.status !== 200)
      return failed(`OpenRouter credit request failed (HTTP ${creditsResponse.status}).`);
    const credits = mayReadCredits
      ? yield* HttpClientResponse.schemaBodyJson(CreditsResponse)(creditsResponse).pipe(
          Effect.option,
        )
      : undefined;
    if (Option.isNone(budget) || (credits !== undefined && Option.isNone(credits)))
      return failed("T3 Code could not read the OpenRouter credit response.");

    const windows: ServerProviderUsageWindow[] = [];
    const { limit, limit_remaining: remaining, limit_reset: reset } = budget.value.data;
    if (limit !== null && limit > 0 && remaining !== null) {
      windows.push({
        id: "openrouter_key",
        ...((reset ? KEY_BUDGETS[reset] : undefined) ?? KEY_BUDGET),
        usedPercent: clampPercent(100 * (1 - remaining / limit)),
      });
    }
    if (credits !== undefined && Option.isSome(credits) && credits.value.data.total_credits > 0) {
      const { total_credits: bought, total_usage: spent } = credits.value.data;
      windows.push({
        id: "openrouter_credits",
        kind: "other",
        label: "OpenRouter · Credits",
        usedPercent: clampPercent((100 * spent) / bought),
      });
    }
    if (windows.length === 0) return unsupported;
    const digest = yield* Digest.Digest;
    // Unkeyed hashes match across environments; random keys resist offline guessing.
    const credentialFingerprint = yield* digest
      .digest(Digest.sha256, new TextEncoder().encode(`openrouter\0${key}`))
      .pipe(Effect.map(Hex.encode), Effect.orDie);
    return makeUsageLimits({ checkedAt, windows, credentialFingerprint });
  }).pipe(
    Effect.timeout("5 seconds"),
    Effect.catch((error) =>
      Effect.succeed(
        failed(
          Cause.isTimeoutError(error)
            ? "The OpenRouter credit check timed out after 5 seconds."
            : error._tag === "HttpClientError"
              ? "Could not reach OpenRouter to read credits."
              : "Could not read the OpenRouter API key.",
        ),
      ),
    ),
  );
});
