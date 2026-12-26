import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { runMigrations } from "../persistence/Migrations.ts";
import * as DateTime from "effect/DateTime";
import { inspectWrite, planRecovery, makeFileRecovery } from "./FileRecovery.ts";
import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { makeMemoryFiles, type MemoryContext } from "./MemoryFiles.ts";
import { CommandId } from "@t3tools/contracts/baseSchemas";
import { SessionEditorError } from "@t3tools/contracts/sessionEditor";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped();
  const memoryDir = path.join(root, "memory");
  yield* fs.makeDirectory(memoryDir, { recursive: true });
  yield* fs.writeFileString(path.join(memoryDir, "MEMORY.md"), "- [a](a.md): about a\n");
  yield* fs.writeFileString(path.join(memoryDir, "a.md"), "alpha");
  const ctx: MemoryContext = {
    memoryDir,
    globalDir: null,
    rules: [],
    copiesDir: path.join(root, "copies"),
    writtenPaths: new Set([path.join(memoryDir, "a.md")]),
  };
  return { fs, path, ctx, memoryDir, files: yield* makeMemoryFiles };
});

it.effect("save copies the old text first, then writes at the revision read", () =>
  Effect.gen(function* () {
    const { fs, path, ctx, memoryDir, files } = yield* setup;
    const read = yield* files.read(ctx, "project/a.md");
    const saved = yield* files.save(ctx, "project/a.md", "beta", read.revision);
    expect(yield* fs.readFileString(path.join(memoryDir, "a.md"))).toBe("beta");
    expect(saved.copy).not.toBeNull();
    expect(yield* fs.readFileString(path.join(ctx.copiesDir, saved.copy!.id))).toBe("alpha");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("save refuses a stale revision with both versions and writes nothing", () =>
  Effect.gen(function* () {
    const { fs, path, ctx, memoryDir, files } = yield* setup;
    const read = yield* files.read(ctx, "project/a.md");
    yield* fs.writeFileString(path.join(memoryDir, "a.md"), "agent wrote this");
    const error = yield* files.save(ctx, "project/a.md", "mine", read.revision).pipe(Effect.flip);
    expect(error._tag).toBe("MemoryFileConflictError");
    if (error._tag === "MemoryFileConflictError") {
      expect(error.current?.text).toBe("agent wrote this");
      expect(error.attempted).toBe("mine");
    }
    expect(yield* fs.readFileString(path.join(memoryDir, "a.md"))).toBe("agent wrote this");
    expect(yield* fs.exists(ctx.copiesDir)).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("put back restores the copy and copies the current file first", () =>
  Effect.gen(function* () {
    const { fs, path, ctx, memoryDir, files } = yield* setup;
    const read = yield* files.read(ctx, "project/a.md");
    const saved = yield* files.save(ctx, "project/a.md", "beta", read.revision);
    yield* files.restore(ctx, "project/a.md", saved.copy!.id);
    expect(yield* fs.readFileString(path.join(memoryDir, "a.md"))).toBe("alpha");
    const copies = yield* fs.readDirectory(ctx.copiesDir);
    expect(copies.length).toBe(2);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("add appends an index line and delete removes it", () =>
  Effect.gen(function* () {
    const { fs, path, ctx, memoryDir, files } = yield* setup;
    const added = yield* files.save(
      ctx,
      "project/b.md",
      "---\nname: Bee\ndescription: about b\n---\nbody",
      null,
    );
    expect(added.indexUpdated).toBe(true);
    const index = path.join(memoryDir, "MEMORY.md");
    expect(yield* fs.readFileString(index)).toContain("- [Bee](b.md): about b");
    expect(yield* fs.readFileString(index)).toContain("(a.md)");
    const deleted = yield* files.remove(ctx, "project/b.md", added.file.revision);
    expect(deleted.indexUpdated).toBe(true);
    expect(yield* fs.readFileString(index)).not.toContain("b.md");
    expect(yield* fs.exists(path.join(memoryDir, "b.md"))).toBe(false);
    const back = yield* files.restore(ctx, "project/b.md", deleted.copy.id);
    expect(back.file.text).toContain("body");
    expect(yield* fs.readFileString(index)).toContain("(b.md)");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "lists with size, writer mark and the 204 file limit; refuses bad names and oversize",
  () =>
    Effect.gen(function* () {
      const { fs, path, ctx, memoryDir, files } = yield* setup;
      for (let i = 0; i < 210; i += 1)
        yield* fs.writeFileString(path.join(memoryDir, `n${i}.md`), "x");
      const [project] = yield* files.list(ctx);
      expect(project!.files.length).toBe(204);
      expect(project!.truncated).toBe(true);
      expect(project!.files.find((file) => file.name === "a.md")?.writtenByThread).toBe(true);
      const bad = yield* files.save(ctx, "project/../x.md", "x", null).pipe(Effect.flip);
      expect(bad._tag === "MemoryFileError" && bad.reason).toBe("invalid-name");
      const big = yield* files
        .save(ctx, "project/big.md", "x".repeat(53 * 1024), null)
        .pipe(Effect.flip);
      expect(big._tag === "MemoryFileError" && big.reason).toBe("too-large");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("save writes through a symlink to its target, keeps the link and the file mode", () =>
  Effect.gen(function* () {
    const { fs, path, ctx, memoryDir, files } = yield* setup;
    const target = path.join(memoryDir, "real.md");
    yield* fs.writeFileString(target, "alpha");
    yield* fs.chmod(target, 0o600);
    const link = path.join(memoryDir, "linked.md");
    yield* fs.symlink(target, link);
    const read = yield* files.read(ctx, "project/linked.md");
    yield* files.save(ctx, "project/linked.md", "beta", read.revision);
    expect(yield* fs.readLink(link)).toBe(target);
    expect(yield* fs.readFileString(target)).toBe("beta");
    expect((yield* fs.stat(target)).mode & 0o777).toBe(0o600);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("save refuses a symlink that resolves outside the memory and rules folders", () =>
  Effect.gen(function* () {
    const { fs, path, ctx, memoryDir, files } = yield* setup;
    const outside = yield* fs.makeTempDirectoryScoped();
    const target = path.join(outside, "elsewhere.md");
    yield* fs.writeFileString(target, "alpha");
    yield* fs.symlink(target, path.join(memoryDir, "out.md"));
    const read = yield* files.read(ctx, "project/out.md");
    const error = yield* files.save(ctx, "project/out.md", "beta", read.revision).pipe(Effect.flip);
    expect(error._tag === "MemoryFileError" && error.reason).toBe("io");
    expect(yield* fs.readFileString(target)).toBe("alpha");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("undo leaves a newer memory save from another client intact", () =>
  Effect.gen(function* () {
    const { ctx, files } = yield* setup;
    const id = "project/a.md";
    const initial = yield* files.read(ctx, id);
    const saved = yield* files.save(ctx, id, "beta", initial.revision);
    yield* files.save(ctx, id, "gamma", saved.file.revision);
    const attempted = yield* files
      .restore(ctx, id, saved.copy!.id, saved.file.revision)
      .pipe(Effect.result);
    expect(attempted._tag).toBe("Failure");
    expect((yield* files.read(ctx, id)).text).toBe("gamma");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("only reverses a selected, verified update and compensates a failed record", () =>
  Effect.gen(function* () {
    const { fs, path, ctx, memoryDir } = yield* setup;
    const file = path.join(memoryDir, "a.md");
    const roots = {
      workspace: undefined,
      memory: ctx,
      latest: new Map([[file, { itemId: "operation", index: 0, at: "2100-01-01T00:00:00Z" }]]),
      stateDir: ctx.copiesDir,
      home: path.dirname(memoryDir),
    };
    yield* fs.writeFileString(file, "alpha\n");
    const item = {
      id: "operation",
      type: "file_change",
      threadId: "thread",
      status: "completed",
      fileName: file,
      completedAt: DateTime.makeUnsafe("2100-01-01T00:00:00Z"),
      diffStr: "@@ -1 +1 @@\n-before\n+alpha\n",
    } as unknown as OrchestrationV2TurnItem;
    const inspect = () => Effect.promise(() => inspectWrite(roots, item, 0));
    const proof = roots.latest.get(file)!;
    roots.latest.set(file, { ...proof, itemId: "another-write" });
    expect((yield* inspect()).preview).toEqual({ _tag: "unavailable", reason: "changed" });
    roots.latest.set(file, proof);
    const { preview } = yield* inspect();
    if (preview._tag !== "ready") throw new Error("Missing reverse patch");
    const choices = [{ itemId: item.id, index: 0, proof: preview.proof }];
    const plan = (deleted: string[]) => planRecovery(roots, [item], deleted, choices);
    expect((yield* Effect.flip(plan([]))).reason).toBe("conflict");
    const changes = yield* plan([item.id]);
    const backup = path.join(path.dirname(memoryDir), "save");
    yield* runMigrations();
    const restart = makeFileRecovery(path.dirname(memoryDir), () => {
      throw new Error("Unexpected recovery failure");
    });
    const withRecoveredFiles = yield* restart;
    const record = Effect.gen(function* () {
      expect(yield* fs.readFileString(file).pipe(Effect.orDie)).toBe("before\n");
      return yield* new SessionEditorError({ reason: "failed", detail: "Record interrupted" });
    }).pipe(Effect.provideService(FileSystem.FileSystem, fs));
    expect(
      (yield* Effect.flip(withRecoveredFiles(changes, backup, CommandId.make("edit"), record)))
        .detail,
    ).toBe("Record interrupted");
    expect(yield* fs.readFileString(file)).toBe("alpha\n");
    // Preserve the journal at the crash boundary after rename and before the event.
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TRIGGER interrupt BEFORE DELETE ON session_editor_pending_files BEGIN SELECT RAISE(IGNORE); END`;
    const again = (yield* inspect()).preview;
    if (again._tag !== "ready") throw new Error("Missing reverse patch");
    const fresh = yield* planRecovery(
      roots,
      [item],
      [item.id],
      [{ ...choices[0]!, proof: again.proof }],
    );
    yield* withRecoveredFiles(
      fresh,
      backup + ".restart",
      CommandId.make("interrupted"),
      Effect.void,
    );
    yield* sql`DROP TRIGGER interrupt`;
    expect(yield* fs.readFileString(file)).toBe("before\n");
    yield* restart;
    expect(yield* fs.readFileString(file)).toBe("alpha\n");
    expect(yield* sql`SELECT 1 FROM session_editor_pending_files`).toHaveLength(0);
    yield* fs.writeFileString(file, "elsewhere\nalpha\n");
    expect((yield* inspect()).preview).toEqual({ _tag: "unavailable", reason: "changed" });
    expect((yield* Effect.flip(plan([item.id]))).reason).toBe("conflict");
    expect(yield* fs.readFileString(file)).toBe("elsewhere\nalpha\n");
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.merge(NodeSqliteClient.layer({ filename: ":memory:" }), NodeServices.layer),
    ),
  ),
);
