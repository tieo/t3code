import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as PathMigration from "./PathMigration.ts";

const runGit = (
  ...args: ReadonlyArray<string>
): Effect.Effect<string, never, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const child = yield* spawner.spawn(
        ChildProcess.make("git", args, { stdin: "ignore", stdout: "pipe", stderr: "pipe" }),
      );
      const [stdout, stderr, code] = yield* Effect.all(
        [
          child.stdout.pipe(Stream.decodeText(), Stream.mkString),
          child.stderr.pipe(Stream.decodeText(), Stream.mkString),
          child.exitCode,
        ],
        { concurrency: 2 },
      );
      if (code !== 0)
        return yield* Effect.die(`git ${args.join(" ")} failed (${code}): ${stderr.trim()}`);
      return stdout;
    }),
  ).pipe(Effect.orDie);

const OLD_CHECKOUT = "/home/u/projects/code/tv-t3-pilot";
const NEW_CHECKOUT = "/home/u/projects/code/tv";
const OLD_BASE = "/var/lib/t3-code-pilot";
const NEW_BASE = "/var/lib/t3-code";
const MOVES = [
  { from: OLD_CHECKOUT, to: NEW_CHECKOUT },
  { from: `${OLD_BASE}/`, to: NEW_BASE },
];
const WORKTREE = `${OLD_BASE}/worktrees/tv/t3-1`;

