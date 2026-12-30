// provider-specific: every non-claude driver gets its rules through the injected globalRules dispatch, and only claude has memory directories here
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import type { InstructionFileChoice } from "@t3tools/provider-core/server/userInstructions";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { discoverRules, makeMemoryFiles, memoryFileId, type MemoryContext } from "./MemoryFiles.ts";
import {
  MemoryFileError,
  MessagesListError,
  type MemoryListInput,
  type SessionFileChange,
  type MessageDirection,
  type MessagesListResult,
  type ThreadMessageEntry,
} from "@t3tools/contracts/sessionEditorTabs";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";

type Json = Record<string, unknown>;

const parse = (text: string | null | undefined): Json => {
  if (!text) return {};
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null ? (value as Json) : {};
  } catch {
    return {};
  }
};
const obj = (value: unknown): Json =>
  typeof value === "object" && value !== null ? (value as Json) : {};
const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const DEFAULT_PAGE = 40;
const MAX_PAGE = 100;

export interface SessionEditorTabsDeps {
  /** The folder the thread's agent works in, or undefined when the thread or project is gone. */
  readonly workspaceRoot: (threadId: ThreadId) => Effect.Effect<string | undefined>;
  /** Claude config homes the thread's provider instance may use, most likely first. */
  readonly claudeHomes: (providerInstanceId: string) => Effect.Effect<ReadonlyArray<string>>;
  readonly globalRules: (
    driver: string,
    instanceId: string,
  ) => Effect.Effect<ReadonlyArray<InstructionFileChoice>>;
  readonly stateDir: string;
  readonly userHome: string;
}

