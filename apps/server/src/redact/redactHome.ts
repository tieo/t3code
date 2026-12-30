// oxlint-disable effecttsgo/node-builtin-import -- The sweep works on raw files and SQLite handles while no server runs.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import type { ServerDerivedPaths } from "../config.ts";
import { rebuildMessageSearch } from "../orchestration-v2/messageSearchIndex.ts";
import { EVENT_LOG_REDACTED_THROUGH } from "../persistence/OrchestrationEventStore.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import { configuredStoragePaths } from "@t3tools/provider-core/server/localStorage";
import { BUILT_IN_DRIVERS } from "../provider/builtInDrivers.ts";
import { redactPaths } from "./redaction.ts";

const storageDefinitions = BUILT_IN_DRIVERS.flatMap(({ driverKind, localStorage }) =>
  localStorage ? [{ driverKind, localStorage }] : [],
);

function configuredHomes(settings: unknown, home: string, environment: NodeJS.ProcessEnv) {
  const paths = new Set<string>();
  const visit = (node: unknown) => {
    if (typeof node !== "object" || node === null) return;
    const record = node as Record<string, unknown>;
    if (Array.isArray(record.environment)) {
      const configured = { ...environment };
      for (const entry of record.environment) {
        if (typeof entry?.name !== "string") continue;
        configured[entry.name] = typeof entry.value === "string" ? entry.value : undefined;
      }
      for (const { driverKind, localStorage } of storageDefinitions) {
        if (record.driver !== undefined && record.driver !== driverKind) continue;
        const configuredHome = configured.HOME || configured.USERPROFILE;
        const instanceHome = configuredHome
          ? NodePath.resolve(configuredHome.replace(/^~(?=$|[\\/])/, home))
          : home;
        if (typeof environment.HOME !== "string" || instanceHome !== environment.HOME) {
          for (const path of localStorage.defaults) paths.add(NodePath.join(instanceHome, path));
        }
        for (const path of configuredStoragePaths(
          localStorage,
          configured,
          instanceHome,
          NodePath.resolve,
        ))
          paths.add(path);
      }
    }
    for (const [key, value] of Object.entries(record)) {
      if ((key === "homePath" || key === "shadowHomePath") && typeof value === "string" && value)
        paths.add(value);
      visit(value);
    }
  };
  visit(settings);
  return paths;
}

const decodeSettings = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export const redactionRoots = Effect.fn("Redaction.roots")(function* (input: {
  readonly baseDir: string;
  readonly paths: ServerDerivedPaths;
  readonly also: ReadonlyArray<string>;
  readonly userHome?: string;
  readonly environment?: NodeJS.ProcessEnv;
}) {
  const userHome = input.userHome ?? NodeOS.homedir();
  const environment = input.environment ?? process.env;
  const expand = (path: string) => NodePath.resolve(path.replace(/^~(?=$|\/)/, userHome));
  const settings = NodeFS.existsSync(input.paths.settingsPath)
    ? yield* decodeSettings(NodeFS.readFileSync(input.paths.settingsPath, "utf8"))
    : {};
  return {
    roots: [
      ...new Set([
        input.baseDir,
        input.paths.stateDir,
        ...storageDefinitions.flatMap(({ localStorage }) => [
          ...localStorage.defaults.map((path) => NodePath.join(userHome, path)),
          ...configuredStoragePaths(localStorage, environment, userHome, NodePath.resolve),
        ]),
        ...[...configuredHomes(settings, userHome, environment)].map(expand),
        ...input.also.map(expand),
      ]),
    ],
    // Checkouts hold the user's own code, and the secret store holds credentials on purpose.
    skip: [input.paths.worktreesDir, input.paths.worktreeCheckoutCacheDir, input.paths.secretsDir],
  };
});

/** The whole operation. Fails without changing anything while a server owns the state directory. */
export const redactHome = Effect.fn("Redaction.run")(function* (input: {
  readonly paths: ServerDerivedPaths;
  readonly roots: ReadonlyArray<string>;
  readonly skip: ReadonlyArray<string>;
  readonly values: ReadonlyArray<string>;
}) {
  yield* ServerOwnership.holdServerOwnershipLock(input.paths.serverRuntimeStatePath);
  // Diagnostic logs record streamed deltas, where a value is split and cannot be matched.
  for (const directory of [input.paths.providerLogsDir, input.paths.logsDir]) {
    if (!NodeFS.existsSync(directory)) continue;
    for (const entry of NodeFS.readdirSync(directory, { withFileTypes: true })) {
      const isDelta = directory === input.paths.providerLogsDir || entry.name.includes(".trace.");
      if (isDelta && entry.isFile()) NodeFS.rmSync(NodePath.join(directory, entry.name));
    }
  }
  const report = redactPaths(input);
  if (NodeFS.existsSync(input.paths.dbPath)) {
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA secure_delete = ON`;
      yield* rebuildMessageSearch(sql);
      yield* sql`
        INSERT OR REPLACE INTO orchestration_v2_projection_metadata
          (projection_name, schema_version, last_sequence, updated_at)
        SELECT ${EVENT_LOG_REDACTED_THROUGH}, 1, COALESCE(MAX(sequence), 0), datetime('now')
        FROM orchestration_events
      `;
      yield* sql`VACUUM`;
      yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
    }).pipe(Effect.provide(Layer.fresh(NodeSqliteClient.layer({ filename: input.paths.dbPath }))));
  }
  return report;
}, Effect.scoped);
