// provider-specific: the memory tab lists Claude's on-disk memory files (CLAUDE.md and .claude/rules) only
import * as SecureRandom from "effect/crypto/SecureRandom";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Hashes file bytes synchronously; Effect has no sha256 API.
import * as NodeCrypto from "node:crypto";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";
import {
  MEMORY_FILE_MAX_BYTES,
  MEMORY_FOLDER_MAX_FILES,
  MemoryFileConflictError,
  MemoryFileError,
  type MemoryFileEntry,
  type MemoryFileText,
  type MemoryGroup,
  type MemoryScope,
} from "@t3tools/contracts/sessionEditorTabs";

const locks = new Map<string, { semaphore: Semaphore.Semaphore; users: number }>();

/** One writer at a time per path, across every memory service instance. */
export const withEffectPathLock = <A, E, R>(key: string, body: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const lock = locks.get(key) ?? { semaphore: Semaphore.makeUnsafe(1), users: 0 };
      lock.users++;
      locks.set(key, lock);
      return lock;
    }),
    (lock) => lock.semaphore.withPermit(body),
    (lock) =>
      Effect.sync(() => {
        if (--lock.users === 0) locks.delete(key);
      }),
  );

const MEMORY_INDEX_NAME = "MEMORY.md";
const MEMORY_NAME = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,100}\.md$/;

/** Everything the memory files of one thread are found by; the service resolves it per thread. */
export interface MemoryContext {
  readonly memoryDir: string | null;
  readonly globalDir: string | null;
  readonly rules: ReadonlyArray<{
    readonly id: string;
    readonly path: string;
    readonly location: string;
  }>;
  /** Copies live outside every folder an agent reads, so a rules folder never loads them. */
  readonly copiesDir: string;
  /** Absolute paths this thread's agent changed. */
  readonly writtenPaths: ReadonlySet<string>;
}

export function memoryFileId(
  ctx: MemoryContext | null,
  path: Pick<Path.Path, "basename" | "dirname">,
  file: string,
) {
  if (!ctx) return null;
  const name = path.basename(file);
  if (MEMORY_NAME.test(name)) {
    const dir = path.dirname(file);
    if (dir === ctx.memoryDir) return "project/" + name;
    if (dir === ctx.globalDir) return "global/" + name;
  }
  return ctx.rules.find((rule) => rule.path === file)?.id ?? null;
}

interface Resolved {
  readonly id: string;
  readonly scope: MemoryScope;
  readonly name: string;
  readonly path: string;
  readonly dir: string;
  readonly isIndex: boolean;
}

const sha = (bytes: Uint8Array | string) =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");
const flat = (id: string) => id.replace(/[^A-Za-z0-9._-]/g, "_");
const io = (id: string | undefined) => (cause: unknown) =>
  new MemoryFileError({
    reason: "io",
    ...(id === undefined ? {} : { fileId: id }),
    detail: cause instanceof Error ? cause.message : String(cause),
  });

const resolve = Effect.fn("MemoryFiles.resolve")(function* (
  ctx: MemoryContext,
  path: Path.Path,
  id: string,
) {
  const slash = id.indexOf("/");
  const scope = id.slice(0, slash);
  const name = id.slice(slash + 1);
  if (scope === "rules") {
    const rule = ctx.rules.find((entry) => entry.id === id);
    if (rule === undefined)
      return yield* new MemoryFileError({ reason: "unknown-file", fileId: id });
    return {
      id,
      scope: "rules",
      name: rule.location,
      path: rule.path,
      dir: path.dirname(rule.path),
      isIndex: false,
    } satisfies Resolved;
  }
  const dir = scope === "project" ? ctx.memoryDir : scope === "global" ? ctx.globalDir : null;
  if (dir === null || (scope !== "project" && scope !== "global")) {
    return yield* new MemoryFileError({ reason: "unknown-file", fileId: id });
  }
  if (!MEMORY_NAME.test(name)) {
    return yield* new MemoryFileError({ reason: "invalid-name", fileId: id });
  }
  return {
    id,
    scope,
    name,
    path: path.join(dir, name),
    dir,
    isIndex: name === MEMORY_INDEX_NAME,
  } satisfies Resolved;
});

const readIfExists = (fs: FileSystem.FileSystem, filePath: string, id: string) =>
  fs.readFile(filePath).pipe(
    Effect.asSome,
    Effect.catchTags({
      PlatformError: (error) =>
        error.reason._tag === "NotFound"
          ? Effect.succeed(Option.none<Uint8Array>())
          : Effect.fail(io(id)(error)),
    }),
  );

const textOf = (resolved: Resolved, bytes: Uint8Array): MemoryFileText => ({
  id: resolved.id,
  path: resolved.path,
  text: new TextDecoder().decode(bytes),
  revision: sha(bytes),
  bytes: bytes.length,
  readOnly: false,
});

