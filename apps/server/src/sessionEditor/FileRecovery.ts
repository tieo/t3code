// oxlint-disable effecttsgo/node-builtin-import -- Shares the transcript transaction's exclusive temporary files and fsync.
import {
  SessionEditorError,
  type OrchestrationV2TurnItem,
  type SessionFileReview,
  type SessionEditorApplyInput,
} from "@t3tools/contracts";
import { parsePatch, reversePatch, formatPatch } from "diff";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { replaceFile, revisionOf } from "./atomicReplace.ts";
import { memoryFileId, withEffectPathLock } from "./MemoryFiles.ts";
import type { SessionEditorTabs } from "./SessionEditorTabs.ts";

export type ResolveRoots = SessionEditorTabs["fileRoots"];
type Roots = Effect.Success<ReturnType<ResolveRoots>>;
type FileItem = Extract<OrchestrationV2TurnItem, { type: "file_change" }>;
type Choice = NonNullable<SessionEditorApplyInput["restoreFiles"]>[number];
type Change = { path: string; current: string; previous: string; proof: string; version: string };
const isEditorError = Schema.is(SessionEditorError);
const encodeBackup = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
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
    return { text, version, mtime: Number(info.mtimeMs) };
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

async function replace(change: Change, undo = false) {
  const file = change.path;
  const expected = undo ? change.previous : change.current;
  const next = undo ? change.current : change.previous;
  const check = async () => {
    const version = await read(file);
    if (!version || version.text !== expected || (!undo && version.version !== change.version))
      throw conflict();
  };
  const expectedRevision = revisionOf(await NodeFSP.stat(file));
  await check();
  await replaceFile({
    path: file,
    expectedRevision,
    write: async (temp) => {
      await NodeFSP.writeFile(temp, next, { flag: "wx", mode: 0o600 });
      await check();
    },
  });
}

export function withRecoveredFiles<A>(
  changes: readonly Change[],
  backup: string,
  record: Effect.Effect<A, SessionEditorError>,
) {
  if (!changes.length) return record;
  const commit = Effect.gen(function* () {
    const written: Change[] = [];
    const write = Effect.tryPromise({
      try: async () => {
        await NodeFSP.writeFile(backup, encodeBackup(changes), {
          flag: "wx",
          mode: 0o600,
          flush: true,
        });
        for (const change of changes) {
          await replace(change);
          written.push(change);
        }
      },
      catch: (cause) =>
        isEditorError(cause)
          ? cause
          : new SessionEditorError({
              reason: "failed",
              detail: "The file changes could not be saved.",
            }),
    });
    return yield* Effect.andThen(write, record).pipe(
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          const results = yield* Effect.forEach(written.toReversed(), (change) =>
            Effect.tryPromise({
              try: () => replace(change, true),
              catch: () =>
                new SessionEditorError({
                  reason: "failed",
                  detail:
                    "File recovery was interrupted. Original files are saved alongside the conversation backup.",
                }),
            }).pipe(Effect.result),
          );
          for (const result of results) if (result._tag === "Failure") return yield* result.failure;
          return yield* Effect.failCause(cause);
        }),
      ),
    );
  });
  return changes.reduceRight(
    (body, change) => withEffectPathLock(change.path, body),
    Effect.uninterruptible(commit),
  );
}
