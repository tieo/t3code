import { assert, it } from "@effect/vitest";
import { EnvironmentId, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { environmentsMatching } from "./matchLinkedEnvironments.ts";
import * as PeerForwarding from "./PeerForwarding.ts";

const scope = {
  environmentId: EnvironmentId.make("env-here"),
} as McpInvocationContext.McpInvocationScope;

const link = (id: string, label: string, status: "reachable" | "unreachable" | "expired") => ({
  environmentId: EnvironmentId.make(id),
  label,
  status,
  access: "full-access" as const,
  expiresAt: "2099-01-01T00:00:00.000Z",
  lastError: null,
});

const withLinks = (links: ReadonlyArray<ReturnType<typeof link>>) =>
  Layer.mock(PeerForwarding.PeerForwarding)({
    links: () => Effect.succeed({ environmentId: scope.environmentId, links, notListed: "" }),
  });

const laptop = link("env-laptop", "workbox4004 WSL", "reachable");
const home = link("env-home", "homebox0", "reachable");

it.effect("a query that starts a label or one of its words finds that environment", () =>
  Effect.gen(function* () {
    assert.deepStrictEqual(yield* environmentsMatching(scope, "workbox"), [
      {
        environmentId: EnvironmentId.make("env-laptop"),
        label: "workbox4004 WSL",
        status: "reachable",
      },
    ]);
    assert.deepStrictEqual(
      (yield* environmentsMatching(scope, "wsl")).map((match) => match.environmentId),
      ["env-laptop"],
    );
    assert.deepStrictEqual(
      (yield* environmentsMatching(scope, "WORKBOX4004")).map((match) => match.environmentId),
      ["env-laptop"],
    );
  }).pipe(Effect.provide(withLinks([laptop, home]))),
);

it.effect("a query no label starts finds nothing, and the middle of a word is no start", () =>
  Effect.gen(function* () {
    assert.deepStrictEqual(yield* environmentsMatching(scope, "desk"), []);
    assert.deepStrictEqual(yield* environmentsMatching(scope, "enb"), []);
    assert.deepStrictEqual(yield* environmentsMatching(scope, "l"), []);
  }).pipe(Effect.provide(withLinks([laptop, home]))),
);

it.effect("two environments that match are both returned", () =>
  Effect.gen(function* () {
    assert.deepStrictEqual(
      (yield* environmentsMatching(scope, "homebox")).map((match) => match.environmentId),
      [EnvironmentId.make("env-home0"), EnvironmentId.make("env-home1")],
    );
  }).pipe(
    Effect.provide(
      withLinks([
        link("env-home0", "homebox0", "reachable"),
        link("env-home1", "homebox1", "reachable"),
      ]),
    ),
  ),
);

it.effect("an environment that does not answer is listed with its status, not left out", () =>
  Effect.gen(function* () {
    assert.deepStrictEqual(yield* environmentsMatching(scope, "workbox"), [
      {
        environmentId: EnvironmentId.make("env-laptop"),
        label: "workbox4004 WSL",
        status: "unreachable",
      },
    ]);
  }).pipe(Effect.provide(withLinks([link("env-laptop", "workbox4004 WSL", "unreachable")]))),
);

it.effect("links that cannot be read leave the environments out", () =>
  Effect.gen(function* () {
    assert.deepStrictEqual(yield* environmentsMatching(scope, "workbox"), []);
  }).pipe(
    Effect.provide(
      Layer.mock(PeerForwarding.PeerForwarding)({
        links: () =>
          Effect.fail(new OrchestratorMcpFailure({ code: "capability_denied", message: "off" })),
      }),
    ),
  ),
);
