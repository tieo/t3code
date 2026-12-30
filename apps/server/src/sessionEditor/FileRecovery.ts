// oxlint-disable effecttsgo/node-builtin-import -- Shares the transcript transaction's exclusive temporary files and fsync.
import { parsePatch, reversePatch, formatPatch } from "diff";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { stageFile, revisionOf } from "./atomicReplace.ts";
import { memoryFileId, withEffectPathLock } from "./MemoryFiles.ts";
import type { SessionEditorTabs } from "./SessionEditorTabs.ts";
import {
  SessionEditorError,
  type SessionFileReview,
  type SessionEditorApplyInput,
} from "@t3tools/contracts/sessionEditor";
import type { CommandId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";

export type ResolveRoots = SessionEditorTabs["fileRoots"];
type Roots = Effect.Success<ReturnType<ResolveRoots>>;
type FileItem = Extract<OrchestrationV2TurnItem, { type: "file_change" }>;
type Choice = NonNullable<SessionEditorApplyInput["restoreFiles"]>[number];
type Change = { path: string; current: string; previous: string; proof: string; version: string };
const isEditorError = Schema.is(SessionEditorError);
const backupSchema = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      path: Schema.String,
      current: Schema.String,
      previous: Schema.String,
      proof: Schema.String,
      version: Schema.String,
    }),
  ),
);
const stagedSchema = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      temporary: Schema.String,
      identity: Schema.String,
    }),
  ),
);
const limit = 512 * 1024;
const hash = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");
const inside = (parent: string, target: string) => {
  const relative = NodePath.relative(parent, target);
  return (
    !!relative &&
    !NodePath.isAbsolute(relative) &&
    !relative.split(NodePath.sep).some((part) => part === ".." || part.toLowerCase() === ".git")
  );
};
const conflict = () =>
  new SessionEditorError({
    reason: "conflict",
    detail: "A file changed or its previous version cannot be verified.",
  });

async function read(file: string) {
  const stat = await NodeFSP.lstat(file, { bigint: true });
  if (
    !stat.isFile() ||
    stat.nlink !== 1n ||
    stat.size > limit ||
    (await NodeFSP.realpath(file)) !== file
  )
    return null;
  const handle = await NodeFSP.open(file, "r");
  try {
    const info = await handle.stat({ bigint: true });
    if (info.ino !== stat.ino || info.dev !== stat.dev || info.ctimeNs !== stat.ctimeNs)
      return null;
    const bytes = Buffer.alloc(Number(info.size) + 1);
    const { bytesRead } = await handle.read(bytes);
    if (bytesRead !== Number(info.size) || bytes.subarray(0, bytesRead).includes(0)) return null;
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes.subarray(0, bytesRead),
    );
    const version = [info.dev, info.ino, info.ctimeNs, info.mtimeNs, hash(text)].join(":");
    return { text, version, identity: identityOf(info), mtime: Number(info.mtimeMs) };
  } finally {
    await handle.close();
  }
}

function patchFor(item: FileItem, index: number, name: string) {
  if (!item.diffStr || Buffer.byteLength(item.diffStr) > limit) return null;
  const changes = item.changes?.length ? item.changes : undefined;
  const change = changes?.[index];
  if (
    (change && (change.operation !== "update" || change.oldPath)) ||
    (changes && !change) ||
    (!changes && index !== 0)
  )
    return null;
  const patches = parsePatch(item.diffStr);
  const patch = patches[index];
  if (
    patches.length !== (changes?.length ?? 1) ||
    !patch ||
    !patch.hunks.length ||
    (patch.oldFileName && patch.oldFileName !== name && patch.oldFileName !== "a/" + name) ||
    (patch.newFileName && patch.newFileName !== name && patch.newFileName !== "b/" + name)
  )
    return null;
  return reversePatch(patch);
}

// A normal patch application may relocate hunks to similar lines. A reversal may
// touch only the exact postimage at the offsets recorded by this operation.
function reverseWrite(patch: NonNullable<ReturnType<typeof patchFor>>, name: string, text: string) {
  const source = text.split("\n");
  const result: string[] = [];
  let cursor = 0;
  for (const hunk of patch.hunks) {
    if (hunk.oldStart <= cursor || hunk.oldStart > source.length || !hunk.oldLines) return null;
    while (cursor < hunk.oldStart - 1) result.push(source[cursor++]!);
    if (result.length !== hunk.newStart - 1 && hunk.newLines > 0) return null;
    for (const line of hunk.lines) {
      if (!/^[ +-]/.test(line)) return null;
      if (line[0] !== "+" && source[cursor++] !== line.slice(1)) return null;
      if (line[0] !== "-") result.push(line.slice(1));
    }
  }
  const previous = result.concat(source.slice(cursor)).join("\n");
  if (previous === text || Buffer.byteLength(previous) > limit) return null;
  const diff = formatPatch({ ...patch, oldFileName: name, newFileName: name });
  if (Buffer.byteLength(diff) > 64 * 1024 || diff.split("\n", 1501).length > 1500) return null;
  return { previous, diff };
}

