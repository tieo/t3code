import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSetupError,
  type ProviderSignIn as ProviderSignInResult,
} from "@t3tools/contracts";
import type { ProviderAuthController } from "@t3tools/provider-core/server/auth";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ServerSettings from "../serverSettings.ts";
import { makeCodexCliAuth } from "./CodexCliAuth.ts";
import * as ProviderAuthService from "./ProviderAuthService.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderSignIn from "./ProviderSignIn.ts";

const claude = ProviderDriverKind.make("claudeAgent");
const codex = ProviderDriverKind.make("codex");
const antigravity = ProviderDriverKind.make("antigravity");
const seat = ProviderInstanceId.make("seat-alex");
const drivers: ReadonlyArray<ProviderSignIn.SignInDriver> = [
  { driverKind: claude, metadata: {}, defaultConfig: () => ({ binaryPath: "", homePath: "" }) },
  { driverKind: codex, metadata: {}, defaultConfig: () => ({ binaryPath: "", homePath: "" }) },
  { driverKind: antigravity, metadata: {}, defaultConfig: () => ({}) },
];
const SIGN_IN_URL = "https://claude.ai/oauth/authorize?code=true&state=test";
const GOOD_CODE = "good-code#state";

interface Script {
  /** The provider never shows its sign-in link. */
  noLink?: boolean;
  /** The provider holds a code this long before it answers. */
  verifyFor?: number;
  /** Set once the provider has the code and starts checking it. */
  checking?: Deferred.Deferred<void>;
  accountEmail?: string | undefined;
  /** The home already holds this account's sign-in before any flow runs. */
  alreadySignedIn?: boolean;
  /** Counts the login flows the provider started. */
  logins?: number;
}

/** A Claude-like sign-in: a code page whose code goes back once, checked by the provider. */
const makeController = (instanceId: ProviderInstanceId, script: Script) => {
  let signedIn = script.alreadySignedIn === true;
  return ProviderAuthFlow.make({
    instanceId,
    credentialBinding: { owner: "provider", key: `home:${instanceId}` },
    methods: Effect.succeed([
      { id: "claudeai", name: "Claude subscription", description: null, type: "agent" as const },
    ]),
    defaultMethodId: "claudeai",
    accountEmail: Effect.sync(() => (signedIn ? script.accountEmail : undefined)),
    authenticate: (_methodId, context) =>
      Effect.gen(function* () {
        script.logins = (script.logins ?? 0) + 1;
        if (script.noLink) return yield* Effect.never;
        const pasted = yield* Deferred.make<string>();
        let submitted = false;
        yield* context.setInteraction(
          {
            type: "browser",
            id: context.flowId,
            url: SIGN_IN_URL,
            requiresConsent: false,
            acceptsCallback: true,
          },
          undefined,
          (code) =>
            Effect.gen(function* () {
              if (submitted) {
                return yield* new ProviderSetupError({
                  instanceId,
                  operation: "complete",
                  detail: "A code was already sent. Start sign-in again to retry.",
                });
              }
              submitted = true;
              yield* Deferred.succeed(pasted, code);
              yield* context.verifying;
            }),
        );
        const code = yield* Deferred.await(pasted);
        if (script.checking !== undefined) yield* Deferred.succeed(script.checking, undefined);
        if (script.verifyFor !== undefined) yield* Effect.sleep(Duration.millis(script.verifyFor));
        if (code !== GOOD_CODE) {
          return yield* new ProviderSetupError({
            instanceId,
            operation: "start",
            detail: "Claude Code could not finish sign-in. Start sign-in again.",
          });
        }
        signedIn = true;
      }),
    logout: Effect.void,
  });
};

