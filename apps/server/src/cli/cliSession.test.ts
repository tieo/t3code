// @effect-diagnostics nodeBuiltinImport:off -- A second connection holds the write lock as the server would.
import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthSessionId, EnvironmentId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CLI_SESSION_TTL, reuseCliSession } from "./cliSession.ts";

const makeLayer = Effect.fn("makeLayer")(function* (baseDir: string) {
  const paths = yield* ServerConfig.deriveServerPaths(baseDir, undefined, {
    baseDirIsExplicit: true,
  });
  yield* ServerConfig.ensureServerDirectories(paths);
  const config = Layer.effect(
    ServerConfig.ServerConfig,
    Effect.map(ServerConfig.ServerConfig, (base) => ({ ...base, ...paths, baseDir })),
  ).pipe(Layer.provide(ServerConfig.layerTest(baseDir, { prefix: "t3-cli-session-test-" })));
  const layer = SessionStore.layer.pipe(
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provide(SqlitePersistence.layerFromPath(paths.dbPath)),
    Layer.provide(
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(EnvironmentId.make("cli-session-test")),
      }),
    ),
    Layer.provide(config),
  );
  return { layer, dbPath: paths.dbPath };
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("reuseCliSession", (it) => {
  it.effect(
    "signs a command in with a read while the server holds the write lock, and issues again once revoked or near expiry",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-session-" });
        const { layer, dbPath } = yield* makeLayer(baseDir);
        yield* Effect.gen(function* () {
          const sessions = yield* SessionStore.SessionStore;
          let issued = 0;
          const signIn = reuseCliSession({
            key: "bearer:test",
            fits: (session) => session.subject === "cli",
            issue: sessions
              .issue({ subject: "cli", method: "bearer-access-token", ttl: CLI_SESSION_TTL })
              .pipe(Effect.tap(() => Effect.sync(() => issued++))),
            revoke: sessions.revoke,
          });

          const first = yield* signIn;
          assert.equal(issued, 1);

          const server = new NodeSqlite.DatabaseSync(dbPath);
          server.exec("BEGIN IMMEDIATE");
          const whileLocked = yield* signIn.pipe(
            Effect.ensuring(Effect.sync(() => (server.exec("ROLLBACK"), server.close()))),
          );
          assert.equal(whileLocked, first);
          assert.equal(issued, 1);

          yield* sessions.revoke((yield* sessions.verify(first)).sessionId);
          const afterRevoke = yield* signIn;
          assert.notEqual(afterRevoke, first);
          assert.equal(issued, 2);

          yield* TestClock.adjust(Duration.hours(13));
          const nearExpiry = yield* signIn;
          assert.notEqual(nearExpiry, afterRevoke);
          assert.equal(issued, 3);
          assert.equal(yield* signIn, nearExpiry);
          // A command still running on the replaced session (a watch, a wait) keeps working.
          assert.equal((yield* sessions.verify(afterRevoke)).token, afterRevoke);
        }).pipe(Effect.provide(layer));
      }),
  );
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("reuseCliSession", (it) => {
  it.effect("two commands signing in at once keep one session and revoke the other", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-session-" });
      const { layer } = yield* makeLayer(baseDir);
      yield* Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        const signIn = reuseCliSession({
          key: "bearer:race",
          fits: (session) => session.subject === "cli",
          issue: sessions.issue({
            subject: "cli",
            method: "bearer-access-token",
            ttl: CLI_SESSION_TTL,
          }),
          revoke: sessions.revoke,
        });
        const [a, b] = yield* Effect.all([signIn, signIn], { concurrency: 2 });
        assert.equal(a, b);
        // Nothing else signs in to this database.
        assert.equal((yield* sessions.listActive()).length, 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("commands replacing a stale session at once each get a token that still works", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-session-" });
      const { layer } = yield* makeLayer(baseDir);
      yield* Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        const signIn = reuseCliSession({
          key: "bearer:replace-race",
          fits: (session) => session.subject === "cli",
          issue: sessions.issue({
            subject: "cli",
            method: "bearer-access-token",
            ttl: CLI_SESSION_TTL,
          }),
          revoke: sessions.revoke,
        });
        const stale = yield* signIn;
        yield* TestClock.adjust(Duration.hours(13));
        const tokens = yield* Effect.all([signIn, signIn, signIn], { concurrency: 3 });
        for (const token of [stale, ...tokens]) {
          assert.equal((yield* sessions.verify(token)).token, token);
        }
        assert.include(tokens, yield* signIn);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("fails instead of issuing another session when the kept one cannot be checked", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-session-" });
      const { layer } = yield* makeLayer(baseDir);
      const unchecked = new SessionStore.SessionCredentialVerificationError({
        sessionId: AuthSessionId.make("kept"),
        cause: new Error("database is locked"),
      });
      yield* Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        let issued = 0;
        const signIn = reuseCliSession({
          key: "bearer:unchecked",
          fits: (session) => session.subject === "cli",
          issue: sessions
            .issue({ subject: "cli", method: "bearer-access-token", ttl: CLI_SESSION_TTL })
            .pipe(Effect.tap(() => Effect.sync(() => issued++))),
          revoke: sessions.revoke,
        });
        yield* signIn;
        const failed = yield* signIn.pipe(
          Effect.provideService(SessionStore.SessionStore, {
            ...sessions,
            verify: () => Effect.fail(unchecked),
          }),
          Effect.flip,
        );
        assert.strictEqual(failed, unchecked);
        assert.equal(issued, 1);
      }).pipe(Effect.provide(layer));
    }),
  );
});
