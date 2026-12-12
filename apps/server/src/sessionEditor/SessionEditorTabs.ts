import {
  MemoryFileError,
  MessagesListError,
  type MessageDirection,
  type MessagesListResult,
  type ThreadId,
  type ThreadMessageEntry,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { discoverRules, makeMemoryFiles, type MemoryContext } from "./MemoryFiles.ts";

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
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const DEFAULT_PAGE = 40;
const MAX_PAGE = 100;

export interface SessionEditorTabsDeps {
  /** The folder the thread's agent works in, or undefined when the thread or project is gone. */
  readonly workspaceRoot: (threadId: ThreadId) => Effect.Effect<string | undefined>;
  /** Claude config homes the thread's provider instance may use, most likely first. */
  readonly claudeHomes: (providerInstanceId: string) => Effect.Effect<ReadonlyArray<string>>;
  readonly ruleHome: (driver: "codex" | "pi", instanceId: string) => Effect.Effect<string>;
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
        const project = path.join(cwd, "AGENTS.md");
        if (yield* fs.exists(project))
          rules.push({ id: "rules/project/AGENTS.md", path: project, location: project });
      }
      if (driver === "codex" || driver === "pi") {
        const home = yield* deps.ruleHome(driver, instanceId);
        const file = path.join(home, "AGENTS.md");
        if (yield* fs.exists(file))
          rules.push({ id: "rules/home/AGENTS.md", path: file, location: file });
      }
      if (!rules.length) return null;
      const writtenPaths = new Set<string>();
      for (const rule of rules) {
        const [change] = yield* sql`SELECT 1 FROM orchestration_v2_projection_turn_items
          WHERE thread_id=${threadId} AND type='file_change' AND instr(payload_json,${rule.path})>0 LIMIT 1`;
        if (change) writtenPaths.add(rule.path);
      }
      return {
        rules,
        copiesDir,
        memoryDir: null,
        globalDir: null,
        writtenPaths,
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
    const written = new Set<string>();
    for (const dir of [memoryDir, globalDir]) {
      const changes = yield* sql<{ readonly payload: string }>`
          SELECT payload_json AS payload FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND type = 'file_change' AND instr(payload_json, ${dir}) > 0`;
      const pattern = new RegExp(`${escapeRegExp(dir)}/[^"\\\\]+\\.md`, "g");
      for (const change of changes) {
        for (const match of change.payload.matchAll(pattern)) written.add(match[0]);
      }
    }
    for (const rule of rules) {
      const changes = yield* sql<{ readonly hit: number }>`
          SELECT 1 AS hit FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND type = 'file_change' AND instr(payload_json, ${rule.path}) > 0
          LIMIT 1`;
      if (changes.length > 0) written.add(rule.path);
    }
    return {
      memoryDir,
      globalDir,
      rules,
      copiesDir,
      writtenPaths: written,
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

  const memoryList = Effect.fn("SessionEditorTabs.memoryList")(function* (threadId: ThreadId) {
    const ctx = yield* contextOf(threadId).pipe(Effect.mapError(ioError));
    if (ctx === null) return { _tag: "unknown" } as const;
    return { _tag: "known", groups: yield* files.list(ctx) } as const;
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
