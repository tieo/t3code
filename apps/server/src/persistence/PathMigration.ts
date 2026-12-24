import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import * as ProcessRunner from "../processRunner.ts";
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
  {
    workspaceRoot: Schema.String,
    folders: Schema.Array(Schema.String),
    projectIds: Schema.Array(Schema.String),
    reason: Schema.String,
  },
) {
  override get message() {
    return `After the move, projects ${this.projectIds.join(", ")} (folders ${this.folders.join(", ")}) would all open ${this.workspaceRoot}: ${this.reason} Rename or remove one of them first; nothing was changed.`;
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

export interface PathMoveCollisionFields {
  readonly workspaceRoot: string;
  readonly folders: ReadonlyArray<string>;
  readonly projectIds: ReadonlyArray<string>;
  readonly reason: string;
}

export interface RenamedMove extends PathMove {
  readonly projectId: string;
  readonly title: string;
}

export interface PathMigrationResult {
  /** Values rewritten, by where they are stored: `table.column`, then the JSON keys inside it. */
  readonly changed: ReadonlyMap<string, number>;
  /** Values that still mention a moved folder inside other text, such as a transcript or command. */
  readonly mentionsLeft: ReadonlyMap<string, number>;
  /** Projects that would still share a workspace root after the collision rule. */
  readonly collisions: ReadonlyArray<PathMoveCollisionFields>;
  /** The folder moves after the collision rule: what to rename on disk, and what is stored. */
  readonly moves: ReadonlyArray<PathMove>;
  /** Moves whose target the collision rule changed, with the project that owns the folder. */
  readonly renamed: ReadonlyArray<RenamedMove>;
  readonly backupDir: string | null;
  /** Every moved checkout that is a git worktree, or whose folder is missing, by its new path. */
  readonly worktrees: ReadonlyArray<WorktreeRepair>;
}

/**
 * A moved git worktree after `git worktree repair`: git keeps the repository's link to a
 * worktree in `.git/worktrees/<name>/gitdir`, and `git worktree prune` deletes it once that
 * names a folder that is gone.
 */
export interface WorktreeRepair {
  readonly path: string;
  readonly outcome: "would repair" | "repaired" | "fine" | "missing" | "failed";
  /** Git's own words for a repair or a failure. */
  readonly detail: string | null;
}

// Transcript text quotes paths as the agent saw them; rewriting it would change what was said.
const TRANSCRIPT_KEYS = new Set(["text", "search_text"]);
// Names under which an agent filed its own store, not folders T3 opens: Cursor finds a moved
// thread's conversation by the folder it started in, and ACP flavors that pin cwd at session
// creation need the original path preserved so resume detects the move and starts fresh.
const STORE_KEYS = new Set(["cursorStoreCwd", "acpSessionCwd"]);
const SKIPPED_TABLES = new Set(["effect_sql_migrations"]);
// JSON files in the state directory that hold absolute paths.
const STATE_FILES = ["settings.json", "storage-cleanup-leftovers.json"];
const STATE_FILE_DIRS = ["provider-processes"];
const BATCH_ROWS = 500;

const isDomainError = Schema.is(
  Schema.Union([
    DatabaseInUseError,
    PathMoveCollisionError,
    PathMoveInvalidError,
    PathMigrationError,
  ]),
);

const trimSlash = (value: string) => (value.length > 1 ? value.replace(/\/+$/, "") : value);

/** Validates the moves and orders them longest first, so a nested folder wins over its parent. */
const normalizeMoves = Effect.fn("PathMigration.normalizeMoves")(function* (
  moves: ReadonlyArray<PathMove>,
) {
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
const movedPath = (moves: ReadonlyArray<PathMove>, value: string): string | undefined => {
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
const rewriteJsonText = (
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
const rewriteStoredText = (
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
  const select = keyColumns
    .map((column) => `${quote(column)} AS ${quote(`k_${column}`)}`)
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

interface ProjectRow {
  readonly projectId: string;
  readonly title: string;
  readonly workspaceRoot: string;
}

const readProjects = Effect.fn("PathMigration.readProjects")(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<ProjectRow>`
    SELECT project_id AS "projectId", title, workspace_root AS "workspaceRoot"
    FROM projection_projects WHERE deleted_at IS NULL
  `.pipe(Effect.orElseSucceed((): ReadonlyArray<ProjectRow> => []));
});

const tableColumns = Effect.fn("PathMigration.tableColumns")(function* (table: string) {
  const sql = yield* SqlClient.SqlClient;
  const info = yield* sql.unsafe<{ readonly name: string }>(`PRAGMA table_info(${quote(table)})`);
  return new Set(info.map((column) => column.name));
});

/** Every folder T3 stored as a checkout: project folders, thread worktrees, task folder repositories. */
const readCheckoutPaths = Effect.fn("PathMigration.readCheckoutPaths")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const paths: Array<string | null> = [];
  if ((yield* tableColumns("projection_projects")).has("workspace_root")) {
    const rows = yield* sql<{ readonly path: string | null }>`
      SELECT workspace_root AS path FROM projection_projects
    `;
    paths.push(...rows.map((row) => row.path));
  }
  if ((yield* tableColumns("orchestration_v2_projection_threads")).has("payload_json")) {
    const rows = yield* sql<{ readonly path: string | null }>`
      SELECT json_extract(payload_json, '$.worktreePath') AS path
      FROM orchestration_v2_projection_threads WHERE json_valid(payload_json)
    `;
    paths.push(...rows.map((row) => row.path));
  }
  const taskFolders = yield* tableColumns("task_folders");
  if (taskFolders.has("project_path")) {
    const rows = yield* sql<{ readonly path: string | null }>`
      SELECT project_path AS path FROM task_folders
    `;
    paths.push(...rows.map((row) => row.path));
  }
  if (taskFolders.has("repositories_json")) {
    const rows = yield* sql<{ readonly path: string | null }>`
      SELECT json_extract(repository.value, '$.worktreePath') AS path
      FROM task_folders, json_each(task_folders.repositories_json) AS repository
      WHERE json_valid(task_folders.repositories_json)
    `;
    paths.push(...rows.map((row) => row.path));
  }
  return paths.filter((value): value is string => typeof value === "string");
});

/** A lower-case, filesystem-safe name for a project title; empty when nothing usable is left. */
export const titleSlug = (title: string) =>
  title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

const sameMoves = (a: ReadonlyArray<PathMove>, b: ReadonlyArray<PathMove>) =>
  a.length === b.length && a.every((move, i) => move.from === b[i]!.from && move.to === b[i]!.to);

const baseName = (value: string) => value.slice(value.lastIndexOf("/") + 1);

/**
 * Two projects that would end up in one folder keep the plain name only for the one whose title
 * is the repository name; every other folder moves to `<repo>-<title slug>` instead. Where the
 * titles cannot decide, or the derived name is taken too, the group is returned as unresolved.
 * Only a folder moved by a move of its own can be renamed; an unmoved one stays put.
 */
const resolveCollisions = (
  moves: ReadonlyArray<PathMove>,
  projects: ReadonlyArray<ProjectRow>,
): {
  readonly moves: ReadonlyArray<PathMove>;
  readonly renamed: ReadonlyArray<RenamedMove>;
  readonly collisions: ReadonlyArray<PathMoveCollisionFields>;
} => {
  const finalRoot = (project: ProjectRow, current: ReadonlyArray<PathMove>) =>
    movedPath(current, project.workspaceRoot) ?? project.workspaceRoot;
  const groups = (current: ReadonlyArray<PathMove>) => {
    const byRoot = new Map<string, Array<ProjectRow>>();
    for (const project of projects) {
      const root = finalRoot(project, current);
      byRoot.set(root, [...(byRoot.get(root) ?? []), project]);
    }
    return [...byRoot].filter(([, group]) => group.length > 1);
  };
  const toCollision = (
    workspaceRoot: string,
    group: ReadonlyArray<ProjectRow>,
    reason: string,
  ): PathMoveCollisionFields => ({
    workspaceRoot,
    folders: group.map((project) => project.workspaceRoot),
    projectIds: group.map((project) => project.projectId),
    reason,
  });

  const next = moves.map((move) => ({ ...move }));
  const renamed: Array<RenamedMove> = [];
  const collisions: Array<PathMoveCollisionFields> = [];
  for (const [root, group] of groups(moves)) {
    // A group whose folders were already shared before the move is not this move's doing.
    if (!group.some((project) => movedPath(moves, project.workspaceRoot) !== undefined)) continue;
    const repo = titleSlug(baseName(root));
    const keepers = group.filter((project) => titleSlug(project.title) === repo);
    if (keepers.length !== 1) {
      collisions.push(
        toCollision(
          root,
          group,
          keepers.length === 0
            ? `no project title matches the folder name "${baseName(root)}".`
            : `several project titles match the folder name "${baseName(root)}".`,
        ),
      );
      continue;
    }
    const failed = group
      .filter((project) => project !== keepers[0])
      .flatMap((project) => {
        const slug = titleSlug(project.title);
        const index = next.findIndex((move) => move.from === project.workspaceRoot);
        if (slug === "") return [`project "${project.title}" has no usable name`];
        if (index < 0) return [`${project.workspaceRoot} is not moved by a move of its own`];
        next[index] = { from: next[index]!.from, to: `${root}-${slug}` };
        renamed.push({ ...next[index]!, projectId: project.projectId, title: project.title });
        return [];
      });
    if (failed.length > 0) {
      collisions.push(toCollision(root, group, `${failed.join("; ")}.`));
    }
  }
  if (collisions.length > 0) return { moves, renamed: [], collisions };
  // A derived name can be taken as well, by another project or by a second derived name.
  const remaining = groups(next)
    .filter(([, group]) =>
      group.some((project) => movedPath(next, project.workspaceRoot) !== undefined),
    )
    .map(([root, group]) =>
      toCollision(root, group, "the name derived from the project title is taken too."),
    );
  return remaining.length > 0
    ? { moves, renamed: [], collisions: remaining }
    : { moves: next, renamed, collisions: [] };
};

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
  const processes = yield* ProcessRunner.ProcessRunner;

  /**
   * The moved checkouts that hold a `.git` file, as a linked worktree does, or are gone. A
   * checkout that stayed put still counts when its repository moved: its `.git` file then
   * names an admin folder that is gone.
   */
  const movedWorktrees = Effect.fn("PathMigration.movedWorktrees")(function* (
    stored: ReadonlyArray<string>,
    moves: ReadonlyArray<PathMove>,
  ) {
    const found: Array<{ readonly path: string; readonly gitFile: string | null }> = [];
    const seen = new Set<string>();
    for (const value of stored) {
      const current = trimSlash(value);
      // A path already under a target is checked again, so a rerun finishes an interrupted one.
      const moved =
        movedPath(moves, current) ??
        (moves.some((move) => current === move.to || current.startsWith(`${move.to}/`))
          ? current
          : undefined);
      const candidate = moved ?? current;
      if (seen.has(candidate)) continue;
      if (moved !== undefined) seen.add(moved);
      const folder = yield* fs.stat(candidate).pipe(Effect.option);
      if (folder._tag === "None" || folder.value.type !== "Directory") {
        if (moved !== undefined) found.push({ path: moved, gitFile: null });
        continue;
      }
      const dotGit = yield* fs.stat(path.join(candidate, ".git")).pipe(Effect.option);
      if (dotGit._tag !== "Some" || dotGit.value.type !== "File") continue;
      const gitFile = path.join(candidate, ".git");
      if (moved !== undefined) {
        found.push({ path: moved, gitFile });
        continue;
      }
      const pointer = yield* fs.readFileString(gitFile).pipe(Effect.option);
      const adminDir =
        pointer._tag === "Some" ? /^gitdir:\s*(.+?)\s*$/m.exec(pointer.value)?.[1] : undefined;
      const movedAdminDir = adminDir === undefined ? undefined : movedPath(moves, adminDir);
      if (
        movedAdminDir !== undefined &&
        !(yield* fs.exists(adminDir!).pipe(Effect.orElseSucceed(() => false))) &&
        (yield* fs.exists(movedAdminDir).pipe(Effect.orElseSucceed(() => false)))
      ) {
        seen.add(candidate);
        found.push({ path: candidate, gitFile });
      }
    }
    return found.toSorted((a, b) => a.path.localeCompare(b.path));
  });

  const git = (args: ReadonlyArray<string>) =>
    processes.run({ command: "git", args }).pipe(
      Effect.map((output) => ({
        ok: output.code === 0,
        text: `${output.stderr}\n${output.stdout}`.trim(),
      })),
      Effect.catch((error) => Effect.succeed({ ok: false, text: error.message })),
    );

  /**
   * Runs `git worktree repair` for a moved worktree. Where the repository moved too, the
   * worktree's `.git` file names a folder that is gone, so the repair runs from the moved
   * repository and names the worktree instead.
   */
  const repairWorktree = Effect.fn("PathMigration.repairWorktree")(function* (
    worktree: string,
    gitFile: string,
    moves: ReadonlyArray<PathMove>,
  ) {
    const pointer = yield* fs.readFileString(gitFile).pipe(Effect.option);
    const adminDir =
      pointer._tag === "Some" ? /^gitdir:\s*(.+?)\s*$/m.exec(pointer.value)?.[1] : undefined;
    const movedAdminDir = adminDir === undefined ? undefined : movedPath(moves, adminDir);
    const repositoryMoved =
      adminDir !== undefined &&
      movedAdminDir !== undefined &&
      !(yield* fs.exists(adminDir).pipe(Effect.orElseSucceed(() => false))) &&
      (yield* fs.exists(movedAdminDir).pipe(Effect.orElseSucceed(() => false)));
    const commonDir =
      repositoryMoved && movedAdminDir !== undefined
        ? yield* fs.readFileString(path.join(movedAdminDir, "commondir")).pipe(
            Effect.map((relative) => path.resolve(movedAdminDir, relative.trim())),
            Effect.orElseSucceed(() => path.dirname(path.dirname(movedAdminDir))),
          )
        : undefined;
    const result =
      commonDir === undefined
        ? yield* git(["-C", worktree, "worktree", "repair"])
        : yield* git(["-C", commonDir, "worktree", "repair", worktree]);
    return {
      path: worktree,
      outcome: !result.ok ? "failed" : result.text === "" ? "fine" : "repaired",
      detail: result.text === "" ? null : result.text,
    } satisfies WorktreeRepair;
  });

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
    const requested = yield* normalizeMoves(input.moves);
    const tally: Tally = { changed: new Map(), mentionsLeft: new Map() };
    const fail = (stage: "read" | "backup" | "write", target: string) => (cause: unknown) =>
      new PathMigrationError({ stage, path: target, cause });

    const databaseExists = yield* fs
      .exists(input.databasePath)
      .pipe(Effect.mapError(fail("read", input.databasePath)));
    const toMigrationError = (stage: "read" | "write") => (cause: unknown) =>
      isDomainError(cause) ? cause : fail(stage, input.databasePath)(cause);
    const resolve = (moves: ReadonlyArray<PathMove>) =>
      Effect.zipWith(
        readProjects().pipe(
          Effect.flatMap((projects) => {
            const resolved = resolveCollisions(moves, projects);
            return normalizeMoves(resolved.moves).pipe(
              Effect.map((normalized) => ({ ...resolved, moves: normalized })),
            );
          }),
        ),
        readCheckoutPaths(),
        (resolved, checkouts) => ({ ...resolved, checkouts }),
      );
    const migrateTables = Effect.fn("PathMigration.migrateTables")(function* (
      moves: ReadonlyArray<PathMove>,
      write: boolean,
    ) {
      for (const plan of yield* planTables()) {
        yield* migrateTable(plan, moves, { write }, tally);
      }
    });
    const rewriteFiles = Effect.fn("PathMigration.rewriteFiles")(function* (
      moves: ReadonlyArray<PathMove>,
    ) {
      const files: Array<{ readonly path: string; readonly next: string | undefined }> = [];
      for (const file of yield* stateFiles(input.stateDir)) {
        const raw = yield* fs.readFileString(file).pipe(Effect.mapError(fail("read", file)));
        const name = path
          .relative(input.stateDir, file)
          .replace(/^provider-processes\/.*/, "provider-processes/*.json");
        files.push({ path: file, next: rewriteJsonText(moves, raw, name, tally) });
      }
      return files;
    });

    if (input.dryRun) {
      const resolution = databaseExists
        ? yield* Effect.gen(function* () {
            const resolved = yield* resolve(requested);
            const moves = resolved.collisions.length > 0 ? requested : resolved.moves;
            yield* migrateTables(moves, false);
            return { ...resolved, moves };
          }).pipe(
            Effect.provide(
              NodeSqliteClient.layer({ filename: input.databasePath, readonly: true }),
            ),
            Effect.mapError(toMigrationError("read")),
          )
        : { moves: requested, renamed: [], collisions: [], checkouts: [] };
      yield* rewriteFiles(resolution.moves);
      const worktrees = yield* movedWorktrees(resolution.checkouts, resolution.moves);
      return {
        changed: tally.changed,
        mentionsLeft: tally.mentionsLeft,
        collisions: resolution.collisions,
        moves: resolution.moves,
        renamed: resolution.renamed,
        backupDir: null,
        worktrees: worktrees.map((worktree) => ({
          path: worktree.path,
          outcome: worktree.gitFile === null ? "missing" : "would repair",
          detail: null,
        })),
      } satisfies PathMigrationResult;
    }

    const resolution = databaseExists
      ? yield* resolve(requested).pipe(
          Effect.provide(NodeSqliteClient.layer({ filename: input.databasePath, readonly: true })),
          Effect.mapError(toMigrationError("read")),
        )
      : { moves: requested, renamed: [], collisions: [], checkouts: [] };
    const [collision] = resolution.collisions;
    if (collision !== undefined) return yield* new PathMoveCollisionError(collision);
    const moves = resolution.moves;
    const files = yield* rewriteFiles(moves);

    const stamp = DateTime.formatIso(input.now).replace(/[:.]/g, "-");
    const backupDir = path.join(input.stateDir, "backups", `migrate-paths-${stamp}`);
    if (databaseExists) {
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* lockExclusively(input.databasePath);
        // The server is stopped, so the projects cannot have changed; checked, not assumed.
        const locked = yield* resolve(requested);
        if (!sameMoves(locked.moves, moves)) {
          return yield* fail("read", input.databasePath)("projects changed during the run");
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
        yield* sql.withTransaction(migrateTables(moves, true));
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
    // After the database: a worktree git cannot repair still has its stored path moved.
    const worktrees: Array<WorktreeRepair> = [];
    for (const worktree of yield* movedWorktrees(resolution.checkouts, moves)) {
      worktrees.push(
        worktree.gitFile === null
          ? { path: worktree.path, outcome: "missing", detail: null }
          : yield* repairWorktree(worktree.path, worktree.gitFile, moves),
      );
    }
    return {
      changed: tally.changed,
      mentionsLeft: tally.mentionsLeft,
      collisions: [],
      moves,
      renamed: resolution.renamed,
      backupDir,
      worktrees,
    } satisfies PathMigrationResult;
  });

  return PathMigration.of({ migrate });
});

export const layer = Layer.effect(PathMigration, make).pipe(Layer.provide(ProcessRunner.layer));
