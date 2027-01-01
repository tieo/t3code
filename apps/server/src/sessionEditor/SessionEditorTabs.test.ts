import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import { BUILT_IN_DRIVERS } from "../provider/builtInDrivers.ts";
import { makeSessionEditorTabs } from "./SessionEditorTabs.ts";

it.effect("lists the active provider's global rule and keeps the Codex rule id", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT, active_provider_thread_id TEXT
    )`;
    yield* sql`CREATE TABLE orchestration_v2_projection_provider_threads (
      thread_id TEXT, provider_thread_id TEXT, provider TEXT, driver TEXT, payload_json TEXT,
      owner_node_id TEXT, updated_at TEXT
    )`;
    yield* sql`CREATE TABLE orchestration_v2_projection_turn_items (
      thread_id TEXT, provider_thread_id TEXT, turn_item_id TEXT, updated_at TEXT,
      payload_json TEXT, type TEXT, status TEXT
    )`;
    const configHome = path.join(home, "custom");
    const environment = {
      GEMINI_HOME: configHome,
      XDG_CONFIG_HOME: configHome,
      CODEX_HOME: configHome,
    };
    const tabs = yield* makeSessionEditorTabs({
      workspaceRoot: () => Effect.undefined,
      claudeHomes: () => Effect.succeed([]),
      globalRules: (driver) =>
        Effect.succeed(
          BUILT_IN_DRIVERS.find(({ driverKind }) => driverKind === driver)?.globalRules?.(
            undefined,
            environment,
          ) ?? [],
        ),
      userHome: home,
      stateDir: home,
    });
    for (const [driver, name] of [
      ["antigravity", "GEMINI.md"],
      ["muse", "muse/CLAUDE.md"],
      ["opencode", "opencode/AGENTS.md"],
      ["codex", "AGENTS.md"],
    ] as const) {
      const file = path.join(configHome, name);
      yield* fs.makeDirectory(path.dirname(file), { recursive: true });
      yield* fs.writeFileString(file, driver);
      yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES (${driver}, 'native')`;
      yield* sql`INSERT INTO orchestration_v2_projection_provider_threads
        VALUES (${driver}, 'native', ${driver}, ${driver}, '{}', NULL, '')`;
      const threadId = ThreadId.make(driver);
      const result = yield* tabs.memoryList({ threadId });
      expect(result._tag).toBe("known");
      if (result._tag !== "known") continue;
      const entries = result.groups.flatMap(({ files }) => files);
      expect(entries.map(({ location }) => location)).toEqual([file]);
      const id = `rules/home/${path.basename(file)}`;
      expect(entries[0]?.id).toBe(id);
      expect((yield* tabs.memoryRead(threadId, id)).text).toBe(driver);
    }
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.merge(NodeSqliteClient.layer({ filename: ":memory:" }), NodeServices.layer),
    ),
  ),
);