const makeHarness = Effect.fn("ProviderSignIn.test.harness")(function* (
  options: {
    readonly script?: Script;
    readonly instances?: Record<string, unknown>;
    readonly makeAuth?: (home: string) => ReturnType<typeof makeCodexCliAuth>;
  } = {},
) {
  const script: Script = options.script ?? { accountEmail: "alex@example.com" };
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-sign-in-test-" });
  const driver = options.makeAuth === undefined ? claude : codex;
  const home = path.join(root, driver === codex ? ".codex-alex" : ".claude-alex");
  const settingsLayer = ServerSettings.ServerSettingsService.layerTest({
    providerInstances: {
      claudeAgent: {
        driver: claude,
        usageAccess: "allowed",
        config: { binaryPath: "/opt/claude/bin/claude", homePath: path.join(root, ".claude") },
      },
      ...options.instances,
    } as never,
  });
  const settings = yield* Effect.provide(ServerSettings.ServerSettingsService, settingsLayer);
  // Built up front, as the registry builds an instance's controller once.
  const controllers = new Map<ProviderInstanceId, ProviderAuthController>([
    [seat, yield* options.makeAuth?.(home) ?? makeController(seat, script)],
  ]);
  const getInstance = (instanceId: ProviderInstanceId) =>
    Effect.gen(function* () {
      const entry = (yield* settings.getSettings).providerInstances[instanceId];
      if (entry === undefined) return undefined;
      const auth = controllers.get(instanceId);
      return {
        instanceId,
        driverKind: entry.driver,
        displayName: undefined,
        enabled: entry.enabled ?? true,
        continuationIdentity: { driverKind: entry.driver, continuationKey: instanceId },
        ...(auth ? { auth } : {}),
        get snapshot(): never {
          throw new Error("Sign-in reads the account from the provider's own tooling.");
        },
        get orchestrationAdapter(): never {
          throw new Error("Sign-in never starts a session.");
        },
        get textGeneration(): never {
          throw new Error("Sign-in never generates text.");
        },
      } as ProviderInstance;
    }).pipe(Effect.orDie);
  const registryChanges = yield* PubSub.unbounded<void>();
  const registryLayer = Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
    getInstance,
    listInstances: Effect.succeed([]),
    streamChanges: Stream.never,
    subscribeChanges: PubSub.subscribe(registryChanges),
  });
  const authLayer = Layer.effect(
    ProviderAuthService.ProviderAuthService,
    ProviderAuthService.makeProviderAuthService,
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        registryLayer,
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getRecoveryThreadIds: () => Effect.succeed([]),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({}),
      ),
    ),
  );
  const service = yield* ProviderSignIn.make(drivers).pipe(
    Effect.provide(
      Layer.mergeAll(
        authLayer,
        registryLayer,
        Layer.succeed(ServerSettings.ServerSettingsService, settings),
      ),
    ),
  );
  const addSeat = service.add({ driver, instanceId: seat, home });
  return { service, settings, root, home, addSeat, fileSystem };
});

const failureOf = <A, E extends { readonly detail: string }>(effect: Effect.Effect<A, E>) =>
  Effect.flip(effect).pipe(Effect.map((error) => error.detail));

const startAndShow = (service: ProviderSignIn.ProviderSignIn["Service"], expectEmail?: string) =>
  service.start({ instanceId: seat, ...(expectEmail === undefined ? {} : { expectEmail }) });

const testLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

