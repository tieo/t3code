import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import { DatabaseInUseError, lockExclusively } from "./DatabaseMaintenance.ts";

/** One folder that moved: every stored path equal to `from` or below it now lives under `to`. */
export interface PathMove {
  readonly from: string;
  readonly to: string;
}

export class PathMoveInvalidError extends Schema.TaggedError<PathMoveInvalidError>()(
  "PathMoveInvalidError",
  { from: Schema.String, to: Schema.String, reason: Schema.String },
) {
  override get message() {
    return `Cannot move ${this.from} to ${this.to}: ${this.reason}`;
  }
}

export class PathMoveCollisionError extends Schema.TaggedError<PathMoveCollisionError>()(
  "PathMoveCollisionError",
  { workspaceRoot: Schema.String, projectIds: Schema.Array(Schema.String) },
) {
  override get message() {
    return `After the move, projects ${this.projectIds.join(", ")} would all open ${this.workspaceRoot}. Remove or archive all but one of them first.`;
  }
}

export class PathMigrationError extends Schema.TaggedError<PathMigrationError>()(
  "PathMigrationError",
  {
    stage: Schema.Literals(["read", "backup", "write"]),
    path: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message() {
    return `Moving stored paths failed while it tried to ${this.stage} ${this.path}.`;
  }
}

export interface PathMigrationResult {
  /** Values rewritten, by where they are stored: `table.column`, then the JSON keys inside it. */
  readonly changed: ReadonlyMap<string, number>;
  /** Values that still mention a moved folder inside other text, such as a transcript or command. */
  readonly mentionsLeft: ReadonlyMap<string, number>;
  /** Projects that would share a workspace root after the move. */
  readonly collisions: ReadonlyArray<{
    readonly workspaceRoot: string;
    readonly projectIds: ReadonlyArray<string>;
  }>;
  readonly backupDir: string | null;
}

// Transcript text quotes paths as the agent saw them; rewriting it would change what was said.
const TRANSCRIPT_KEYS = new Set(["text", "search_text"]);
// Names under which an agent filed its own store, not folders T3 opens: Cursor finds a moved
// thread's conversation by the folder it started in.
const STORE_KEYS = new Set(["cursorStoreCwd"]);
const SKIPPED_TABLES = new Set(["effect_sql_migrations"]);
// JSON files in the state directory that hold absolute paths.
const STATE_FILES = ["settings.json", "storage-cleanup-leftovers.json"];
const STATE_FILE_DIRS = ["provider-processes"];
const BATCH_ROWS = 500;

const isDomainError = Schema.is(
  Schema.Union([DatabaseInUseError, PathMoveCollisionError, PathMigrationError]),
);

const trimSlash = (value: string) => (value.length > 1 ? value.replace(/\/+$/, "") : value);

/** Validates the moves and orders them longest first, so a nested folder wins over its parent. */
export const normalizeMoves = (
  moves: ReadonlyArray<PathMove>,
): Effect.Effect<ReadonlyArray<PathMove>, PathMoveInvalidError> =>
  Effect.gen(function* () {
    const normalized = moves.map((move) => ({
      from: trimSlash(move.from),
      to: trimSlash(move.to),
    }));
    for (const move of normalized) {
      const fail = (reason: string) =>
        Effect.fail(new PathMoveInvalidError({ from: move.from, to: move.to, reason }));
      if (!move.from.startsWith("/") || !move.to.startsWith("/")) {
        return yield* fail("both paths must be absolute.");
      }
      if (move.from === "/") return yield* fail("the root folder cannot move.");
      // A target inside any moved folder would be moved again by a second run.
      for (const other of normalized) {
        if (move.to === other.from || move.to.startsWith(`${other.from}/`)) {
          return yield* fail(`the target lies inside ${other.from}, which also moves.`);
        }
      }
    }
    return normalized.toSorted((a, b) => b.from.length - a.from.length);
  });

/** The path `value` moved to, or undefined when it lies outside every moved folder. */
export const movedPath = (moves: ReadonlyArray<PathMove>, value: string): string | undefined => {
  for (const move of moves) {
    if (value === move.from) return move.to;
    if (value.startsWith(`${move.from}/`)) return move.to + value.slice(move.from.length);
  }
  return undefined;
};

const mentionsMove = (moves: ReadonlyArray<PathMove>, value: string) =>
  moves.some((move) => value.includes(move.from));

// Ids and paths used as object keys would give every map entry its own counter.
const keyLabel = (key: string) => (/\/|\d{4,}|^[0-9a-f-]{16,}$|:/i.test(key) ? "*" : key);

interface Tally {
  readonly changed: Map<string, number>;
  readonly mentionsLeft: Map<string, number>;
}

const bump = (map: Map<string, number>, label: string) => map.set(label, (map.get(label) ?? 0) + 1);

const isJsonText = (value: string) => /^\s*[[{]/.test(value);

/**
 * Rewrites the string literals of `raw` JSON that are moved paths, as keys or values, and leaves
 * every other byte as it was. Strings under transcript keys are kept; JSON nested in a string is
 * rewritten in turn. Returns undefined when `raw` is not JSON or nothing moved.
 */
export const rewriteJsonText = (
  moves: ReadonlyArray<PathMove>,
  raw: string,
  label: string,
  tally: Tally,
): string | undefined => {
  try {
    JSON.parse(raw);
  } catch {
    return undefined;
  }
  type Frame = { readonly array: boolean; key: string | undefined };
  const stack: Array<Frame> = [];
  const edits: Array<{ start: number; end: number; text: string }> = [];
  const labelOf = (frames: ReadonlyArray<Frame> = stack) =>
    [label, ...frames.map((frame) => (frame.array ? "[]" : keyLabel(frame.key ?? "")))]
      .join(".")
      .replace(/\.\[\]/g, "[]");
  let index = 0;
  while (index < raw.length) {
    const char = raw[index]!;
    if (char === "{" || char === "[") {
      stack.push({ array: char === "[", key: undefined });
      index += 1;
      continue;
    }
    if (char === "}" || char === "]") {
      stack.pop();
      index += 1;
      continue;
    }
    if (char !== '"') {
      index += 1;
      continue;
    }
    let end = index + 1;
    while (raw[end] !== '"') end += raw[end] === "\\" ? 2 : 1;
    end += 1;
    const literal = raw.slice(index, end);
    const top = stack.at(-1);
    const isKey = top !== undefined && !top.array && /^\s*:/.test(raw.slice(end, end + 32));
    const decoded = JSON.parse(literal) as string;
    if (isKey) {
      top.key = decoded;
      const moved = movedPath(moves, decoded);
      if (moved !== undefined) {
        edits.push({ start: index, end, text: JSON.stringify(moved) });
        bump(tally.changed, `${labelOf(stack.slice(0, -1))}.{key}`);
      }
      index = end;
      continue;
    }
    const key = top !== undefined && !top.array ? (top.key ?? "") : "";
    if (TRANSCRIPT_KEYS.has(key) || STORE_KEYS.has(key)) {
      if (mentionsMove(moves, decoded)) bump(tally.mentionsLeft, labelOf());
      index = end;
      continue;
    }
    const moved = movedPath(moves, decoded);
    if (moved !== undefined) {
      edits.push({ start: index, end, text: JSON.stringify(moved) });
      bump(tally.changed, labelOf());
    } else if (mentionsMove(moves, decoded)) {
      const nested = isJsonText(decoded)
        ? rewriteJsonText(moves, decoded, labelOf(), tally)
        : undefined;
      if (nested !== undefined) edits.push({ start: index, end, text: JSON.stringify(nested) });
      else if (!isJsonText(decoded)) bump(tally.mentionsLeft, labelOf());
    }
    index = end;
  }
  if (edits.length === 0) return undefined;
  let out = "";
  let from = 0;
  for (const edit of edits) {
    out += raw.slice(from, edit.start) + edit.text;
    from = edit.end;
  }
  return out + raw.slice(from);
};

/** The stored text with moved paths rewritten, or undefined when it stays as it is. */
export const rewriteStoredText = (
  moves: ReadonlyArray<PathMove>,
  value: string,
  label: string,
  tally: Tally,
): string | undefined => {
  const moved = movedPath(moves, value);
  if (moved !== undefined) {
    bump(tally.changed, label);
    return moved;
  }
  if (!mentionsMove(moves, value)) return undefined;
  const rewritten = isJsonText(value) ? rewriteJsonText(moves, value, label, tally) : undefined;
  if (rewritten === undefined && !isJsonText(value)) bump(tally.mentionsLeft, label);
  return rewritten;
};

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

interface TablePlan {
  readonly name: string;
  readonly columns: ReadonlyArray<string>;
  /** Primary key columns of a WITHOUT ROWID table; null addresses rows by rowid. */
  readonly key: ReadonlyArray<string> | null;
}

const planTables = Effect.fn("PathMigration.planTables")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql<{ readonly name: string; readonly sql: string | null }>`
    SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name
  `;
  const virtual = tables
    .filter((table) => /^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(table.sql ?? ""))
    .map((table) => table.name);
  const plans: Array<TablePlan> = [];
  for (const table of tables) {
    if (table.name.startsWith("sqlite_") || SKIPPED_TABLES.has(table.name)) continue;
    // Full-text index tables and their shadow tables hold search tokens, not paths.
    if (virtual.some((name) => table.name === name || table.name.startsWith(`${name}_`))) continue;
    const info = yield* sql.unsafe<{
      readonly name: string;
      readonly type: string;
      readonly pk: number;
    }>(`PRAGMA table_info(${quote(table.name)})`);
    const columns = info
      .filter((column) => column.type === "" || /TEXT|CHAR|CLOB/i.test(column.type))
      .map((column) => column.name)
      .filter((name) => !TRANSCRIPT_KEYS.has(name));
    if (columns.length === 0) continue;
    const withoutRowid = /\)\s*WITHOUT\s+ROWID\s*$/i.test(table.sql ?? "");
    const key = withoutRowid
      ? info
          .filter((column) => column.pk > 0)
          .toSorted((a, b) => a.pk - b.pk)
          .map((column) => column.name)
      : null;
    plans.push({ name: table.name, columns, key });
  }
  return plans;
});