export const makeMemoryFiles = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const listDir = Effect.fn("MemoryFiles.listDir")(function* (
    ctx: MemoryContext,
    scope: "project" | "global",
    dir: string | null,
  ) {
    if (dir === null)
      return { scope, folder: null, files: [], truncated: false } satisfies MemoryGroup;
    const names = yield* fs
      .readDirectory(dir)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    const markdown = names.filter((name) => MEMORY_NAME.test(name)).toSorted();
    const shown = markdown.slice(0, MEMORY_FOLDER_MAX_FILES);
    const files = yield* Effect.forEach(
      shown,
      (name) =>
        fs.stat(path.join(dir, name)).pipe(
          Effect.map((info): MemoryFileEntry => ({
            id: `${scope}/${name}`,
            scope,
            name,
            bytes: Number(info.size),
            modifiedAt: Option.match(info.mtime, {
              onNone: () => null,
              onSome: (date) => date.toISOString() as MemoryFileEntry["modifiedAt"],
            }),
            writtenByThread: ctx.writtenPaths.has(path.join(dir, name)),
          })),
          Effect.option,
        ),
      { concurrency: 16 },
    );
    return {
      scope,
      folder: dir,
      files: files.flatMap((file) => (Option.isSome(file) ? [file.value] : [])),
      truncated: markdown.length > shown.length,
    } satisfies MemoryGroup;
  });

  const list = Effect.fn("MemoryFiles.list")(function* (ctx: MemoryContext) {
    const project = yield* listDir(ctx, "project", ctx.memoryDir);
    const global = yield* listDir(ctx, "global", ctx.globalDir);
    const rules = yield* Effect.forEach(ctx.rules, (rule) =>
      fs.stat(rule.path).pipe(
        Effect.map((info): MemoryFileEntry => ({
          id: rule.id,
          scope: "rules",
          name: path.basename(rule.path),
          location: rule.location,
          bytes: Number(info.size),
          modifiedAt: Option.match(info.mtime, {
            onNone: () => null,
            onSome: (date) => date.toISOString() as MemoryFileEntry["modifiedAt"],
          }),
          writtenByThread: ctx.writtenPaths.has(rule.path),
        })),
        Effect.option,
      ),
    );
    return [
      project,
      global,
      {
        scope: "rules",
        folder: null,
        files: rules.flatMap((file) => (Option.isSome(file) ? [file.value] : [])),
        truncated: false,
      } satisfies MemoryGroup,
    ];
  });

  const read = Effect.fn("MemoryFiles.read")(function* (ctx: MemoryContext, id: string) {
    const resolved = yield* resolve(ctx, path, id);
    const bytes = yield* readIfExists(fs, resolved.path, id);
    if (Option.isNone(bytes))
      return yield* new MemoryFileError({ reason: "unknown-file", fileId: id });
    if (bytes.value.length > MEMORY_FILE_MAX_BYTES) {
      return yield* new MemoryFileError({
        reason: "too-large",
        fileId: id,
        detail: `${bytes.value.length} bytes`,
      });
    }
    return textOf(resolved, bytes.value);
  });

  /** Copies the bytes to the copies folder before anything is written over them. */
  const makeCopy = Effect.fn("MemoryFiles.makeCopy")(function* (
    ctx: MemoryContext,
    id: string,
    bytes: Uint8Array,
  ) {
    const copyId = `${yield* Clock.currentTimeMillis}-${SecureRandom.uuidV4Unsafe().slice(0, 8)}__${flat(id)}`;
    yield* fs.makeDirectory(ctx.copiesDir, { recursive: true }).pipe(Effect.mapError(io(id)));
    yield* fs.writeFile(path.join(ctx.copiesDir, copyId), bytes).pipe(Effect.mapError(io(id)));
    return { id: copyId, bytes: bytes.length };
  });

  /** Folders a written file may resolve into: the thread's memory folders and its rules' folders. */
  const allowedRoots = (ctx: MemoryContext) =>
    Effect.forEach(
      [
        ...(ctx.memoryDir === null ? [] : [ctx.memoryDir]),
        ...(ctx.globalDir === null ? [] : [ctx.globalDir]),
        ...ctx.rules.map((rule) => path.dirname(rule.path)),
      ],
      (dir) => fs.realPath(dir).pipe(Effect.orElseSucceed(() => dir)),
    );

  /**
   * Writes beside the target and renames over it, after a second check of the revision. A link is
   * followed to the file it points at, which keeps the link; one writer per file at a time.
   */
  const writeAt = (
    ctx: MemoryContext,
    resolved: Resolved,
    text: string,
    expectedRevision: string | null,
  ) =>
    withEffectPathLock(
      resolved.path,
      Effect.gen(function* () {
        yield* fs
          .makeDirectory(resolved.dir, { recursive: true })
          .pipe(Effect.mapError(io(resolved.id)));
        const target = yield* fs
          .realPath(resolved.path)
          .pipe(Effect.orElseSucceed(() => resolved.path));
        if (target !== resolved.path) {
          const roots = yield* allowedRoots(ctx);
          if (!roots.some((root) => target === root || target.startsWith(`${root}${path.sep}`))) {
            return yield* new MemoryFileError({
              reason: "io",
              fileId: resolved.id,
              detail: `The file is a link to ${target}, outside the memory and rules folders.`,
            });
          }
        }
        const temp = `${target}.t3tmp.${SecureRandom.uuidV4Unsafe()}`;
        const mode = yield* fs.stat(target).pipe(
          Effect.map((info) => info.mode & 0o7777),
          Effect.orElseSucceed(() => null),
        );
        const cleanUp = fs.remove(temp, { force: true }).pipe(Effect.ignore);
        yield* Effect.gen(function* () {
          yield* fs.writeFileString(temp, text).pipe(Effect.mapError(io(resolved.id)));
          if (mode !== null) yield* fs.chmod(temp, mode).pipe(Effect.mapError(io(resolved.id)));
          const now = yield* readIfExists(fs, target, resolved.id);
          const nowRevision = Option.isSome(now) ? sha(now.value) : null;
          if (nowRevision !== expectedRevision) {
            return yield* new MemoryFileConflictError({
              fileId: resolved.id,
              current: Option.isSome(now) ? textOf(resolved, now.value) : null,
              attempted: text,
            });
          }
          yield* fs.rename(temp, target).pipe(Effect.mapError(io(resolved.id)));
        }).pipe(Effect.onError(() => cleanUp));
      }),
    );

  const indexLineFor = (name: string, text: string) => {
    const description = /^description:\s*(.+)$/m.exec(text)?.[1]?.trim();
    const title = /^name:\s*(.+)$/m.exec(text)?.[1]?.trim() ?? name.replace(/\.md$/, "");
    return `- [${title}](${name})${description === undefined ? "" : `: ${description}`}`;
  };

  /** MEMORY.md follows an add (line appended) and a delete (lines naming the file removed). */
  const followIndex = Effect.fn("MemoryFiles.followIndex")(function* (
    ctx: MemoryContext,
    resolved: Resolved,
    change: { readonly add: string } | { readonly remove: true },
  ) {
    if (resolved.scope === "rules" || resolved.isIndex) return false;
    const indexPath = path.join(resolved.dir, MEMORY_INDEX_NAME);
    return yield* withEffectPathLock(
      "index:" + indexPath,
      Effect.gen(function* () {
        const current = yield* readIfExists(fs, indexPath, resolved.id);
        const before = Option.isSome(current) ? new TextDecoder().decode(current.value) : "";
        const kept = before
          .split("\n")
          .filter((line) => !line.includes(`](${resolved.name})`))
          .join("\n");
        const after =
          "add" in change
            ? `${kept.replace(/\n*$/, "")}${kept.trim() === "" ? "" : "\n"}${indexLineFor(resolved.name, change.add)}\n`
            : kept;
        if (after === before) return false;
        if (Option.isSome(current))
          yield* makeCopy(ctx, `${resolved.scope}/${MEMORY_INDEX_NAME}`, current.value);
        const index = yield* resolve(ctx, path, resolved.scope + "/" + MEMORY_INDEX_NAME);
        yield* writeAt(ctx, index, after, Option.isSome(current) ? sha(current.value) : null);
        return true;
      }),
    );
  });

  const save = Effect.fn("MemoryFiles.save")(function* (
    ctx: MemoryContext,
    id: string,
    text: string,
    revision: string | null,
  ) {
    const resolved = yield* resolve(ctx, path, id);
    const size = new TextEncoder().encode(text).length;
    if (size > MEMORY_FILE_MAX_BYTES) {
      return yield* new MemoryFileError({
        reason: "too-large",
        fileId: id,
        detail: `${size} bytes`,
      });
    }
    const current = yield* readIfExists(fs, resolved.path, id);
    if (revision === null) {
      if (resolved.scope === "rules")
        return yield* new MemoryFileError({ reason: "unknown-file", fileId: id });
      if (Option.isSome(current))
        return yield* new MemoryFileError({ reason: "already-exists", fileId: id });
      yield* writeAt(ctx, resolved, text, null);
      const indexUpdated = yield* followIndex(ctx, resolved, { add: text });
      return { file: yield* read(ctx, id), copy: null, indexUpdated };
    }
    if (Option.isNone(current) || sha(current.value) !== revision) {
      return yield* new MemoryFileConflictError({
        fileId: id,
        current: Option.isSome(current) ? textOf(resolved, current.value) : null,
        attempted: text,
      });
    }
    const copy = yield* makeCopy(ctx, id, current.value);
    yield* writeAt(ctx, resolved, text, revision);
    return { file: yield* read(ctx, id), copy, indexUpdated: false };
  });

  const remove = Effect.fn("MemoryFiles.remove")(function* (
    ctx: MemoryContext,
    id: string,
    revision: string,
  ) {
    const resolved = yield* resolve(ctx, path, id);
    if (resolved.scope === "rules" || resolved.isIndex) {
      return yield* new MemoryFileError({ reason: "read-only", fileId: id });
    }
    const current = yield* readIfExists(fs, resolved.path, id);
    if (Option.isNone(current) || sha(current.value) !== revision) {
      return yield* new MemoryFileConflictError({
        fileId: id,
        current: Option.isSome(current) ? textOf(resolved, current.value) : null,
        attempted: "",
      });
    }
    const copy = yield* makeCopy(ctx, id, current.value);
    yield* withEffectPathLock(
      resolved.path,
      Effect.gen(function* () {
        const latest = yield* readIfExists(fs, resolved.path, id);
        if (Option.isNone(latest) || sha(latest.value) !== revision)
          return yield* new MemoryFileConflictError({
            fileId: id,
            current: Option.isSome(latest) ? textOf(resolved, latest.value) : null,
            attempted: "",
          });
        yield* fs.remove(resolved.path).pipe(Effect.mapError(io(id)));
      }),
    );
    const indexUpdated = yield* followIndex(ctx, resolved, { remove: true });
    return { copy, indexUpdated };
  });

  /** Put back: the current file is copied first, so a put back can itself be put back. */
  const restore = Effect.fn("MemoryFiles.restore")(function* (
    ctx: MemoryContext,
    id: string,
    copyId: string,
    expectedRevision?: string | null,
  ) {
    const resolved = yield* resolve(ctx, path, id);
    if (copyId.includes("/") || !copyId.endsWith(`__${flat(id)}`)) {
      return yield* new MemoryFileError({ reason: "unknown-file", fileId: id, detail: "copy" });
    }
    const saved = yield* readIfExists(fs, path.join(ctx.copiesDir, copyId), id);
    if (Option.isNone(saved))
      return yield* new MemoryFileError({ reason: "unknown-file", fileId: id, detail: "copy" });
    const current = yield* readIfExists(fs, resolved.path, id);
    if (
      expectedRevision !== undefined &&
      (Option.isSome(current) ? sha(current.value) : null) !== expectedRevision
    )
      return yield* new MemoryFileConflictError({
        fileId: id,
        current: Option.isSome(current) ? textOf(resolved, current.value) : null,
        attempted: new TextDecoder().decode(saved.value),
      });
    if (Option.isSome(current)) yield* makeCopy(ctx, id, current.value);
    yield* writeAt(
      ctx,
      resolved,
      new TextDecoder().decode(saved.value),
      Option.isSome(current) ? sha(current.value) : null,
    );
    if (Option.isNone(current)) {
      yield* followIndex(ctx, resolved, { add: new TextDecoder().decode(saved.value) });
    }
    return { file: yield* read(ctx, id) };
  });

  return { list, read, save, remove, restore };
});

