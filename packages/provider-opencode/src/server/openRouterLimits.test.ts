import * as NodeAssert from "node:assert/strict";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";

import { readOpenRouterUsageLimits } from "./openRouterLimits.ts";

const NO_KEY_LIMIT = { limit: null, limit_remaining: null, limit_reset: null };

const read = (input: {
  readonly key?: unknown;
  readonly credits?: unknown;
  readonly status?: { readonly key?: number; readonly credits?: number };
  readonly config?: string;
  readonly environment?: NodeJS.ProcessEnv;
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped();
    yield* fs.writeFileString(`${dir}/key`, "file-key\n");
    const requests: string[] = [];
    const limits = yield* readOpenRouterUsageLimits({
      enabled: true,
      serverUrl: "",
      environment: {
        HOME: dir,
        OPENCODE_CONFIG_CONTENT:
          input.config ??
          JSON.stringify({ provider: { openrouter: { options: { apiKey: "{file:~/key}" } } } }),
        ...input.environment,
      },
    }).pipe(
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make((request) => {
          requests.push(`${request.url} ${request.headers.authorization}`);
          const endpoint = request.url.endsWith("/credits") ? "credits" : "key";
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json(
                { data: input[endpoint] ?? NO_KEY_LIMIT },
                { status: input.status?.[endpoint] ?? 200 },
              ),
            ),
          );
        }),
      ),
    );
    return { limits, requests: requests.toSorted() };
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

it.effect(
  "reports how much of the bought credits is spent, with the key its config points to",
  () =>
    Effect.gen(function* () {
      const { limits, requests } = yield* read({
        credits: { total_credits: 25, total_usage: 20 },
      });
      NodeAssert.deepEqual(requests, [
        "https://openrouter.ai/api/v1/credits Bearer file-key",
        "https://openrouter.ai/api/v1/key Bearer file-key",
      ]);
      NodeAssert.equal(limits.unavailable, undefined);
      NodeAssert.deepEqual(limits.windows, [
        { id: "openrouter_credits", kind: "other", label: "OpenRouter · Credits", usedPercent: 80 },
      ]);
    }),
);

it.effect("adds the key's own limit, also where the key may not read the account's credits", () =>
  Effect.gen(function* () {
    const { limits } = yield* read({
      key: { limit: 10, limit_remaining: 7.5, limit_reset: "weekly" },
      status: { credits: 403 },
    });
    NodeAssert.deepEqual(limits.windows, [
      {
        id: "openrouter_key",
        kind: "weekly",
        label: "OpenRouter · Weekly key limit",
        usedPercent: 25,
      },
    ]);
  }),
);

it.effect("asks nothing without a key, and says so when a reading fails", () =>
  Effect.gen(function* () {
    const none = yield* read({ config: "{}" });
    NodeAssert.deepEqual(none.requests, []);
    NodeAssert.equal(none.limits.unavailable?.reason, "unsupported");

    const rejected = yield* read({ status: { key: 401, credits: 401 } });
    NodeAssert.equal(rejected.limits.unavailable?.reason, "probeFailed");

    const broken = yield* read({ credits: { total: 1 } });
    NodeAssert.equal(broken.limits.unavailable?.reason, "probeFailed");
  }),
);