type Row = Record<string, unknown>;

const migrateTable = Effect.fn("PathMigration.migrateTable")(function* (
  plan: TablePlan,
  moves: ReadonlyArray<PathMove>,
  options: { readonly write: boolean },
  tally: Tally,
) {
  const sql = yield* SqlClient.SqlClient;
  const matches = plan.columns
    .flatMap((column) => moves.map(() => `instr(${quote(column)}, ?) > 0`))
    .join(" OR ");
  const matchParams = plan.columns.flatMap(() => moves.map((move) => move.from));
  const keyColumns = plan.key ?? ["rowid"];
  const select = [...keyColumns.map((column) => `${quote(column)} AS ${quote(`k_${column}`)}`)]
    .concat(plan.columns.map(quote))
    .join(", ");
  // Untraced: one span per row would swamp the table's own span.
  const applyRow = Effect.fnUntraced(function* (row: Row) {
    const updates: Array<[string, string]> = [];
    for (const column of plan.columns) {
      const value = row[column];
      if (typeof value !== "string") continue;
      const next = rewriteStoredText(moves, value, `${plan.name}.${column}`, tally);
      if (next !== undefined && next !== value) updates.push([column, next]);
    }
    if (updates.length === 0 || !options.write) return;
    yield* sql.unsafe(
      `UPDATE ${quote(plan.name)} SET ${updates.map(([column]) => `${quote(column)} = ?`).join(", ")} WHERE ${keyColumns.map((column) => `${quote(column)} = ?`).join(" AND ")}`,
      [...updates.map(([, value]) => value), ...keyColumns.map((column) => row[`k_${column}`])],
    );
  });
  if (plan.key !== null) {
    // WITHOUT ROWID tables here are small lookup tables, read in one go.
    const rows = yield* sql.unsafe<Row>(
      `SELECT ${select} FROM ${quote(plan.name)} WHERE ${matches}`,
      matchParams,
    );
    for (const row of rows) yield* applyRow(row);
    return;
  }
  let after = Number.MIN_SAFE_INTEGER;
  for (;;) {
    const rows = yield* sql.unsafe<Row>(
      `SELECT ${select} FROM ${quote(plan.name)} WHERE rowid > ? AND (${matches}) ORDER BY rowid LIMIT ${BATCH_ROWS}`,
      [after, ...matchParams],
    );
    for (const row of rows) yield* applyRow(row);
    if (rows.length < BATCH_ROWS) return;
    after = Number(rows.at(-1)!["k_rowid"]);
  }
});