/** Rules a Claude agent reads beside memory: its config home and the project folder's own. */
export const discoverRules = Effect.fn("MemoryFiles.discoverRules")(function* (input: {
  readonly configHome: string;
  readonly cwd: string | null;
  readonly homeDisplay: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const found: Array<{ id: string; path: string; location: string }> = [];
  const add = Effect.fnUntraced(function* (key: string, filePath: string, location: string) {
    if (yield* fs.exists(filePath).pipe(Effect.orElseSucceed(() => false))) {
      found.push({ id: `rules/${key}`, path: filePath, location });
    }
  });
  const addFolder = Effect.fnUntraced(function* (key: string, dir: string, location: string) {
    const names = yield* fs
      .readDirectory(dir)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    for (const name of names.filter((entry) => entry.endsWith(".md")).toSorted()) {
      yield* add(`${key}/${name}`, path.join(dir, name), `${location}/${name}`);
    }
  });
  yield* add(
    "home:CLAUDE.md",
    path.join(input.configHome, "CLAUDE.md"),
    `${input.homeDisplay}/CLAUDE.md`,
  );
  yield* addFolder(
    "home:rules",
    path.join(input.configHome, "rules"),
    `${input.homeDisplay}/rules`,
  );
  if (input.cwd !== null) {
    yield* add("project:CLAUDE.md", path.join(input.cwd, "CLAUDE.md"), "CLAUDE.md");
    yield* add("project:AGENTS.md", path.join(input.cwd, "AGENTS.md"), "AGENTS.md");
    yield* addFolder("project:rules", path.join(input.cwd, ".claude", "rules"), ".claude/rules");
  }
  return found;
});
