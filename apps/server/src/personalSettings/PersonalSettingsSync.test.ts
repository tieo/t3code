import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { describe, expect } from "vite-plus/test";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import { PersonalSettings } from "./PersonalSettings.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSettings from "../serverSettings.ts";
import { layer as syncLayer, PersonalSettingsSync, routeLayer } from "./PersonalSettingsSync.ts";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpRouter from "effect/http/HttpRouter";
import {
  mergePersonalSettings,
  type PersonalSettingsDocument,
  PERSONAL_SETTINGS_MAX_BYTES,
  PersonalSettingsSyncResponse,
} from "@t3tools/contracts/personalSettings";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PeerLinkError } from "@t3tools/contracts/peerLink";

const decodeExchange = Schema.decodeUnknownEffect(PersonalSettingsSyncResponse);
const PEER = EnvironmentId.make("peer");
const SELF = EnvironmentId.make("self");

const reply: PersonalSettingsDocument = {
  entries: {
    "server.continueLimitedThreadsDownModelChain": {
      value: true,
      setAt: "000001000000000.000000",
      by: PEER,
    },
  },
};

/** One linked peer that answers every exchange with `status` and `body`. */
const harness = (input: {
  readonly seed: EnvironmentId | null;
  readonly status: number;
  readonly body?: string;
  readonly failures?: ReadonlyArray<"transport" | "unreachable">;
}) => {
  const attempts: string[] = [];
  const merges: Array<EnvironmentId | null> = [];
  const warnings: Array<string> = [];
  const causes: Array<unknown> = [];
  const layer = syncLayer.pipe(
    Layer.provide(
      Layer.succeed(PersonalSettings, {
        document: Effect.succeed({ entries: {} }),
        seed: Effect.succeed(input.seed),
        merge: (_remote, from) =>
          Effect.sync(() => {
            merges.push(from);
            return { entries: {} };
          }),
        recordClientEdits: () => Effect.succeed({ entries: {} }),
        changes: Stream.empty,
      }),
    ),
    Layer.provide(
      Layer.succeed(PeerLinks.PeerLinks, {
        names: Effect.succeed([{ environmentId: PEER, label: "Peer" }]),
        resolve: () =>
          Effect.suspend(() => {
            const attempt = attempts.length;
            attempts.push("resolve");
            if (input.failures?.[attempt] === "unreachable") {
              return Effect.fail(new PeerLinkError({ reason: "unreachable", message: "Offline" }));
            }
            return Effect.succeed({
              url: "http://peer.invalid",
              token: "token",
              serverVersion: "0.1.16",
            } as never);
          }),
      } as unknown as PeerLinks.PeerLinks["Service"]),
    ),
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) => {
          const attempt = attempts.length - 1;
          attempts[attempt] = "post";
          if (input.failures?.[attempt] === "transport") {
            return Effect.fail(
              new HttpClientError.HttpClientError({
                reason: new HttpClientError.TransportError({ request }),
              }),
            );
          }
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(input.body ?? JSON.stringify({ document: reply }), {
                status: input.status,
              }),
            ),
          );
        }),
      ),
    ),
    Layer.provide(
      Layer.succeed(ServerEnvironment.ServerEnvironment, {
        getEnvironmentId: Effect.succeed(SELF),
        getDescriptor: Effect.die("unused"),
      }),
    ),
  );
  const logger = Logger.layer(
    [
      Logger.make(({ message }) => {
        warnings.push(String(message));
        for (const part of Array.isArray(message) ? message : [message]) {
          if (typeof part === "object" && part !== null && "cause" in part) causes.push(part.cause);
        }
      }),
    ],
    { mergeWithExisting: false },
  );
  return { layer: layer.pipe(Layer.provideMerge(logger)), merges, warnings, attempts, causes };
};

