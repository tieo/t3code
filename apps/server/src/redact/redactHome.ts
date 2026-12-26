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
import { providerHomesFromSettings, redactPaths } from "./redaction.ts";

/** Where each provider keeps its transcripts and prompt history by default, under the user's home. */
const DEFAULT_PROVIDER_PATHS = [
  ".claude",
  ".claude.json",
  ".codex",
  ".local/share/opencode",
  ".local/state/opencode",
  ".config/opencode",
  ".cache/claude-cli-nodejs",
  ".local/share/muse",
  ".cursor",
  ".grok",
  ".kiro",
  ".pi",
  ".gemini",
];
const PROVIDER_HOME_VARIABLES = ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR"];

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
      input.baseDir,
      input.paths.stateDir,
      ...DEFAULT_PROVIDER_PATHS.map((path) => NodePath.join(userHome, path)),
      ...PROVIDER_HOME_VARIABLES.flatMap((name) => environment[name] || []).map(expand),
      ...providerHomesFromSettings(settings).map(expand),
      ...["XDG_DATA_HOME", "XDG_STATE_HOME"].flatMap((name) =>
        environment[name] ? [NodePath.join(expand(environment[name]), "opencode")] : [],
      ),
      ...input.also.map(expand),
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
