import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";

import * as PathMigration from "../persistence/PathMigration.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";
import { lockServerHome } from "./doctor.ts";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";

class MigratePathsUsageError extends Schema.TaggedError<MigratePathsUsageError>()(
  "MigratePathsUsageError",
  { from: Schema.Number, to: Schema.Number },
) {
  override readonly [Runtime.errorReported] = false;
  override get message() {
    return `Give each --from its --to: got ${this.from} --from and ${this.to} --to.`;
  }
}

class MigratePathsRepairError extends Schema.TaggedError<MigratePathsRepairError>()(
  "MigratePathsRepairError",
  { failed: Schema.Number },
) {
  override readonly [Runtime.errorReported] = false;
  override get message() {
    return `Git could not repair ${this.failed} moved worktree${this.failed === 1 ? "" : "s"}; the stored paths are migrated. Run git worktree repair in each before git worktree prune.`;
  }
}

const printCounts = Effect.fn("migratePaths.printCounts")(function* (
  title: string,
  counts: ReadonlyMap<string, number>,
) {
  yield* Console.log(`${title}:`);
  if (counts.size === 0) {
    yield* Console.log("  none");
    return;
  }
  const width = Math.max(...[...counts.values()].map((count) => String(count).length));
  for (const [label, count] of [...counts].toSorted(([a], [b]) => a.localeCompare(b))) {
    yield* Console.log(`  ${String(count).padStart(width)}  ${label}`);
  }
});

export const migratePathsCommand = Command.make("migrate-paths", {
  ...projectLocationFlags,
  from: Flag.String("from").pipe(
    Flag.withDescription("A folder that moved. Repeat with --to for more folders."),
    Flag.atLeast(1),
  ),
  to: Flag.String("to").pipe(
    Flag.withDescription("Where the --from folder at the same position moved to."),
    Flag.atLeast(1),
  ),
  dryRun: Flag.Boolean("dry-run").pipe(
    Flag.withDescription("Count what would change without changing anything."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Rewrite the folder paths T3 Code stored (projects, worktrees, sessions, settings) after folders moved on disk, then run git worktree repair in each moved worktree. Needs the server stopped; backs up the database and settings first.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      if (flags.from.length !== flags.to.length) {
        return yield* new MigratePathsUsageError({
          from: flags.from.length,
          to: flags.to.length,
        });
      }
      const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel, {
        quietLogs: true,
        prepareDirectories: false,
      });
      const migration = yield* PathMigration.PathMigration;
      const input = {
        databasePath: config.dbPath,
        stateDir: config.stateDir,
        moves: flags.from.map((from, index) => ({ from, to: flags.to[index]! })),
        dryRun: flags.dryRun,
        now: yield* DateTime.now,
      };
      const result = flags.dryRun
        ? yield* migration.migrate(input)
        : yield* lockServerHome(config).pipe(
            Effect.andThen(migration.migrate(input)),
            Effect.scoped,
          );
      yield* printCounts(flags.dryRun ? "Would rewrite" : "Rewrote", result.changed);
      yield* printCounts("Left as written (transcripts, commands, prose)", result.mentionsLeft);
      yield* Console.log("Folder moves to match on disk:");
      for (const move of result.moves.toSorted((a, b) => a.from.localeCompare(b.from))) {
        const renamed = result.renamed.find((entry) => entry.from === move.from);
        yield* Console.log(
          `  ${move.from} -> ${move.to}${renamed === undefined ? "" : `  (renamed: project "${renamed.title}" shares the plain name with another folder)`}`,
        );
      }
      for (const collision of result.collisions) {
        yield* Console.log(
          `Cannot decide: projects ${collision.projectIds.join(", ")} (folders ${collision.folders.join(", ")}) would all open ${collision.workspaceRoot}: ${collision.reason} A real run stops until one is renamed or removed.`,
        );
      }
      yield* Console.log("Git worktrees moved:");
      if (result.worktrees.length === 0) yield* Console.log("  none");
      for (const worktree of result.worktrees) {
        yield* Console.log(`  ${worktree.outcome.padEnd(12)}  ${worktree.path}`);
        if (worktree.outcome === "failed" && worktree.detail !== null) {
          for (const line of worktree.detail.split("\n"))
            yield* Console.log(`                ${line}`);
        }
      }
      yield* Console.log(
        result.backupDir === null
          ? "Dry run: nothing changed."
          : `Backup of everything changed: ${result.backupDir}`,
      );
      const failed = result.worktrees.filter((worktree) => worktree.outcome === "failed").length;
      if (failed > 0) return yield* new MigratePathsRepairError({ failed });
    }).pipe(Effect.provide(PathMigration.layer)),
  ),
);
