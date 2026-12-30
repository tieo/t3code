// oxlint-disable effecttsgo/node-builtin-import -- The sweep works on raw files and SQLite handles while no server runs.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeZlib from "node:zlib";
import * as Effect from "effect/Effect";

import { deriveServerPaths } from "../config.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { redactHome, redactionRoots } from "./redactHome.ts";
import { itemContent, secretForms } from "./redaction.ts";

// A dummy with characters that JSON and URLs escape.
const SECRET = 'dummy-token "A1\\B2" not-a-real-credential';

/** Every file under `root` that holds any form of the dummy. */
function copies(root: string): ReadonlyArray<string> {
  return NodeFS.readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => NodePath.join(entry.parentPath, entry.name))
    .filter((path) => {
      const raw = NodeFS.readFileSync(path);
      const data = path.endsWith(".gz") ? NodeZlib.gunzipSync(raw) : raw;
      return secretForms([SECRET]).some((form) => data.includes(form));
    });
}

it.layer(NodeServices.layer)("redaction", (it) => {
  it.effect("sweeps provider-specific instance homes without scanning the XDG base", () =>
    Effect.gen(function* () {
      const home = yield* Effect.acquireRelease(
        Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-redact-"))),
        (directory) =>
          Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true })),
      );
      const baseDir = NodePath.join(home, ".t3");
      const paths = yield* deriveServerPaths(baseDir, undefined);
      NodeFS.mkdirSync(NodePath.dirname(paths.settingsPath), { recursive: true });
      const instance = (driver: string, name: string, value: string) => ({
        driver,
        environment: [{ name, value }],
      });
      NodeFS.writeFileSync(
        paths.settingsPath,
        JSON.stringify({
          providerInstances: {
            agy: instance("antigravity", "GEMINI_HOME", "~/agy"),
            muse: instance("muse", "XDG_DATA_HOME", "~/data"),
            oc: instance("opencode", "OPENCODE_DB", "~/db/opencode.db"),
          },
        }),
      );
      const antigravity = NodePath.join(home, "agy", "conversations", "session.db");
      const opencode = NodePath.join(home, "db", "opencode.db");
      const index = NodePath.join(home, "data", "muse", "session-index.db");
      for (const file of [antigravity, opencode, index]) {
        NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
        const db = new NodeSqlite.DatabaseSync(file);
        db.exec("CREATE TABLE history (message BLOB)");
        db.prepare("INSERT INTO history VALUES (?)").run(Buffer.from(SECRET));
        if (file === antigravity) {
          db.exec("CREATE VIRTUAL TABLE conversations_fts USING fts5(user_body, agent_body)");
          db.prepare("INSERT INTO conversations_fts VALUES (?, ?)").run(SECRET, "ordinary reply");
        }
        db.close();
      }
      const muse = NodePath.join(home, "data", "muse", "sessions", "example", "session.jsonl");
      NodeFS.mkdirSync(NodePath.dirname(muse), { recursive: true });
      NodeFS.writeFileSync(muse, JSON.stringify({ text: SECRET }));
      const neighbor = NodePath.join(home, "data", "unrelated.txt");
      NodeFS.writeFileSync(neighbor, SECRET);

      const scope = yield* redactionRoots({
        baseDir,
        paths,
        also: [],
        userHome: home,
        environment: {},
      });
      const report = yield* redactHome({ paths, ...scope, values: [SECRET] });
      assert.deepEqual(report.remaining, []);
      assert.includeMembers([...report.databases.keys()], [antigravity, opencode, index]);
      assert.include(report.files, muse);
      assert.deepEqual(copies(home), [neighbor]);
      const search = new NodeSqlite.DatabaseSync(antigravity, { readOnly: true });
      try {
        assert.equal(
          search.prepare("SELECT user_body FROM conversations_fts").get()?.["user_body"],
          "[redacted]",
        );
        assert.equal(
          search
            .prepare(
              "SELECT agent_body FROM conversations_fts WHERE conversations_fts MATCH 'ordinary'",
            )
            .get()?.["agent_body"],
          "ordinary reply",
        );
      } finally {
        search.close();
      }
    }).pipe(Effect.scoped),
  );

  it.effect("leaves no copy of a planted secret in any store", () =>
    Effect.gen(function* () {
      const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-redact-"));
      const baseDir = NodePath.join(home, ".t3");
      const paths = yield* deriveServerPaths(baseDir, undefined);
      NodeFS.mkdirSync(paths.providerLogsDir, { recursive: true });
      NodeFS.mkdirSync(paths.attachmentsDir, { recursive: true });
      yield* runMigrations().pipe(
        Effect.provide(NodeSqliteClient.layer({ filename: paths.dbPath })),
      );

      const payload = JSON.stringify({ text: `use ${SECRET} please`, role: "user" });
      const db = new NodeSqlite.DatabaseSync(paths.dbPath);
      db.exec("PRAGMA journal_mode = WAL");
      db.prepare(
        `INSERT INTO orchestration_events (event_id, aggregate_kind, stream_id, stream_version,
           event_type, occurred_at, actor_kind, payload_json, metadata_json)
         VALUES ('e1', 'thread', 't1', 1, 'message.updated', '2026-01-01', 'client', ?, '{}')`,
      ).run(payload);
      db.prepare(
        `INSERT INTO orchestration_v2_projection_messages (message_id, thread_id, role,
           streaming, created_at, updated_at, payload_json)
         VALUES ('m1', 't1', 'user', 0, '2026-01-01', '2026-01-01', ?)`,
      ).run(payload);
      // A deleted row survives in free pages until they are rewritten.
      db.exec("CREATE TABLE scratch (body BLOB)");
      db.prepare("INSERT INTO scratch VALUES (?)").run(Buffer.from(SECRET.repeat(500)));
      db.exec("DELETE FROM scratch");
      // Bytes a string round trip would cut short must survive untouched.
      db.exec("INSERT INTO scratch VALUES (CAST(x'610062ff' AS TEXT))");
      db.close();

      const transcript = NodePath.join(home, ".claude", "projects", "p", "session.jsonl");
      NodeFS.mkdirSync(NodePath.dirname(transcript), { recursive: true });
      NodeFS.writeFileSync(transcript, `${JSON.stringify({ output: payload })}\n`);
      NodeFS.writeFileSync(NodePath.join(paths.attachmentsDir, "paste.txt"), SECRET);
      NodeFS.writeFileSync(
        NodePath.join(paths.logsDir, "server.log.gz"),
        NodeZlib.gzipSync(SECRET),
      );
      NodeFS.writeFileSync(paths.providerEventLogPath, `{"delta":"${SECRET.slice(0, 9)}"}`);
      assert.isAbove(copies(home).length, 3);
      assert.deepEqual(itemContent(paths.dbPath, "m1"), [`use ${SECRET} please`]);

      const scope = yield* redactionRoots({
        baseDir,
        paths,
        also: [],
        userHome: home,
        environment: {},
      });
      const report = yield* redactHome({ paths, ...scope, values: [SECRET] });

      assert.deepEqual(report.remaining, []);
      assert.deepEqual(copies(home), []);
      assert.isFalse(NodeFS.existsSync(paths.providerEventLogPath));
      const after = new NodeSqlite.DatabaseSync(paths.dbPath, { readOnly: true });
      const row = after.prepare("SELECT payload_json FROM orchestration_events").get();
      assert.strictEqual(JSON.parse(String(row?.["payload_json"])).text, "use [redacted] please");
      const found = after
        .prepare(
          `SELECT COUNT(*) AS n FROM orchestration_v2_message_search
           WHERE orchestration_v2_message_search MATCH 'credential'`,
        )
        .get();
      assert.strictEqual(found?.["n"], 0);
      assert.deepEqual(
        after.prepare("SELECT hex(body) AS h FROM scratch").get()?.["h"],
        "610062FF",
      );
      after.close();
      NodeFS.rmSync(home, { recursive: true, force: true });
    }),
  );
});
