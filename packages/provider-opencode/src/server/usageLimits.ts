import * as NodeSqlite from "node:sqlite";

import { ServerProviderUsageLimits, type ServerProviderUsageWindow } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Hex from "effect/encoding/Hex";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
  withUsageAccess,
} from "@t3tools/provider-core/server/usageLimits";
import * as HostProcess from "@t3tools/shared/HostProcess";

const AuthFile = Schema.Struct({ "opencode-go": Schema.optionalKey(Schema.Unknown) });
const ApiAuth = Schema.Struct({ type: Schema.Literal("api"), key: Schema.String });
const decodeAuthFile = Schema.decodeEffect(Schema.fromJsonString(AuthFile));
const decodeApiAuth = Schema.decodeUnknownOption(ApiAuth);
// OpenCode 2's database tags a stored key "key"; auth.json tags it "api".
const StoredKey = Schema.Struct({
  type: Schema.Literal("key"),
  key: Schema.String,
  metadata: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ server: Schema.optionalKey(Schema.Unknown) })),
  ),
});
const decodeStoredKey = Schema.decodeOption(Schema.fromJsonString(StoredKey));
const UsageWindow = Schema.Struct({
  percent: Schema.Finite,
  resetsAt: Schema.DateTimeUtcFromString,
});
const UsageResponse = Schema.Struct({
  usage: Schema.Struct({ rolling: UsageWindow, weekly: UsageWindow, monthly: UsageWindow }),
});