export async function inspectWrite(
  roots: Roots,
  item: OrchestrationV2TurnItem,
  index: number,
): Promise<{ preview: SessionFileReview; change?: Change }> {
  const unavailable = (reason: "missing" | "changed" | "outside") =>
    ({ preview: { _tag: "unavailable", reason } }) as const;
  if (
    item.type !== "file_change" ||
    item.status !== "completed" ||
    item.toolNonExecutionKind ||
    !item.completedAt ||
    !item.diffStr
  )
    return unavailable("missing");
  const name = item.changes?.[index]?.path ?? item.fileName;
  if (!NodePath.isAbsolute(name) && !roots.workspace) return unavailable("outside");
  const file = NodePath.resolve(roots.workspace ?? "", name);
  const latest = roots.latest.get(file);
  if (!latest || !latest.itemId) return unavailable("missing");
  if (latest.itemId !== item.id || latest.index !== index) return unavailable("changed");
  const memory = memoryFileId(roots.memory, NodePath, file) !== null;
  if (
    (!memory &&
      (!roots.workspace ||
        roots.workspace === roots.home ||
        NodePath.dirname(roots.workspace) === roots.workspace ||
        !inside(roots.workspace, file))) ||
    inside(roots.stateDir, file)
  )
    return unavailable("outside");
  try {
    const patch = patchFor(item, index, name);
    if (!patch) return unavailable("missing");
    const current = await read(file);
    if (!current) return unavailable("missing");
    if (current.mtime > DateTime.toEpochMillis(item.completedAt)) return unavailable("changed");
    const reversed = reverseWrite(patch, name, current.text);
    if (!reversed) return unavailable("changed");
    const proof = hash(
      JSON.stringify([item.threadId, item.id, index, file, current.version, reversed.previous]),
    );
    return {
      preview: { _tag: "ready", memory, proof, diff: reversed.diff },
      change: {
        path: file,
        current: current.text,
        previous: reversed.previous,
        proof,
        version: current.version,
      },
    };
  } catch {
    // Missing files, binary data and malformed provider patches provide no reversible version.
    return unavailable("missing");
  }
}

export const planRecovery = Effect.fn("SessionEditor.planRecovery")(function* (
  roots: Roots,
  items: readonly OrchestrationV2TurnItem[],
  deleted: readonly string[],
  choices: readonly Choice[],
) {
  const byId = new Map<string, OrchestrationV2TurnItem>(items.map((item) => [item.id, item]));
  const removed = new Set(deleted);
  const changes = new Map<string, Change>();
  for (const choice of choices) {
    const item = byId.get(choice.itemId);
    if (!item || !removed.has(item.id)) return yield* conflict();
    const { change } = yield* Effect.promise(() => inspectWrite(roots, item, choice.index));
    if (!change || change.proof !== choice.proof || changes.has(change.path))
      return yield* conflict();
    changes.set(change.path, change);
  }
  return [...changes.values()].sort((a, b) => (a.path < b.path ? -1 : 1));
});

// Rename changes ctime. The staged inode and its modification time survive it,
// distinguishing our replacement from a later writer that reused the same bytes.
function identityOf(stat: { dev: bigint; ino: bigint; mtimeNs: bigint }) {
  return [stat.dev, stat.ino, stat.mtimeNs].join(":");
}

async function stage(change: Change, rollbackIdentity?: string) {
  const file = change.path;
  const check = async () => {
    const current = await read(file);
    if (
      !current ||
      (rollbackIdentity === undefined
        ? current.version !== change.version || current.text !== change.current
        : current.identity !== rollbackIdentity || current.text !== change.previous)
    )
      throw conflict();
  };
  const expectedRevision = revisionOf(await NodeFSP.stat(file));
  await check();
  const staged = await stageFile({
    path: file,
    expectedRevision,
    write: (temp) =>
      NodeFSP.writeFile(temp, rollbackIdentity === undefined ? change.previous : change.current, {
        flag: "wx",
        mode: 0o600,
      }),
  });
  try {
    const identity = identityOf(await NodeFSP.lstat(staged.temporary, { bigint: true }));
    return {
      ...staged,
      identity,
      publish: async () => {
        await check();
        if (identityOf(await NodeFSP.lstat(staged.temporary, { bigint: true })) !== identity)
          throw conflict();
        await staged.commit();
      },
    };
  } catch (cause) {
    await staged.discard();
    throw cause;
  }
}

type Pending = {
  command_id: string;
  owner_pid: number;
  backup_path: string;
  backup_hash: string;
  staged_json: string;
};

const interrupted = () =>
  new SessionEditorError({
    reason: "failed",
    detail:
      "File recovery was interrupted. Original files are saved alongside the conversation backup.",
  });

function missing(cause: unknown) {
  if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return null;
  throw cause;
}

function ownerAlive(pid: number) {
  if (pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    return !(cause instanceof Error && "code" in cause && cause.code === "ESRCH");
  }
}