const makeFixture = Effect.fn("makeFixture")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-migrate-paths-" });
  const databasePath = path.join(stateDir, "statev2.sqlite");
  yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA journal_mode = WAL`;
    yield* sql`CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, title TEXT NOT NULL, workspace_root TEXT NOT NULL, deleted_at TEXT, tracked_folders_json TEXT NOT NULL DEFAULT '[]')`;
    yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, payload_json TEXT NOT NULL)`;
    yield* sql`CREATE TABLE provider_session_runtime (thread_id TEXT PRIMARY KEY, resume_cursor_json TEXT, runtime_payload_json TEXT)`;
    yield* sql`CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, payload_json TEXT NOT NULL)`;
    yield* sql`CREATE TABLE orchestration_v2_projection_messages (message_id TEXT PRIMARY KEY, payload_json TEXT NOT NULL, search_text TEXT)`;
    yield* sql`CREATE TABLE orchestration_v2_projection_turn_items (turn_item_id TEXT PRIMARY KEY, payload_json TEXT NOT NULL)`;
    yield* sql`CREATE TABLE task_folders (root TEXT PRIMARY KEY, project_root TEXT NOT NULL) WITHOUT ROWID`;
    yield* sql`CREATE VIRTUAL TABLE orchestration_v2_message_search USING fts5(text)`;
    yield* sql`INSERT INTO projection_projects VALUES
      ('p-tv', 'tv', ${OLD_CHECKOUT}, NULL, ${JSON.stringify([`${OLD_CHECKOUT}-docs`])}),
      ('p-base', 'Base', ${OLD_BASE}, NULL, '[]'),
      ('p-other', 'tvshow', '/home/u/projects/code/tvshow', NULL, '[]')`;
    // Pretty-printed with a big integer: bytes outside the moved paths must survive unchanged.
    yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES ('t1', ${`{"worktreePath": ${JSON.stringify(WORKTREE)}, "branch": "t3/x", "seq": 12345678901234567890}`})`;
    yield* sql`INSERT INTO provider_session_runtime VALUES ('t1', ${JSON.stringify({ cwd: WORKTREE, resume: "abc" })}, ${JSON.stringify({ nested: JSON.stringify({ cwd: `${OLD_CHECKOUT}/sub` }) })})`;
    yield* sql`INSERT INTO orchestration_v2_projection_provider_threads VALUES ('c1', ${JSON.stringify({ nativeMetadata: { cursorStoreCwd: OLD_CHECKOUT } })})`;
    yield* sql`INSERT INTO orchestration_v2_projection_messages VALUES ('m1', ${JSON.stringify({ text: OLD_CHECKOUT, attachments: [] })}, ${`see ${OLD_CHECKOUT}`})`;
    yield* sql`INSERT INTO orchestration_v2_projection_turn_items VALUES
      ('i1', ${JSON.stringify({ type: "command", command: `cd ${OLD_CHECKOUT} && ls`, cwd: OLD_CHECKOUT })}),
      ('i2', ${JSON.stringify({ type: "file_change", changes: [{ path: `${WORKTREE}/a.ts` }], [`${WORKTREE}/b.ts`]: 1 })})`;
    yield* sql`INSERT INTO task_folders VALUES (${`${OLD_BASE}/scratch/x`}, ${OLD_CHECKOUT})`;
    yield* sql`INSERT INTO orchestration_v2_message_search (text) VALUES (${OLD_CHECKOUT})`;
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: databasePath })));
  yield* fs.writeFileString(
    path.join(stateDir, "settings.json"),
    `${JSON.stringify(
      {
        agentInstructionFiles: [`${OLD_CHECKOUT}/AGENTS.md`],
        providerInstances: { claude: { config: { homePath: "/home/u/.claude" } } },
      },
      null,
      2,
    )}\n`,
  );
  yield* fs.makeDirectory(path.join(stateDir, "provider-processes"));
  yield* fs.writeFileString(
    path.join(stateDir, "provider-processes", "x.json"),
    JSON.stringify({ stateDir: `${OLD_BASE}/userdata`, processes: [] }),
  );
  return { stateDir, databasePath };
});

const readAll = (databasePath: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return {
      roots: (yield* sql<{ readonly root: string; readonly tracked: string }>`
        SELECT workspace_root AS root, tracked_folders_json AS tracked FROM projection_projects ORDER BY project_id
      `).map((row) => `${row.root} ${row.tracked}`),
      thread: (yield* sql<{ readonly payload: string }>`
        SELECT payload_json AS payload FROM orchestration_v2_projection_threads
      `)[0]!.payload,
      runtime: (yield* sql<{ readonly cursor: string; readonly payload: string }>`
        SELECT resume_cursor_json AS cursor, runtime_payload_json AS payload FROM provider_session_runtime
      `)[0]!,
      cursor: (yield* sql<{ readonly payload: string }>`
        SELECT payload_json AS payload FROM orchestration_v2_projection_provider_threads
      `)[0]!.payload,
      message: (yield* sql<{ readonly payload: string; readonly search: string }>`
        SELECT payload_json AS payload, search_text AS search FROM orchestration_v2_projection_messages
      `)[0]!,
      items: (yield* sql<{ readonly payload: string }>`
        SELECT payload_json AS payload FROM orchestration_v2_projection_turn_items ORDER BY turn_item_id
      `).map((row) => row.payload),
      taskFolder: (yield* sql<{ readonly root: string; readonly projectRoot: string }>`
        SELECT root, project_root AS "projectRoot" FROM task_folders
      `)[0]!,
    };
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: databasePath, readonly: true })));

const NOW = DateTime.makeUnsafe("2026-12-10T12:00:00.000Z");

it.layer(PathMigration.layer.pipe(Layer.provideMerge(NodeServices.layer)))(
  "PathMigration",
  (it) => {
    it.effect("counts on a dry run, rewrites every stored path once, and keeps transcripts", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const migration = yield* PathMigration.PathMigration;
        const { stateDir, databasePath } = yield* makeFixture();
        const before = yield* readAll(databasePath);
        const settingsBefore = yield* fs.readFileString(path.join(stateDir, "settings.json"));

        const dry = yield* migration.migrate({
          databasePath,
          stateDir,
          moves: MOVES,
          dryRun: true,
          now: NOW,
        });
        assert.deepEqual(Object.fromEntries(dry.changed), {
          "orchestration_v2_projection_threads.payload_json.worktreePath": 1,
          "orchestration_v2_projection_turn_items.payload_json.changes[].path": 1,
          "orchestration_v2_projection_turn_items.payload_json.cwd": 1,
          "orchestration_v2_projection_turn_items.payload_json.{key}": 1,
          "projection_projects.workspace_root": 2,
          "provider-processes/*.json.stateDir": 1,
          "provider_session_runtime.resume_cursor_json.cwd": 1,
          "provider_session_runtime.runtime_payload_json.nested.cwd": 1,
          "settings.json.agentInstructionFiles[]": 1,
          "task_folders.project_root": 1,
          "task_folders.root": 1,
        });
        assert.deepEqual(Object.fromEntries(dry.mentionsLeft), {
          "orchestration_v2_projection_messages.payload_json.text": 1,
          "orchestration_v2_projection_provider_threads.payload_json.nativeMetadata.cursorStoreCwd": 1,
          "orchestration_v2_projection_turn_items.payload_json.command": 1,
          "projection_projects.tracked_folders_json[]": 1,
        });
        assert.isNull(dry.backupDir);
        assert.deepEqual(yield* readAll(databasePath), before);

        const real = yield* migration.migrate({
          databasePath,
          stateDir,
          moves: MOVES,
          dryRun: false,
          now: NOW,
        });
        assert.deepEqual(real.changed, dry.changed);
        const after = yield* readAll(databasePath);
        assert.deepEqual(after.roots, [
          `${NEW_BASE} []`,
          "/home/u/projects/code/tvshow []",
          `${NEW_CHECKOUT} ${JSON.stringify([`${OLD_CHECKOUT}-docs`])}`,
        ]);
        assert.equal(
          after.thread,
          `{"worktreePath": "${NEW_BASE}/worktrees/tv/t3-1", "branch": "t3/x", "seq": 12345678901234567890}`,
        );
        assert.equal(JSON.parse(after.runtime.cursor).cwd, `${NEW_BASE}/worktrees/tv/t3-1`);
        assert.equal(
          JSON.parse(JSON.parse(after.runtime.payload).nested).cwd,
          `${NEW_CHECKOUT}/sub`,
        );
        assert.equal(after.cursor, before.cursor);
        assert.deepEqual(after.message, before.message);
        assert.include(after.items[0]!, `"command":"cd ${OLD_CHECKOUT} && ls"`);
        assert.include(after.items[0]!, `"cwd":"${NEW_CHECKOUT}"`);
        assert.include(after.items[1]!, `${NEW_BASE}/worktrees/tv/t3-1/a.ts`);
        assert.include(after.items[1]!, `"${NEW_BASE}/worktrees/tv/t3-1/b.ts":1`);
        assert.deepEqual(after.taskFolder, {
          root: `${NEW_BASE}/scratch/x`,
          projectRoot: NEW_CHECKOUT,
        });
        const settings = yield* fs.readFileString(path.join(stateDir, "settings.json"));
        assert.equal(settings, settingsBefore.replace(OLD_CHECKOUT, NEW_CHECKOUT));
        assert.include(
          yield* fs.readFileString(path.join(stateDir, "provider-processes", "x.json")),
          `"${NEW_BASE}/userdata"`,
        );

        assert.equal(
          real.backupDir,
          path.join(stateDir, "backups", "migrate-paths-2026-12-10T12-00-00-000Z"),
        );
        assert.equal(
          yield* fs.readFileString(path.join(real.backupDir!, "settings.json")),
          settingsBefore,
        );
        assert.deepEqual(yield* readAll(path.join(real.backupDir!, "statev2.sqlite")), before);

        const again = yield* migration.migrate({
          databasePath,
          stateDir,
          moves: MOVES,
          dryRun: false,
          now: DateTime.makeUnsafe("2026-12-10T12:01:00.000Z"),
        });
        assert.equal(again.changed.size, 0);
        assert.deepEqual(yield* readAll(databasePath), after);
      }).pipe(Effect.scoped),
    );

    it.effect("refuses a run while another connection holds the database open", () =>
      Effect.gen(function* () {
        const migration = yield* PathMigration.PathMigration;
        const { stateDir, databasePath } = yield* makeFixture();
        const error = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`SELECT count(*) FROM projection_projects`;
          return yield* Effect.flip(
            migration.migrate({ databasePath, stateDir, moves: MOVES, dryRun: false, now: NOW }),
          );
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: databasePath })));
        assert.equal(error._tag, "DatabaseInUseError");
      }).pipe(Effect.scoped),
    );

    it.effect("refuses a move whose target lies inside another moved folder", () =>
      Effect.gen(function* () {
        const migration = yield* PathMigration.PathMigration;
        const { stateDir, databasePath } = yield* makeFixture();
        const nested = yield* Effect.flip(
          migration.migrate({
            databasePath,
            stateDir,
            moves: [{ from: OLD_BASE, to: `${OLD_BASE}/new` }],
            dryRun: true,
            now: NOW,
          }),
        );
        assert.equal(nested._tag, "PathMoveInvalidError");
      }).pipe(Effect.scoped),
    );

    const CODE = "/home/u/projects/code";
    const projectsDb = Effect.fn("projectsDb")(function* (
      projects: ReadonlyArray<readonly [id: string, title: string, root: string]>,
    ) {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-migrate-paths-" });
      const databasePath = path.join(stateDir, "statev2.sqlite");
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA journal_mode = WAL`;
        yield* sql`CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, title TEXT NOT NULL, workspace_root TEXT NOT NULL, deleted_at TEXT)`;
        yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, payload_json TEXT NOT NULL)`;
        for (const [id, title, root] of projects) {
          yield* sql`INSERT INTO projection_projects VALUES (${id}, ${title}, ${root}, NULL)`;
          yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES (${`t-${id}`}, ${JSON.stringify({ worktreePath: `${root}/.wt/t3-1` })})`;
        }
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: databasePath })));
      return { stateDir, databasePath };
    });
    const storedState = (databasePath: string) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return {
          roots: (yield* sql<{ readonly id: string; readonly root: string }>`
            SELECT project_id AS id, workspace_root AS root FROM projection_projects ORDER BY project_id
          `).map((row) => `${row.id} ${row.root}`),
          worktrees: (yield* sql<{ readonly payload: string }>`
            SELECT payload_json AS payload FROM orchestration_v2_projection_threads ORDER BY thread_id
          `).map((row) => (JSON.parse(row.payload) as { worktreePath: string }).worktreePath),
        };
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: databasePath, readonly: true })));

    it.effect("gives the folder of the project titled differently from the repo its own name", () =>
      Effect.gen(function* () {
        const migration = yield* PathMigration.PathMigration;
        const { stateDir, databasePath } = yield* projectsDb([
          ["02745696", "Repairipedia", `${CODE}/cardiag-t3-pilot`],
          ["99f79581", "cardiag", `${CODE}/cardiag`],
        ]);
        const moves = [{ from: `${CODE}/cardiag-t3-pilot`, to: `${CODE}/cardiag` }];
        const input = { databasePath, stateDir, moves, now: NOW };

        const dry = yield* migration.migrate({ ...input, dryRun: true });
        assert.deepEqual(dry.moves, [
          { from: `${CODE}/cardiag-t3-pilot`, to: `${CODE}/cardiag-repairipedia` },
        ]);
        assert.deepEqual(dry.renamed, [
          {
            from: `${CODE}/cardiag-t3-pilot`,
            to: `${CODE}/cardiag-repairipedia`,
            projectId: "02745696",
            title: "Repairipedia",
          },
        ]);
        assert.lengthOf(dry.collisions, 0);
        assert.equal(dry.changed.get("projection_projects.workspace_root"), 1);

        yield* migration.migrate({ ...input, dryRun: false });
        assert.deepEqual(yield* storedState(databasePath), {
          roots: [`02745696 ${CODE}/cardiag-repairipedia`, `99f79581 ${CODE}/cardiag`],
          worktrees: [`${CODE}/cardiag-repairipedia/.wt/t3-1`, `${CODE}/cardiag/.wt/t3-1`],
        });
        const again = yield* migration.migrate({ ...input, dryRun: false });
        assert.equal(again.changed.size, 0);
      }).pipe(Effect.scoped),
    );

    it.effect("makes a filesystem-safe lower-case name of an awkward title", () =>
      Effect.gen(function* () {
        const migration = yield* PathMigration.PathMigration;
        const { stateDir, databasePath } = yield* projectsDb([
          ["a", "Büro / Tools: 2nd!", `${CODE}/x-t3-pilot`],
          ["b", "x", `${CODE}/x`],
        ]);
        const dry = yield* migration.migrate({
          databasePath,
          stateDir,
          moves: [{ from: `${CODE}/x-t3-pilot`, to: `${CODE}/x` }],
          dryRun: true,
          now: NOW,
        });
        assert.equal(dry.moves[0]!.to, `${CODE}/x-buro-tools-2nd`);
        assert.equal(PathMigration.titleSlug("日本語"), "");
      }).pipe(Effect.scoped),
    );

    it.effect("stops and names every folder when the titles cannot decide", () =>
      Effect.gen(function* () {
        const migration = yield* PathMigration.PathMigration;
        const cases: ReadonlyArray<{
          readonly projects: ReadonlyArray<readonly [string, string, string]>;
          readonly moves: ReadonlyArray<PathMigration.PathMove>;
        }> = [
          {
            // both titles equal the repo name
            projects: [
              ["a", "cardiag", `${CODE}/cardiag-t3-pilot`],
              ["b", "Cardiag", `${CODE}/cardiag`],
            ],
            moves: [{ from: `${CODE}/cardiag-t3-pilot`, to: `${CODE}/cardiag` }],
          },
          {
            // neither title equals the repo name
            projects: [
              ["a", "One", `${CODE}/cardiag-t3-pilot`],
              ["b", "Two", `${CODE}/cardiag`],
            ],
            moves: [{ from: `${CODE}/cardiag-t3-pilot`, to: `${CODE}/cardiag` }],
          },
          {
            // the derived name is taken by a third project
            projects: [
              ["a", "Repairipedia", `${CODE}/cardiag-t3-pilot`],
              ["b", "cardiag", `${CODE}/cardiag`],
              ["c", "other", `${CODE}/cardiag-repairipedia`],
            ],
            moves: [{ from: `${CODE}/cardiag-t3-pilot`, to: `${CODE}/cardiag` }],
          },
          {
            // the folder to rename is not moved by a move of its own
            projects: [
              ["a", "Repairipedia", `${CODE}/cardiag`],
              ["b", "cardiag", `${CODE}/cardiag-t3-pilot`],
            ],
            moves: [{ from: `${CODE}/cardiag-t3-pilot`, to: `${CODE}/cardiag` }],
          },
        ];
        for (const { projects, moves } of cases) {
          const { stateDir, databasePath } = yield* projectsDb(projects);
          const before = yield* storedState(databasePath);
          const dry = yield* migration.migrate({
            databasePath,
            stateDir,
            moves,
            dryRun: true,
            now: NOW,
          });
          assert.lengthOf(dry.collisions, 1);
          const error = yield* Effect.flip(
            migration.migrate({ databasePath, stateDir, moves, dryRun: false, now: NOW }),
          );
          assert.equal(error._tag, "PathMoveCollisionError");
          assert.include(error.message, `${CODE}/cardiag-t3-pilot`);
          if (error._tag === "PathMoveCollisionError") {
            assert.isAbove(error.folders.length, 1);
          }
          assert.deepEqual(yield* storedState(databasePath), before);
        }
      }).pipe(Effect.scoped),
    );
    it.effect("repairs the git links of every moved checkout so prune keeps it", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const migration = yield* PathMigration.PathMigration;
        const base = yield* fs.makeTempDirectoryScoped({ prefix: "t3-migrate-paths-git-" });
        const repo = path.join(base, "repo");
        const from = path.join(base, "old");
        const to = path.join(base, "new");
        yield* runGit("init", "-q", repo);
        yield* runGit(
          "-C",
          repo,
          "-c",
          "user.email=t@t",
          "-c",
          "user.name=t",
          "-c",
          "commit.gpgsign=false",
          "commit",
          "-q",
          "--allow-empty",
          "-m",
          "init",
        );
        yield* runGit("-C", repo, "worktree", "add", "-q", path.join(from, "wt"), "-b", "t3/x");
        yield* fs.rename(from, to);
        const stateDir = path.join(base, "state");
        yield* fs.makeDirectory(stateDir);
        const databasePath = path.join(stateDir, "statev2.sqlite");
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, payload_json TEXT NOT NULL)`;
          yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES
            ('t1', ${JSON.stringify({ worktreePath: path.join(from, "wt") })}),
            ('t2', ${JSON.stringify({ worktreePath: path.join(from, "gone") })})`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: databasePath })));
        const moves = [{ from, to }];

        const dry = yield* migration.migrate({
          databasePath,
          stateDir,
          moves,
          dryRun: true,
          now: NOW,
        });
        assert.include(
          yield* fs.readFileString(path.join(repo, ".git", "worktrees", "wt", "gitdir")),
          from,
        );

        const result = yield* migration.migrate({
          databasePath,
          stateDir,
          moves,
          dryRun: false,
          now: NOW,
        });
        yield* runGit("-C", repo, "worktree", "prune");
        assert.include(
          yield* runGit("-C", repo, "worktree", "list", "--porcelain"),
          path.join(to, "wt"),
        );
        yield* runGit("-C", path.join(to, "wt"), "status");
        assert.deepEqual(
          dry.worktrees.map((entry) => [entry.path, entry.outcome]),
          [
            [path.join(to, "gone"), "missing"],
            [path.join(to, "wt"), "would repair"],
          ],
        );
        assert.deepEqual(
          result.worktrees.map((entry) => [entry.path, entry.outcome]),
          [
            [path.join(to, "gone"), "missing"],
            [path.join(to, "wt"), "repaired"],
          ],
        );
      }).pipe(Effect.scoped),
    );

    it.effect("repairs a worktree that stayed put when only its repository moved", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const migration = yield* PathMigration.PathMigration;
        const base = yield* fs.makeTempDirectoryScoped({ prefix: "t3-migrate-paths-git-" });
        const repo = path.join(base, "repo");
        const movedRepo = path.join(base, "moved-repo");
        const worktree = path.join(base, "wt");
        yield* runGit("init", "-q", repo);
        yield* runGit(
          "-C",
          repo,
          "-c",
          "user.email=t@t",
          "-c",
          "user.name=t",
          "-c",
          "commit.gpgsign=false",
          "commit",
          "-q",
          "--allow-empty",
          "-m",
          "init",
        );
        yield* runGit("-C", repo, "worktree", "add", "-q", worktree, "-b", "t3/x");
        yield* fs.rename(repo, movedRepo);
        const stateDir = path.join(base, "state");
        yield* fs.makeDirectory(stateDir);
        const databasePath = path.join(stateDir, "statev2.sqlite");
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, payload_json TEXT NOT NULL)`;
          yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES ('t1', ${JSON.stringify({ worktreePath: worktree })})`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: databasePath })));
        const moves = [{ from: repo, to: movedRepo }];

        const dry = yield* migration.migrate({
          databasePath,
          stateDir,
          moves,
          dryRun: true,
          now: NOW,
        });
        assert.include(yield* fs.readFileString(path.join(worktree, ".git")), repo);
        assert.deepEqual(
          dry.worktrees.map((entry) => [entry.path, entry.outcome]),
          [[worktree, "would repair"]],
        );

        const result = yield* migration.migrate({
          databasePath,
          stateDir,
          moves,
          dryRun: false,
          now: NOW,
        });
        assert.include(yield* fs.readFileString(path.join(worktree, ".git")), movedRepo);
        assert.deepEqual(
          result.worktrees.map((entry) => [entry.path, entry.outcome]),
          [[worktree, "repaired"]],
        );
        yield* runGit("-C", movedRepo, "worktree", "prune");
        yield* runGit("-C", worktree, "status");
      }).pipe(Effect.scoped),
    );
  },
);