const findCollisions = Effect.fn("PathMigration.findCollisions")(function* (
  moves: ReadonlyArray<PathMove>,
) {
  const sql = yield* SqlClient.SqlClient;
  const projects = yield* sql<{ readonly projectId: string; readonly workspaceRoot: string }>`
    SELECT project_id AS "projectId", workspace_root AS "workspaceRoot"
    FROM projection_projects WHERE deleted_at IS NULL
  `.pipe(Effect.orElseSucceed(() => []));
  const byRoot = new Map<string, { ids: Array<string>; moved: boolean }>();
  for (const project of projects) {
    const moved = movedPath(moves, project.workspaceRoot);
    const root = moved ?? project.workspaceRoot;
    const entry = byRoot.get(root) ?? { ids: [], moved: false };
    entry.ids.push(project.projectId);
    entry.moved ||= moved !== undefined;
    byRoot.set(root, entry);
  }
  return [...byRoot]
    .filter(([, entry]) => entry.moved && entry.ids.length > 1)
    .map(([workspaceRoot, entry]) => ({ workspaceRoot, projectIds: entry.ids }));
});

export class PathMigration extends Context.Service<
  PathMigration,
  {
    /**
     * Rewrites every absolute path T3 stored under a moved folder: the database and the JSON
     * files of the state directory. A real run needs the server stopped, backs up what it
     * changes into `<stateDir>/backups/`, and rewrites the database in one transaction.
     */
    readonly migrate: (input: {
      readonly databasePath: string;
      readonly stateDir: string;
      readonly moves: ReadonlyArray<PathMove>;
      readonly dryRun: boolean;
      readonly now: DateTime.Utc;
    }) => Effect.Effect<
      PathMigrationResult,
      PathMoveInvalidError | PathMoveCollisionError | PathMigrationError | DatabaseInUseError
    >;
  }