const encodeBackup = Schema.encodeSync(backupSchema);
const encodeStaged = Schema.encodeSync(stagedSchema);

async function compensate(row: Pending, stateDir: string) {
  if (
    !inside(stateDir, row.backup_path) ||
    (await NodeFSP.realpath(row.backup_path)) !== row.backup_path
  )
    throw interrupted();
  const bytes = await NodeFSP.readFile(row.backup_path, "utf8");
  if (hash(bytes) !== row.backup_hash) throw interrupted();
  const changes = Schema.decodeSync(backupSchema)(bytes);
  const staged = Schema.decodeSync(stagedSchema)(row.staged_json);
  if (changes.length !== staged.length) throw interrupted();
  let failed = false;
  let superseded = false;
  for (let index = changes.length - 1; index >= 0; index--) {
    const change = changes[index]!;
    const entry = staged[index]!;
    try {
      const current = await read(change.path).catch(missing);
      const temp = await NodeFSP.lstat(entry.temporary, { bigint: true }).catch(missing);
      if (current?.identity === entry.identity && current.text === change.previous) {
        const undo = await stage(change, entry.identity);
        try {
          await undo.publish();
        } finally {
          await undo.discard();
        }
      } else if (!temp && current?.text !== change.current) {
        superseded = true;
      }
      if (
        temp &&
        entry.temporary.startsWith(change.path + ".editor-tmp.") &&
        identityOf(temp) === entry.identity
      )
        await NodeFSP.unlink(entry.temporary);
    } catch {
      failed = true;
    }
  }
  if (failed) throw interrupted();
  return superseded;
}

export const makeFileRecovery = Effect.fn("SessionEditor.makeFileRecovery")(function* (
  stateDir: string,
  report: () => void,
) {
  const sql = yield* SqlClient.SqlClient;
  const forget = (id: string) =>
    sql`DELETE FROM session_editor_pending_files WHERE command_id = ${id}`;
  // The event and projection commit in one SQLite transaction. Neither the
  // existence of a History copy nor a failed RPC tells us which side won.
  const reconcile = Effect.fn("SessionEditor.reconcile")(function* (row: Pending) {
    const [event] = yield* sql`
      SELECT 1 FROM orchestration_events INDEXED BY idx_orch_events_command_id
      WHERE command_id = ${row.command_id} AND event_type = 'transcript.edited' LIMIT 1
    `;
    const superseded =
      !event &&
      (yield* Effect.tryPromise({ try: () => compensate(row, stateDir), catch: interrupted }));
    yield* forget(row.command_id);
    if (superseded) return yield* interrupted();
  });
  const pending = yield* sql<Pending>`SELECT * FROM session_editor_pending_files`.pipe(
    Effect.orDie,
  );
  for (const row of pending) {
    if (ownerAlive(row.owner_pid)) continue;
    yield* reconcile(row).pipe(Effect.catch(() => Effect.sync(report)));
  }

  return function withRecoveredFiles<A>(
    changes: readonly Change[],
    backup: string,
    commandId: CommandId,
    record: Effect.Effect<A, SessionEditorError>,
  ) {
    const commit = Effect.gen(function* () {
      const staged: Array<Awaited<ReturnType<typeof stage>>> = [];
      const prepare = Effect.tryPromise({
        try: async () => {
          const bytes = encodeBackup(changes);
          await NodeFSP.writeFile(backup, bytes, { flag: "wx", mode: 0o600, flush: true });
          const files = [];
          for (const change of changes) {
            const file = await stage(change);
            staged.push(file);
            files.push({
              temporary: file.temporary,
              identity: file.identity,
            });
          }
          return {
            command_id: commandId,
            owner_pid: process.pid,
            backup_path: backup,
            backup_hash: hash(bytes),
            staged_json: encodeStaged(files),
          };
        },
        catch: (cause) => (isEditorError(cause) ? cause : interrupted()),
      });
      const write = Effect.gen(function* () {
        const row = yield* prepare;
        yield* sql`INSERT INTO session_editor_pending_files ${sql.insert(row)}`.pipe(
          Effect.mapError(interrupted),
        );
        const publish = Effect.tryPromise({
          try: async () => {
            for (const file of staged) await file.publish();
          },
          catch: (cause) => (isEditorError(cause) ? cause : interrupted()),
        });
        const result = yield* Effect.andThen(publish, record).pipe(
          Effect.catchCause((cause) =>
            Effect.andThen(
              reconcile(row).pipe(Effect.mapError(interrupted)),
              Effect.failCause(cause),
            ),
          ),
        );
        yield* forget(commandId).pipe(Effect.catch(() => Effect.sync(report)));
        return result;
      });
      return yield* write.pipe(
        Effect.ensuring(
          Effect.promise(async () => {
            for (const file of staged) await file.discard().catch(report);
          }),
        ),
      );
    });
    return changes.reduceRight(
      (body, change) => withEffectPathLock(change.path, body),
      Effect.uninterruptible(commit),
    );
  };
});