describe("personal settings sync", () => {
  it.effect("recovers a transient transport failure within the same exchange", () => {
    const { layer, warnings, attempts, merges } = harness({
      seed: PEER,
      status: 200,
      failures: ["transport"],
    });
    return Effect.gen(function* () {
      const sync = yield* PersonalSettingsSync;
      yield* TestClock.adjust(0);
      expect(attempts).toEqual(["post", "post"]);
      expect(merges).toEqual([PEER]);
      expect((yield* sync.status)[0]?.problem).toBeNull();
      expect(warnings.filter((message) => message.includes("did not sync"))).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("recovers a peer restart on the next exchange without a warning", () => {
    const { layer, attempts, merges, warnings } = harness({
      seed: PEER,
      status: 200,
      failures: ["unreachable"],
    });
    return Effect.gen(function* () {
      const sync = yield* PersonalSettingsSync;
      yield* TestClock.adjust(0);
      expect(attempts).toEqual(["resolve"]);
      expect(merges).toEqual([]);
      expect((yield* sync.status)[0]?.problem).toContain("could not be reached");
      yield* TestClock.adjust("1 minute");
      expect(attempts).toEqual(["resolve", "post"]);
      expect(merges).toEqual([PEER]);
      expect((yield* sync.status)[0]?.problem).toBeNull();
      expect(warnings.filter((message) => message.includes("did not sync"))).toHaveLength(0);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "warns once when a peer that answers keeps failing through the next sync interval",
    () => {
      const { layer, attempts, merges, warnings } = harness({
        seed: PEER,
        status: 200,
        failures: ["transport", "transport", "transport", "transport", "transport", "transport"],
      });
      return Effect.gen(function* () {
        const sync = yield* PersonalSettingsSync;
        yield* TestClock.adjust(0);
        expect(attempts).toEqual(["post", "post"]);
        expect(merges).toEqual([]);
        expect((yield* sync.status)[0]?.problem).toContain("could not be reached");
        expect(warnings.filter((message) => message.includes("did not sync"))).toHaveLength(0);
        yield* TestClock.adjust("1 minute");
        expect(attempts).toEqual(["post", "post", "post", "post"]);
        expect(warnings.filter((message) => message.includes("did not sync"))).toHaveLength(1);
        yield* TestClock.adjust("1 minute");
        expect(warnings.filter((message) => message.includes("did not sync"))).toHaveLength(1);
        yield* sync.syncNow;
        expect(merges).toEqual([PEER]);
        expect((yield* sync.status)[0]?.problem).toBeNull();
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("shows a peer that answers nothing in Settings without reporting it", () => {
    const { layer, attempts, warnings } = harness({
      seed: PEER,
      status: 200,
      failures: Array.from({ length: 10 }, () => "unreachable" as const),
    });
    return Effect.gen(function* () {
      const sync = yield* PersonalSettingsSync;
      yield* TestClock.adjust(0);
      for (let round = 0; round < 5; round++) yield* TestClock.adjust("1 minute");
      expect(attempts.length).toBeGreaterThan(3);
      expect((yield* sync.status)[0]?.problem).toContain("could not be reached");
      expect(warnings.filter((message) => message.includes("did not sync"))).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("ignores a reply from a machine this one links to but did not choose as seed", () => {
    const { layer, merges } = harness({ seed: null, status: 200 });
    return Effect.gen(function* () {
      const sync = yield* PersonalSettingsSync;
      yield* sync.syncNow;
      expect(merges).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("applies the reply when it comes from the configured seed", () => {
    const { layer, merges } = harness({ seed: PEER, status: 200 });
    return Effect.gen(function* () {
      const sync = yield* PersonalSettingsSync;
      yield* sync.syncNow;
      expect(merges.length).toBeGreaterThan(0);
      expect(new Set(merges)).toEqual(new Set([PEER]));
    }).pipe(Effect.provide(layer));
  });

  it.effect("says a refused link once, not on every round", () => {
    const { layer, warnings, attempts } = harness({ seed: PEER, status: 404 });
    return Effect.gen(function* () {
      const sync = yield* PersonalSettingsSync;
      yield* TestClock.adjust(0);
      expect(attempts).toEqual(["post"]);
      yield* sync.syncNow;
      yield* sync.syncNow;
      expect(warnings.filter((message) => message.includes("did not sync"))).toHaveLength(1);
      const [status] = yield* sync.status;
      expect(status?.problem).toContain("version without settings sync");
    }).pipe(Effect.provide(layer));
  });

  it.effect("reports which environment refused and the reason its reply named", () => {
    const { layer, causes } = harness({
      seed: PEER,
      status: 403,
      body: JSON.stringify({ error: "needs_full_access" }),
    });
    return Effect.gen(function* () {
      const sync = yield* PersonalSettingsSync;
      yield* TestClock.adjust(0);
      expect(causes.map((cause) => (cause instanceof Error ? cause.message : cause))).toEqual([
        `'Peer' (${PEER}, T3 Code 0.1.16) refused settings sync: HTTP 403 needs_full_access`,
      ]);
      expect((yield* sync.status)[0]?.problem).toContain("Link it with full access");
    }).pipe(Effect.provide(layer));
  });

  it.effect("stops reading a reply past the cap, with no length header to go by", () => {
    const { layer, merges } = harness({
      seed: PEER,
      status: 200,
      body: `{"document":{"entries":{},"pad":"${"x".repeat(PERSONAL_SETTINGS_MAX_BYTES + 1)}"}}`,
    });
    return Effect.gen(function* () {
      const sync = yield* PersonalSettingsSync;
      yield* sync.syncNow;
      expect(merges).toEqual([]);
      const [status] = yield* sync.status;
      expect(status?.problem).toContain("more settings than sync accepts");
    }).pipe(Effect.provide(layer));
  });
});

describe("personal settings exchange route", () => {
  const SEED = EnvironmentId.make("seed");
  const LAPTOP = EnvironmentId.make("laptop");

  /** Sends one exchange as a full-access link whose session names `named`; returns who merge saw. */
  const exchangeAs = (
    named: EnvironmentId,
    linkedFromHere: ReadonlyArray<EnvironmentId>,
    verified = true,
  ) =>
    Effect.gen(function* () {
      const senders: Array<EnvironmentId | null> = [];
      const { handler, dispose } = HttpRouter.toWebHandler(
        routeLayer.pipe(
          Layer.provideMerge(
            Layer.succeed(PersonalSettings, {
              document: Effect.succeed({ entries: {} }),
              seed: Effect.succeed(SEED),
              merge: (remote, from) =>
                Effect.sync(() => {
                  senders.push(from);
                  return mergePersonalSettings({ entries: {} }, remote, {
                    seed: SEED,
                    from,
                    nowMs: 1_000_000_000,
                  }).document;
                }),
              recordClientEdits: () => Effect.succeed({ entries: {} }),
              changes: Stream.empty,
            }),
          ),
          Layer.provideMerge(
            Layer.succeed(EnvironmentAuth.EnvironmentAuth, {
              authenticateMcpClient: () =>
                Effect.succeed({
                  sessionId: "session",
                  label: "T3 Code · peer",
                  access: "full-access",
                  peerLink: true,
                  peerEnvironmentId: named,
                  verifiedPeer: verified,
                }),
            } as unknown as EnvironmentAuth.EnvironmentAuth["Service"]),
          ),
          Layer.provideMerge(ServerSettings.layerTest()),
          Layer.provideMerge(
            Layer.succeed(PeerLinks.PeerLinks, {
              names: Effect.succeed(
                linkedFromHere.map((environmentId) => ({ environmentId, label: "linked" })),
              ),
            } as unknown as PeerLinks.PeerLinks["Service"]),
          ),
          Layer.provideMerge(
            Layer.succeed(ServerEnvironment.ServerEnvironment, {
              getEnvironmentId: Effect.succeed(SELF),
              getDescriptor: Effect.die("unused"),
            }),
          ),
        ),
        { disableLogger: true },
      );
      yield* Effect.addFinalizer(() => Effect.promise(dispose));
      const response = yield* Effect.promise(() =>
        handler(
          new Request("http://localhost/api/links/personal-settings", {
            method: "POST",
            headers: { authorization: "Bearer token", "content-type": "application/json" },
            // Whatever the body says about its sender is ignored.
            body: JSON.stringify({
              from: SEED,
              document: {
                entries: {
                  "server.defaultRuntimeMode": {
                    value: "full-access",
                    setAt: "000001000000000.000000",
                    by: SEED,
                  },
                },
              },
            }),
          }),
        ),
      );
      expect(response.status).toBe(200);
      const body = yield* Effect.promise(() => response.json()).pipe(
        Effect.flatMap(decodeExchange),
      );
      expect(body.document.entries["server.defaultRuntimeMode"]?.value).toBe(
        named === SEED && verified && linkedFromHere.includes(SEED) ? "full-access" : undefined,
      );
      return senders;
    }).pipe(Effect.scoped);

  it.effect("takes the sender from the link's session, never from what the request says", () =>
    exchangeAs(LAPTOP, [LAPTOP]).pipe(Effect.map((senders) => expect(senders).toEqual([LAPTOP]))),
  );

  it.effect(
    "counts a link that names the seed as nobody when this server does not link there",
    () => exchangeAs(SEED, []).pipe(Effect.map((senders) => expect(senders).toEqual([null]))),
  );

  it.effect("counts the seed when this server's own link to it answered as the seed", () =>
    exchangeAs(SEED, [SEED]).pipe(Effect.map((senders) => expect(senders).toEqual([SEED]))),
  );

  it.effect("a reverse link made later does not upgrade an older session", () =>
    exchangeAs(SEED, [SEED], false).pipe(Effect.map((senders) => expect(senders).toEqual([null]))),
  );

  it.effect("never takes a link that names this server itself", () =>
    exchangeAs(SELF, [SELF]).pipe(Effect.map((senders) => expect(senders).toEqual([null]))),
  );
});