>()("t3/persistence/PathMigration") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const stateFiles = Effect.fn("PathMigration.stateFiles")(function* (stateDir: string) {
    const files = STATE_FILES.map((name) => path.join(stateDir, name));
    for (const dir of STATE_FILE_DIRS) {
      const entries = yield* fs
        .readDirectory(path.join(stateDir, dir))
        .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
      files.push(
        ...entries
          .filter((name) => name.endsWith(".json"))
          .map((name) => path.join(stateDir, dir, name)),
      );
    }
    const present: Array<string> = [];
    for (const file of files) {
      if (yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false))) present.push(file);
    }
    return present;
  });

  const migrate = Effect.fn("PathMigration.migrate")(function* (input: {
    readonly databasePath: string;
    readonly stateDir: string;
    readonly moves: ReadonlyArray<PathMove>;
    readonly dryRun: boolean;
    readonly now: DateTime.Utc;
  }) {
    const moves = yield* normalizeMoves(input.moves);
    const tally: Tally = { changed: new Map(), mentionsLeft: new Map() };
    const fail = (stage: "read" | "backup" | "write", target: string) => (cause: unknown) =>
      new PathMigrationError({ stage, path: target, cause });

    const files: Array<{ readonly path: string; readonly next: string | undefined }> = [];
    for (const file of yield* stateFiles(input.stateDir)) {
      const raw = yield* fs.readFileString(file).pipe(Effect.mapError(fail("read", file)));
      const name = path
        .relative(input.stateDir, file)
        .replace(/^provider-processes\/.*/, "provider-processes/*.json");
      files.push({ path: file, next: rewriteJsonText(moves, raw, name, tally) });
    }

    const databaseExists = yield* fs
      .exists(input.databasePath)
      .pipe(Effect.mapError(fail("read", input.databasePath)));
    const toMigrationError = (stage: "read" | "write") => (cause: unknown) =>
      isDomainError(cause) ? cause : fail(stage, input.databasePath)(cause);
    const migrateTables = Effect.fn("PathMigration.migrateTables")(function* (write: boolean) {
      for (const plan of yield* planTables()) {
        yield* migrateTable(plan, moves, { write }, tally);
      }
    });

    if (input.dryRun) {
      const collisions = databaseExists
        ? yield* findCollisions(moves).pipe(
            Effect.tap(() => migrateTables(false)),
            Effect.provide(
              NodeSqliteClient.layer({ filename: input.databasePath, readonly: true }),
            ),
            Effect.mapError(toMigrationError("read")),
          )
        : [];
      return {
        changed: tally.changed,
        mentionsLeft: tally.mentionsLeft,
        collisions,
        backupDir: null,
      } satisfies PathMigrationResult;
    }

    const stamp = DateTime.formatIso(input.now).replace(/[:.]/g, "-");
    const backupDir = path.join(input.stateDir, "backups", `migrate-paths-${stamp}`);
    if (databaseExists) {
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* lockExclusively(input.databasePath);
        const [collision] = yield* findCollisions(moves);
        if (collision !== undefined) {
          return yield* new PathMoveCollisionError({
            workspaceRoot: collision.workspaceRoot,
            projectIds: collision.projectIds,
          });
        }
        // With the lock held and the log folded in, the file alone is the whole database.
        const [checkpoint] = yield* sql<{ readonly busy: number }>`PRAGMA wal_checkpoint(TRUNCATE)`;
        if (checkpoint !== undefined && checkpoint.busy !== 0) {
          return yield* fail("backup", input.databasePath)("write-ahead log busy");
        }
        yield* fs
          .makeDirectory(backupDir, { recursive: true })
          .pipe(
            Effect.andThen(
              fs.copyFile(
                input.databasePath,
                path.join(backupDir, path.basename(input.databasePath)),
              ),
            ),
            Effect.mapError(fail("backup", backupDir)),
          );
        yield* sql.withTransaction(migrateTables(true));
      }).pipe(
        Effect.provide(NodeSqliteClient.layer({ filename: input.databasePath })),
        Effect.mapError(toMigrationError("write")),
      );
    }

    for (const file of files) {
      if (file.next === undefined) continue;
      const kept = path.join(backupDir, path.relative(input.stateDir, file.path));
      const temporary = `${file.path}.migrate-paths`;
      yield* fs
        .makeDirectory(path.dirname(kept), { recursive: true })
        .pipe(
          Effect.andThen(fs.copyFile(file.path, kept)),
          Effect.mapError(fail("backup", file.path)),
        );
      yield* fs
        .writeFileString(temporary, file.next)
        .pipe(
          Effect.andThen(fs.rename(temporary, file.path)),
          Effect.mapError(fail("write", file.path)),
        );
    }
    return {
      changed: tally.changed,
      mentionsLeft: tally.mentionsLeft,
      collisions: [],
      backupDir,
    } satisfies PathMigrationResult;
  });

  return PathMigration.of({ migrate });
});

export const layer = Layer.effect(PathMigration, make);