export const makeSessionEditorTabs = Effect.fn("makeSessionEditorTabs")(function* (
  deps: SessionEditorTabsDeps,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sql = yield* SqlClient.SqlClient;
  const files = yield* makeMemoryFiles;

  const ioError = (cause: unknown) =>
    new MemoryFileError({
      reason: "io",
      detail: cause instanceof Error ? cause.message : String(cause),
    });

  const contextOf = Effect.fn("SessionEditorTabs.contextOf")(function* (threadId: ThreadId) {
    const [active] = yield* sql<{ readonly payload: string; readonly provider: string }>`
      SELECT p.payload_json AS payload,p.provider FROM orchestration_v2_projection_provider_threads p
      JOIN orchestration_v2_projection_threads t ON t.thread_id=p.thread_id
      WHERE p.thread_id=${threadId} AND p.owner_node_id IS NULL
      ORDER BY (p.provider_thread_id=t.active_provider_thread_id) DESC,p.updated_at DESC LIMIT 1`;
    if (!active) return null;
    const payload = parse(active.payload);
    const cwd = (yield* deps.workspaceRoot(threadId)) ?? null;
    const driver = str(payload.driver) ?? active.provider;
    const nativeId = str(obj(payload.nativeThreadRef).nativeId);
    const instanceId = str(payload.providerInstanceId) ?? driver;
    const copiesDir = path.join(deps.stateDir, "session-editor-copies", threadId);
    if (driver !== "claudeAgent" || !nativeId) {
      const rules: MemoryContext["rules"][number][] = [];
      if (cwd) {
        for (const name of ["AGENTS.md", "CLAUDE.md"]) {
          const project = path.join(cwd, name);
          if (yield* fs.exists(project))
            rules.push({ id: `rules/project/${name}`, path: project, location: project });
        }
      }
      const seen = new Set<string>();
      const ids = new Set<string>();
      for (const [index, choice] of (yield* deps.globalRules(driver, instanceId)).entries()) {
        for (const candidate of typeof choice === "string" ? [choice] : choice) {
          const file = path.normalize(expandHomePath(candidate, deps.userHome));
          if (!path.isAbsolute(file) || !(yield* fs.exists(file))) continue;
          if (!seen.has(file)) {
            seen.add(file);
            const id = `rules/home/${path.basename(file)}`;
            rules.push({ id: ids.has(id) ? `${id}/${index}` : id, path: file, location: file });
            ids.add(id);
          }
          break;
        }
      }
      if (!rules.length) return null;
      return {
        rules,
        copiesDir,
        memoryDir: null,
        globalDir: null,
        writtenPaths: new Set<string>(),
      } satisfies MemoryContext;
    }
    let found: { readonly home: string; readonly projectDir: string } | undefined;
    for (const home of yield* deps.claudeHomes(instanceId)) {
      const projects = path.join(home, "projects");
      const names = yield* fs
        .readDirectory(projects)
        .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
      for (const name of names) {
        const transcript = path.join(projects, name, `${nativeId}.jsonl`);
        if (yield* fs.exists(transcript).pipe(Effect.orElseSucceed(() => false))) {
          found = { home, projectDir: path.join(projects, name) };
          break;
        }
      }
      if (found !== undefined) break;
    }
    if (found === undefined) return null;

    const memoryDir = path.join(found.projectDir, "memory");
    const globalDir = path.join(found.home, "memory");
    const rules = yield* discoverRules({
      configHome: found.home,
      cwd,
      homeDisplay: found.home === path.join(deps.userHome, ".claude") ? "~/.claude" : found.home,
    });
    return {
      memoryDir,
      globalDir,
      rules,
      copiesDir,
      writtenPaths: new Set<string>(),
    } satisfies MemoryContext;
  });

  const withContext = Effect.fnUntraced(function* <A, E, R>(
    threadId: ThreadId,
    use: (ctx: MemoryContext) => Effect.Effect<A, E, R>,
  ) {
    const ctx = yield* contextOf(threadId).pipe(Effect.mapError(ioError));
    if (ctx === null) return yield* new MemoryFileError({ reason: "no-memory-files" });
    return yield* use(ctx);
  });

  // Only structured completed file operations are evidence. Commands, diff text and
  // file mtimes can all mention files the thread never wrote.
  const writesFor = (threadId: ThreadId) => sql`
      SELECT i.turn_item_id AS itemId,
        COALESCE(json_extract(i.payload_json,'$.completedAt'),i.updated_at) AS at,
        COALESCE(c.key,0) AS idx, p.driver AS provider,
        COALESCE(json_extract(c.value,'$.path'),json_extract(i.payload_json,'$.fileName')) AS filePath,
        json_extract(c.value,'$.oldPath') AS previousPath,
        json_extract(c.value,'$.operation') AS operation
      FROM orchestration_v2_projection_turn_items i
      LEFT JOIN orchestration_v2_projection_provider_threads p
        ON p.thread_id=i.thread_id AND p.provider_thread_id=i.provider_thread_id
      LEFT JOIN json_each(i.payload_json, '$.changes') c ON TRUE
      WHERE i.thread_id=${threadId} AND i.type='file_change' AND i.status='completed'
        AND json_extract(i.payload_json,'$.toolNonExecutionKind') IS NULL`;

  const memoryList = Effect.fn("SessionEditorTabs.memoryList")(function* ({
    threadId,
    before,
  }: MemoryListInput) {
    const ctx = yield* contextOf(threadId).pipe(Effect.mapError(ioError));
    const writes = writesFor(threadId);
    const rows = yield* sql<Omit<SessionFileChange, "fileId">>`
      SELECT itemId, at, idx AS "index", provider, filePath AS path, previousPath, operation
      FROM (${writes})
      WHERE (${before ? 0 : 1} = 1 OR (at,itemId,idx) < (${before?.at ?? ""},${before?.itemId ?? ""},${before?.index ?? 0}))
      ORDER BY at DESC,itemId DESC,idx DESC LIMIT ${DEFAULT_PAGE + 1}`.pipe(
      Effect.mapError(ioError),
    );
    const cwd = yield* deps.workspaceRoot(threadId);
    const absolute = (name: string) =>
      path.isAbsolute(name) ? path.normalize(name) : cwd ? path.resolve(cwd, name) : name;
    const page = rows.slice(0, DEFAULT_PAGE).map((row) => ({
      ...row,
      fileId: memoryFileId(ctx, path, absolute(row.path)),
    }));
    const last = page.at(-1);
    const activity = {
      writes: page,
      before:
        rows.length > DEFAULT_PAGE && last
          ? { at: last.at, itemId: last.itemId, index: last.index }
          : null,
    };
    if (ctx === null) return { _tag: "unknown", ...activity } as const;
    if (before) return { _tag: "known", groups: [], ...activity } as const;
    const paths = yield* sql<{ filePath: string }>`SELECT DISTINCT filePath FROM (${writes})`.pipe(
      Effect.mapError(ioError),
    );
    for (const { filePath } of paths) ctx.writtenPaths.add(absolute(filePath));
    return { _tag: "known", groups: yield* files.list(ctx), ...activity } as const;
  });

  const messagesList = Effect.fn("SessionEditorTabs.messagesList")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly direction?: MessageDirection | undefined;
      readonly cursor?: string | undefined;
      readonly limit?: number | undefined;
    }) {
      const limit = Math.min(input.limit ?? DEFAULT_PAGE, MAX_PAGE);
      const [cursorAt, cursorId] = (input.cursor ?? "").split("|");
      const hasCursor = cursorAt !== undefined && cursorId !== undefined && cursorAt !== "";
      const wantSent = input.direction !== "received";
      const wantReceived = input.direction !== "sent";
      const rows = yield* sql<{
        readonly messageId: string;
        readonly threadId: string;
        readonly createdAt: string;
        readonly payload: string;
      }>`
          SELECT message_id AS messageId, thread_id AS threadId, created_at AS createdAt,
            payload_json AS payload
          FROM orchestration_v2_projection_messages
          WHERE role = 'user'
            AND (
              (${wantReceived ? 1 : 0} = 1 AND thread_id = ${input.threadId}
                AND (json_extract(payload_json, '$.senderThreadId') IS NOT NULL
                  OR json_extract(payload_json, '$.linkedSender') IS NOT NULL))
              OR (${wantSent ? 1 : 0} = 1
                AND json_extract(payload_json, '$.senderThreadId') = ${input.threadId})
            )
            AND (${hasCursor ? 0 : 1} = 1
              OR (created_at, message_id) < (${cursorAt ?? ""}, ${cursorId ?? ""}))
          ORDER BY created_at DESC, message_id DESC
          LIMIT ${limit + 1}`;
      const page = rows.slice(0, limit);
      const parsed = page.map((row) => ({ row, payload: parse(row.payload) }));
      const otherIds = [
        ...new Set(
          parsed.flatMap(({ row, payload }) => {
            const sent =
              str(payload.senderThreadId) === input.threadId && row.threadId !== input.threadId;
            return [sent ? row.threadId : (str(payload.senderThreadId) ?? "")].filter(
              (id) => id !== "",
            );
          }),
        ),
      ];
      const titleRows =
        otherIds.length === 0
          ? []
          : yield* sql<{ readonly id: string; readonly title: string }>`
                SELECT thread_id AS id, title FROM orchestration_v2_projection_threads
                WHERE thread_id IN ${sql.in(otherIds)} AND deleted_at IS NULL`;
      const titles = new Map(titleRows.map((row) => [row.id, row.title]));
      const messages = parsed.map(({ row, payload }): ThreadMessageEntry => {
        const linked = obj(payload.linkedSender);
        const isSent =
          str(payload.senderThreadId) === input.threadId && row.threadId !== input.threadId;
        const otherThreadId = isSent
          ? row.threadId
          : (str(payload.senderThreadId) ?? str(linked.threadId) ?? "");
        const text = str(payload.text) ?? "";
        const recordedTitle = str(linked.title);
        const environmentId = str(linked.environmentId);
        return {
          messageId: row.messageId,
          direction: isSent ? "sent" : "received",
          otherThreadId,
          // A linked sender's thread lives on another environment this server cannot read, so
          // only the recorded title is known and the thread's state stays unknown.
          otherThreadTitle:
            environmentId === undefined
              ? (titles.get(otherThreadId) ?? null)
              : (recordedTitle ?? null),
          ...(environmentId === undefined ? {} : { linkedEnvironmentId: environmentId }),
          hostThreadId: row.threadId as ThreadId,
          at: row.createdAt as ThreadMessageEntry["at"],
          chars: text.length,
          firstWords: text.slice(0, 160),
        };
      });
      const last = page.at(-1);
      return {
        messages,
        nextCursor:
          rows.length > limit && last !== undefined ? `${last.createdAt}|${last.messageId}` : null,
      } satisfies MessagesListResult;
    },
    Effect.mapError((cause) => new MessagesListError({ cause })),
  );

  return {
    fileRoots: Effect.fn("SessionEditorTabs.fileRoots")(
      function* (threadId: ThreadId) {
        const memory: MemoryContext | null = yield* contextOf(threadId).pipe(
          Effect.mapError(ioError),
        );
        const workspace = yield* deps.workspaceRoot(threadId);
        const writes = yield* sql<{
          filePath: string;
          itemId: string;
          idx: number;
          provider: string | null;
          at: string;
        }>`
          SELECT filePath,itemId,idx,provider,at FROM (${writesFor(threadId)}) ORDER BY at DESC`.pipe(
          Effect.mapError(ioError),
        );
        // A later operation can put the same bytes back. A matching patch alone
        // does not establish that the selected write still owns this version.
        const latest = new Map<string, { itemId: string; index: number; at: string }>();
        for (const write of writes) {
          if (!path.isAbsolute(write.filePath) && !workspace) continue;
          const file = path.resolve(workspace ?? "", write.filePath);
          const prior = latest.get(file);
          if (!prior || prior.at === write.at) {
            latest.set(file, {
              itemId: prior || !write.provider ? "" : write.itemId,
              index: write.idx,
              at: write.at,
            });
          }
        }
        return { workspace, memory, latest, stateDir: deps.stateDir, home: deps.userHome };
      },
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    ),
    memoryList,
    memoryRead: (threadId: ThreadId, fileId: string) =>
      withContext(threadId, (ctx) => files.read(ctx, fileId)),
    memorySave: (threadId: ThreadId, fileId: string, text: string, revision: string | null) =>
      withContext(threadId, (ctx) => files.save(ctx, fileId, text, revision)),
    memoryDelete: (threadId: ThreadId, fileId: string, revision: string) =>
      withContext(threadId, (ctx) => files.remove(ctx, fileId, revision)),
    memoryRestore: (threadId: ThreadId, fileId: string, copyId: string, revision?: string | null) =>
      withContext(threadId, (ctx) => files.restore(ctx, fileId, copyId, revision)),
    messagesList,
  } as const;
});
export type SessionEditorTabs = Effect.Success<ReturnType<typeof makeSessionEditorTabs>>;