describe("ProviderSignIn", () => {
  it.effect("adds a seat beside the default with its own home, disabled, once", () =>
    Effect.gen(function* () {
      const { service, settings, home, addSeat, fileSystem } = yield* makeHarness();
      const added = yield* addSeat;
      assert.deepStrictEqual(added, {
        instanceId: seat,
        driver: claude,
        homePath: home,
        created: true,
        enabled: false,
      });
      assert.isTrue(yield* fileSystem.exists(home));
      const saved = (yield* settings.getSettings).providerInstances[seat];
      assert.deepStrictEqual(saved, {
        driver: claude,
        enabled: false,
        usageAccess: "allowed",
        config: { binaryPath: "/opt/claude/bin/claude", homePath: home },
      });
      const again = yield* addSeat;
      assert.isFalse(again.created);
      assert.match(
        yield* failureOf(service.add({ driver: claude, instanceId: seat, home: `${home}-other` })),
        /already exists with home .*another account/,
      );
      assert.match(
        yield* failureOf(service.add({ driver: claude, instanceId: seat, home: "relative/dir" })),
        /absolute path/,
      );
      assert.match(
        yield* failureOf(
          service.add({ driver: antigravity, instanceId: ProviderInstanceId.make("ag-2"), home }),
        ),
        /keeps no home/,
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("signs in with the pasted code, enables the seat, and refuses the code twice", () =>
    Effect.gen(function* () {
      const { service, addSeat } = yield* makeHarness();
      yield* addSeat;
      const started = yield* startAndShow(service, "Alex@Example.com");
      assert.strictEqual(started.state, "waiting_for_code");
      assert.strictEqual(started.method, "code");
      assert.strictEqual(started.url, SIGN_IN_URL);
      assert.isNotNull(started.expiresAt);
      const signedIn = yield* service.respond({ authId: started.authId, code: GOOD_CODE });
      assert.strictEqual(signedIn.state, "signed_in");
      assert.strictEqual(signedIn.accountEmail, "alex@example.com");
      assert.isTrue(signedIn.enabled);
      assert.match(
        yield* failureOf(service.respond({ authId: started.authId, code: GOOD_CODE })),
        /already finished \(signed_in\)/,
      );
      assert.strictEqual((yield* service.status({ authId: started.authId })).state, "signed_in");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("enables an instance whose home already holds the expected account, no login", () =>
    Effect.gen(function* () {
      const script: Script = { accountEmail: "alex@example.com", alreadySignedIn: true };
      const { service, settings, addSeat } = yield* makeHarness({ script });
      yield* addSeat;
      const result = yield* startAndShow(service, "Alex@Example.com");
      assert.strictEqual(result.state, "signed_in");
      assert.strictEqual(result.accountEmail, "alex@example.com");
      assert.isTrue(result.enabled);
      assert.match(result.message ?? "", /already signed in/i);
      assert.strictEqual(script.logins ?? 0, 0);
      assert.strictEqual((yield* settings.getSettings).providerInstances[seat]?.enabled, true);
      assert.strictEqual((yield* service.status({ authId: result.authId })).state, "signed_in");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live(
    "verifies the existing account of a disabled Codex home without opening another login",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-codex-existing-" });
        const log = path.join(dir, "requests.jsonl");
        const binaryPath = path.join(dir, "codex");
        const peer = path.join(import.meta.dirname, "testFixtures", "codexLoginMockPeer.mjs");
        yield* fileSystem.writeFileString(
          binaryPath,
          `#!/bin/sh\nexec "${process.execPath}" "${peer}" "$@"\n`,
        );
        yield* fileSystem.chmod(binaryPath, 0o755);
        const { addSeat, home, service, settings } = yield* makeHarness({
          makeAuth: (homePath) =>
            makeCodexCliAuth({
              instanceId: seat,
              credentialKey: `codex:${homePath}`,
              launch: {
                binaryPath,
                homePath,
                environment: {
                  T3_CODEX_LOGIN_LOG: log,
                  T3_CODEX_LOGIN_SCENARIO: "existingAccount",
                },
              },
              onChanged: Effect.void,
            }),
        });
        const added = yield* addSeat;
        assert.isFalse(added.enabled);
        yield* fileSystem.writeFileString(path.join(home, "fixture-account"), "a@example.com");
        const result = yield* startAndShow(service, "A@Example.com");
        assert.strictEqual(result.state, "signed_in");
        assert.strictEqual(result.accountEmail, "a@example.com");
        assert.isTrue((yield* settings.getSettings).providerInstances[seat]?.enabled);
        const verified = yield* service.verifyExisting({
          instanceId: seat,
          expectEmail: "a@example.com",
        });
        assert.strictEqual(verified.state, "signed_in");
        const requests = yield* fileSystem.readFileString(log);
        assert.include(requests, '"method":"account/read","params":{"refreshToken":false}');
        assert.notInclude(requests, "account/login/start");
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.each([
    [undefined, "could not verify"],
    ["someone-else@example.com", "differs from the expected"],
  ] as const)(
    "keeps an unverified existing account (%s) disabled without starting a login",
    ([accountEmail, message]) =>
      Effect.gen(function* () {
        const script: Script = { accountEmail, alreadySignedIn: true };
        const { addSeat, service, settings } = yield* makeHarness({ script });
        yield* addSeat;
        const failure = yield* failureOf(
          service.verifyExisting({ instanceId: seat, expectEmail: "alex@example.com" }),
        );
        assert.include(failure, message);
        assert.strictEqual(script.logins ?? 0, 0);
        assert.isFalse((yield* settings.getSettings).providerInstances[seat]?.enabled);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("runs the normal sign-in when the home holds another account", () =>
    Effect.gen(function* () {
      const script: Script = { accountEmail: "someone-else@example.com", alreadySignedIn: true };
      const { service, settings, addSeat } = yield* makeHarness({ script });
      yield* addSeat;
      const started = yield* startAndShow(service, "alex@example.com");
      assert.strictEqual(started.state, "waiting_for_code");
      assert.strictEqual(script.logins, 1);
      assert.strictEqual((yield* settings.getSettings).providerInstances[seat]?.enabled, false);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("runs the normal sign-in when no account is expected", () =>
    Effect.gen(function* () {
      const script: Script = { accountEmail: "alex@example.com", alreadySignedIn: true };
      const { service, addSeat } = yield* makeHarness({ script });
      yield* addSeat;
      const started = yield* startAndShow(service);
      assert.strictEqual(started.state, "waiting_for_code");
      assert.strictEqual(script.logins, 1);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps a seat signed in to another account disabled and names both accounts", () =>
    Effect.gen(function* () {
      const { service, addSeat } = yield* makeHarness({
        script: { accountEmail: "someone-else@example.com" },
      });
      yield* addSeat;
      const started = yield* startAndShow(service, "alex@example.com");
      const result = yield* service.respond({ authId: started.authId, code: GOOD_CODE });
      assert.strictEqual(result.state, "signed_in_as_other_account");
      assert.strictEqual(result.accountEmail, "someone-else@example.com");
      assert.strictEqual(result.expectedEmail, "alex@example.com");
      assert.isFalse(result.enabled);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("does not call an unreported account the expected one", () =>
    Effect.gen(function* () {
      const { service, addSeat } = yield* makeHarness({ script: { accountEmail: undefined } });
      yield* addSeat;
      const started = yield* startAndShow(service, "alex@example.com");
      const result = yield* service.respond({ authId: started.authId, code: GOOD_CODE });
      assert.strictEqual(result.state, "signed_in_account_unknown");
      assert.isFalse(result.enabled);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("reports a wrong code as a failed sign-in with the provider's reason", () =>
    Effect.gen(function* () {
      const { service, addSeat } = yield* makeHarness();
      yield* addSeat;
      const started = yield* startAndShow(service);
      const result = yield* service.respond({ authId: started.authId, code: "fake-code" });
      assert.strictEqual(result.state, "failed");
      assert.match(result.message ?? "", /could not finish sign-in/);
      assert.isFalse(result.enabled);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("refuses a second sign-in on the same instance while one runs", () =>
    Effect.gen(function* () {
      const { service, addSeat } = yield* makeHarness();
      yield* addSeat;
      const first = yield* startAndShow(service);
      assert.match(
        yield* failureOf(startAndShow(service)),
        new RegExp(`${first.authId} is already running`),
      );
      yield* service.cancel({ authId: first.authId });
      const second = yield* startAndShow(service);
      assert.notStrictEqual(second.authId, first.authId);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("reports an expired sign-in and refuses its code", () =>
    Effect.gen(function* () {
      const { service, addSeat } = yield* makeHarness();
      yield* addSeat;
      const started = yield* startAndShow(service);
      yield* TestClock.adjust("301 seconds");
      assert.strictEqual((yield* service.status({ authId: started.authId })).state, "expired");
      assert.match(
        yield* failureOf(service.respond({ authId: started.authId, code: GOOD_CODE })),
        /(expired|already finished \(expired\))/,
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("gives up on a provider that never shows a link instead of waiting forever", () =>
    Effect.gen(function* () {
      const { service, addSeat } = yield* makeHarness({ script: { noLink: true } });
      yield* addSeat;
      const pending = yield* Effect.forkChild(failureOf(startAndShow(service)));
      yield* TestClock.adjust("41 seconds");
      assert.match(yield* Fiber.join(pending), /no sign-in link within/);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("answers a slow check with verifying, and status then has the outcome", () =>
    Effect.gen(function* () {
      const checking = yield* Deferred.make<void>();
      const { service, addSeat } = yield* makeHarness({
        script: { accountEmail: "alex@example.com", verifyFor: 60_000, checking },
      });
      yield* addSeat;
      const started = yield* startAndShow(service);
      const pending = yield* Effect.forkChild(
        service.respond({ authId: started.authId, code: GOOD_CODE }),
      );
      yield* Deferred.await(checking);
      yield* TestClock.adjust("41 seconds");
      const answered: ProviderSignInResult = yield* Fiber.join(pending);
      assert.strictEqual(answered.state, "verifying");
      yield* TestClock.adjust("30 seconds");
      assert.strictEqual((yield* service.status({ authId: started.authId })).state, "signed_in");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("refuses sign-in on an instance that does not exist", () =>
    Effect.gen(function* () {
      const { service } = yield* makeHarness();
      assert.match(yield* failureOf(startAndShow(service)), /no provider instance seat-alex/);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});