// Select before decoding so an OAuth or self-hosted connection cannot fall
// through to another stored account. NULL-active rows predate the selection flag.
class OpenCodeCredentialReadError extends Schema.TaggedError<OpenCodeCredentialReadError>()(
  "OpenCodeCredentialReadError",
  { databasePath: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not read OpenCode credentials from ${this.databasePath}.`;
  }
}

const readStoredApiKey = (databasePath: string, integrationId: "opencode" | "opencode-go") =>
  Effect.try({
    try: () => {
      const database = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
      try {
        database.exec("PRAGMA busy_timeout = 100");
        const row = database
          .prepare(
            `SELECT value FROM credential
             WHERE integration_id = ? AND active IS NOT 0
             ORDER BY active DESC, time_created DESC, id DESC LIMIT 1`,
          )
          .get(integrationId);
        const stored =
          typeof row?.value === "string"
            ? Option.getOrUndefined(decodeStoredKey(row.value))
            : undefined;
        const server = stored?.metadata?.server;
        if (typeof server === "string") {
          const url = new URL(server);
          if (`${url.origin}${url.pathname.replace(/\/+$/, "")}` !== "https://opencode.ai/console")
            return undefined;
        }
        return stored?.key.trim();
      } finally {
        database.close();
      }
    },
    catch: (cause) => new OpenCodeCredentialReadError({ databasePath, cause }),
  }).pipe(Effect.orElseSucceed(() => undefined));

/** External OpenCode servers own their credentials; never read the host's account for them. */
export const readOpenCodeGoUsageLimits = Effect.fn("readOpenCodeGoUsageLimits")(function* (input: {
  readonly enabled: boolean;
  readonly serverUrl: string;
  readonly environment: NodeJS.ProcessEnv;
}) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const unsupported = makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
  const failed = (message: string) =>
    makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed", message });
  if (!input.enabled || input.serverUrl.trim()) return unsupported;

  return yield* Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const env = input.environment;
    const dataHome =
      env.XDG_DATA_HOME ||
      path.join(
        env.HOME || env.USERPROFILE || (yield* HostProcess.HomeDirectory),
        ".local",
        "share",
      );
    const authPath = path.join(dataHome, "opencode", "auth.json");
    const contents =
      env.OPENCODE_AUTH_CONTENT ||
      (yield* fs.readFileString(authPath).pipe(
        Effect.catchTags({
          PlatformError: (error) =>
            error.reason._tag === "NotFound" ? Effect.succeed("{}") : Effect.fail(error),
        }),
      ));
    const auth = yield* decodeAuthFile(contents);
    const apiAuth = decodeApiAuth(auth["opencode-go"]);
    // OpenCode overlays stored API credentials after environment credentials.
    const goKey = (Option.isSome(apiAuth) ? apiAuth.value.key : env.OPENCODE_API_KEY)?.trim();
    // Console supplies Go credentials in OpenCode 2. Inline auth explicitly
    // overrides local credentials, including the Console connection.
    const databaseFile = env.OPENCODE_DB ?? "opencode.db";
    const databasePath = path.resolve(dataHome, "opencode", databaseFile);
    const storedKeys =
      env.OPENCODE_AUTH_CONTENT || databaseFile === ":memory:"
        ? []
        : [
            yield* readStoredApiKey(databasePath, "opencode"),
            // OpenCode 2 imports auth.json once, so a replaced Go key only exists here.
            yield* readStoredApiKey(databasePath, "opencode-go"),
          ];
    const keys = [...new Set([...storedKeys, goKey].filter((key): key is string => Boolean(key)))];
    let apiKey = keys[0];
    if (!apiKey) return unsupported;

    const client = yield* HttpClient.HttpClient;
    const readUsage = (key: string) =>
      client.execute(
        HttpClientRequest.get("https://opencode.ai/zen/go/v1/usage").pipe(
          HttpClientRequest.bearerToken(key),
        ),
      );
    let response = yield* readUsage(apiKey);
    for (const key of keys.slice(1)) {
      if (response.status !== 401 && response.status !== 403) break;
      apiKey = key;
      response = yield* readUsage(apiKey);
    }
    // A valid Zen key can exist without a Go subscription.
    if (response.status === 403) return unsupported;
    if (response.status < 200 || response.status >= 300)
      return failed(
        `OpenCode Go usage request failed (HTTP ${response.status}).${
          response.status === 401 ? " Check the OpenCode Go API key." : ""
        }`,
      );
    const decoded = yield* HttpClientResponse.schemaBodyJson(UsageResponse)(response).pipe(
      Effect.option,
    );
    if (Option.isNone(decoded))
      return failed("T3 Code could not read the OpenCode Go usage response.");
    const body = decoded.value;
    const windows: ServerProviderUsageWindow[] = [
      {
        id: "go_rolling",
        kind: "session",
        label: "Go session",
        windowDurationMins: 5 * 60,
        usedPercent: clampPercent(body.usage.rolling.percent),
        resetsAt: DateTime.formatIso(body.usage.rolling.resetsAt),
      },
      {
        id: "go_weekly",
        kind: "weekly",
        label: "Go weekly",
        windowDurationMins: 7 * 24 * 60,
        usedPercent: clampPercent(body.usage.weekly.percent),
        resetsAt: DateTime.formatIso(body.usage.weekly.resetsAt),
      },
      {
        id: "go_monthly",
        kind: "monthly",
        label: "Go monthly",
        usedPercent: clampPercent(body.usage.monthly.percent),
        resetsAt: DateTime.formatIso(body.usage.monthly.resetsAt),
      },
    ];
    const digest = yield* Digest.Digest;
    // Unkeyed hashes match across environments; random Go keys resist offline guessing.
    const credentialFingerprint = yield* digest
      .digest(Digest.sha256, new TextEncoder().encode(`opencode-go\0${apiKey}`))
      .pipe(Effect.map(Hex.encode), Effect.orDie);
    return {
      ...makeUsageLimits({ checkedAt, windows }),
      credentialFingerprint,
    };
  }).pipe(
    Effect.timeout("5 seconds"),
    Effect.catch((error) =>
      Effect.succeed(
        failed(
          Cause.isTimeoutError(error)
            ? "The OpenCode Go usage check timed out after 5 seconds."
            : error._tag === "HttpClientError"
              ? "Could not reach OpenCode Go to read usage."
              : `Could not read OpenCode credentials (${
                  input.environment.OPENCODE_AUTH_CONTENT ? "OPENCODE_AUTH_CONTENT" : "auth.json"
                }).`,
        ),
      ),
    ),
  );
});

export const decodeOpenRouterConfig = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({
      enabled_providers: Schema.Tuple([Schema.Literal("openrouter")]),
      provider: Schema.optionalKey(
        Schema.Struct({
          openrouter: Schema.optionalKey(
            Schema.Struct({
              options: Schema.optionalKey(
                Schema.Struct({
                  apiKey: Schema.optionalKey(Schema.Unknown),
                  baseURL: Schema.optionalKey(Schema.Unknown),
                }),
              ),
            }),
          ),
        }),
      ),
    }),
  ),
);
const decodeLimits = Schema.decodeUnknownEffect(ServerProviderUsageLimits);
const OptionalAmount = Schema.optionalKey(Schema.NullOr(Schema.Finite));
const OpenRouterKey = Schema.Struct({
  data: Schema.Struct({
    usage: Schema.Finite,
    usage_daily: Schema.Finite,
    usage_weekly: Schema.Finite,
    usage_monthly: Schema.Finite,
    limit: OptionalAmount,
    limit_remaining: OptionalAmount,
    limit_reset: Schema.optionalKey(Schema.NullOr(Schema.Literals(["daily", "weekly", "monthly"]))),
    free_model_daily_requests: Schema.optionalKey(
      Schema.NullOr(
        Schema.Struct({ used: Schema.Finite, limit: Schema.Finite, remaining: Schema.Finite }),
      ),
    ),
  }),
});
const OpenRouterCredits = Schema.Struct({
  data: Schema.Struct({ total_credits: Schema.Finite, total_usage: Schema.Finite }),
});

// An OpenRouter-only instance must never fall back to an unrelated local Go account.
export function openRouterUsageLimits(input: {
  readonly enabled: boolean;
  readonly serverUrl: string;
  readonly config: string | undefined;
  readonly usageAccess: Effect.Effect<boolean>;
}) {
  if (!input.enabled || input.serverUrl.trim() || !input.config) return undefined;
  const config = decodeOpenRouterConfig(input.config);
  if (Option.isNone(config)) return undefined;
  const options = config.value.provider?.openrouter?.options;
  return withUsageAccess(input.usageAccess, readOpenRouterUsage(options?.apiKey, options?.baseURL));
}

const openRouterKeyPattern = /^sk-or-v1-[a-zA-Z0-9_-]+$/;

export function openRouterCredential(apiKey: unknown, baseURL: unknown, keyPath: string) {
  if (
    typeof apiKey !== "string" ||
    (baseURL !== undefined && baseURL !== "https://openrouter.ai/api/v1")
  )
    return undefined;
  if (apiKey === `{file:${keyPath}}` || apiKey === "{file:~/.config/openrouter/key}")
    return { file: keyPath };
  return openRouterKeyPattern.test(apiKey.trim()) ? { value: apiKey.trim() } : undefined;
}

const readOpenRouterUsage = Effect.fn("OpenCode.readOpenRouterUsage")(function* (
  apiKey: unknown,
  baseURL: unknown,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const unsupported = makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
  const path = yield* Path.Path;
  const credential = openRouterCredential(
    apiKey,
    baseURL,
    path.join(yield* HostProcess.HomeDirectory, ".config", "openrouter", "key"),
  );
  if (!credential) return unsupported;
  return yield* Effect.gen(function* () {
    const key =
      credential.file === undefined
        ? credential.value
        : (yield* (yield* FileSystem.FileSystem).readFileString(credential.file)).trim();
    if (!openRouterKeyPattern.test(key)) return unsupported;
    const get = (endpoint: "key" | "credits") =>
      HttpClient.execute(
        HttpClientRequest.get(`https://openrouter.ai/api/v1/${endpoint}`).pipe(
          HttpClientRequest.bearerToken(key),
        ),
      ).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.flatMap(HttpClientResponse.filterStatusOk),
      );
    const [keyRead, creditRead] = yield* Effect.all(
      [
        get("key").pipe(
          Effect.flatMap(HttpClientResponse.schemaBodyJson(OpenRouterKey)),
          Effect.timeout("4 seconds"),
          Effect.option,
        ),
        get("credits").pipe(
          Effect.flatMap(HttpClientResponse.schemaBodyJson(OpenRouterCredits)),
          Effect.timeout("4 seconds"),
          Effect.option,
        ),
      ],
      { concurrency: 2 },
    );
    const usage = Option.getOrUndefined(keyRead)?.data;
    const credits = Option.getOrUndefined(creditRead)?.data;
    return yield* decodeLimits({
      checkedAt,
      windows: [],
      externalUsage: { label: "OpenRouter", url: "https://openrouter.ai/activity" },
      openRouter: {
        totalCredits: credits?.total_credits ?? null,
        totalUsage: credits?.total_usage ?? null,
        keyUsage: usage?.usage ?? null,
        usageDaily: usage?.usage_daily ?? null,
        usageWeekly: usage?.usage_weekly ?? null,
        usageMonthly: usage?.usage_monthly ?? null,
        ...(usage?.limit == null ? {} : { limit: usage.limit }),
        ...(usage?.limit_remaining == null ? {} : { limitRemaining: usage.limit_remaining }),
        ...(usage?.limit_reset ? { limitReset: usage.limit_reset } : {}),
        ...(usage?.free_model_daily_requests ? { freeDaily: usage.free_model_daily_requests } : {}),
      },
    });
  }).pipe(
    Effect.timeout("5 seconds"),
    Effect.orElseSucceed(() => ({
      checkedAt,
      windows: [],
      openRouter: {
        totalCredits: null,
        totalUsage: null,
        keyUsage: null,
        usageDaily: null,
        usageWeekly: null,
        usageMonthly: null,
      },
    })),
  );
});
