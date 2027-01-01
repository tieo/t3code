// provider-specific: transcript editing rewrites Claude session files directly; other drivers go through their writer hooks
// oxlint-disable effecttsgo/node-builtin-import -- Copies, locks and the atomic replace are Promise-based file work shared with the stream rewrite.
import {
  handoffByteCap,
  handoffTokenCapConfig,
  DEFAULT_HANDOFF_TOKEN_CAP,
} from "@t3tools/provider-core/server/handoffBudget";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { ErrorReporting, disabled } from "../observability/ErrorReporting.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import { replaceFile, withPathLock } from "./atomicReplace.ts";
import {
  applyToFile,
  conversationRevision,
  PAGE_SIZE,
  readEntryText,
  revisionOf,
  scanTranscript,
  TranscriptEditRefusal,
} from "./transcriptEdit.ts";
import { liveWorkOf, markTranscriptEdited } from "./transcriptEditedSignal.ts";
import {
  applyWithWriter,
  findProviderHistoryFile,
  readEntryWithWriter,
  readWithWriter,
  writerForDriver,
} from "./ProviderFileEditor.ts";
import { type ChangeRoute } from "./FallbackSession.ts";
import { inspectWrite, planRecovery, makeFileRecovery, type ResolveRoots } from "./FileRecovery.ts";
import { describePlan, SessionEditorRecord, restorePlan } from "./TranscriptRecord.ts";
import {
  bindTimeline,
  measureHandoff,
  timelineOf,
  timelineRevision,
  snapshotOf,
  writeSnapshot,
  readSnapshot,
  digest,
} from "./TimelineHistory.ts";
import * as ServerConfig from "../config.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import {
  CommandId,
  TurnItemId,
  type ProviderSessionId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  SessionEditorError,
  type SessionEditorApplyInput,
  type SessionEditorApplyResult,
  type SessionEditorCopy,
  SessionEditorCopyChange,
  type SessionEditorPutBackInput,
  type SessionEditorPutBackResult,
  type SessionEditorReadEntryInput,
  type SessionEditorReadEntryResult,
  type SessionEditorReadInput,
  type SessionEditorReadResult,
  type SessionEditorRow,
  type SessionEditorOperation,
} from "@t3tools/contracts/sessionEditor";

const COPY_SUFFIX = ".editor-copy";
const CHANGES_SUFFIX = ".changes.json";
const ChangesJson = Schema.fromJsonString(Schema.Array(SessionEditorCopyChange));
const encodeChanges = Schema.encodeSync(ChangesJson);
const decodeChanges = Schema.decodeUnknownOption(ChangesJson);

// A turn that is starting, running or waiting on an approval may still write the transcript.
/**
 * Go back to here removes the end of the conversation as it stands when the changes are applied:
 * entries a turn or a notice wrote after the read go with the ones the user saw.
 */
const withLaterEntries = (
  rows: ReadonlyArray<SessionEditorRow>,
  operations: ReadonlyArray<SessionEditorOperation>,
  fingerprintOf: (row: SessionEditorRow) => string,
): ReadonlyArray<SessionEditorOperation> => {
  const named = new Set(operations.flatMap((op) => (op._tag === "delete" ? [op.uuid] : [])));
  const later: SessionEditorOperation[] = [];
  for (const op of operations) {
    if (op._tag !== "delete" || !op.andLater) continue;
    const index = rows.findIndex((row) => row.uuid === op.uuid);
    if (index < 0) continue;
    // Timeline rows and native rows describe the same entries, as uuidsAfter keeps them apart.
    const timeline = rows[index]!.itemId !== undefined;
    for (const row of rows.slice(index + 1)) {
      if (timeline !== (row.itemId !== undefined) || named.has(row.uuid)) continue;
      named.add(row.uuid);
      later.push({ _tag: "delete", uuid: row.uuid, expected: fingerprintOf(row) });
    }
  }
  return later.length ? [...operations, ...later] : operations;
};

const ACTIVE_RUN_STATUSES = ["preparing", "starting", "running", "waiting"] as const;

const failure = (reason: SessionEditorError["reason"], detail: string) =>
  new SessionEditorError({ reason, detail });

// The copy and the rewritten file both live beside the original until the rename.
async function copyBeside(path: string): Promise<SessionEditorCopy> {
  const info = await NodeFSP.stat(path);
  const fsInfo = await NodeFSP.statfs(NodePath.dirname(path));
  if (fsInfo.bavail * fsInfo.bsize < info.size * 2 + 1_000_000) {
    throw new TranscriptEditRefusal(
      "disk-space",
      `Not enough free disk space for a copy of ${info.size} bytes.`,
    );
  }
  const id = `${NodePath.basename(path)}.${SecureRandom.uuidV4Unsafe()}${COPY_SUFFIX}`;
  await NodeFSP.copyFile(
    path,
    NodePath.join(NodePath.dirname(path), id),
    NodeFS.constants.COPYFILE_EXCL,
  );
  const copied = await NodeFSP.stat(NodePath.join(NodePath.dirname(path), id));
  return {
    id,
    sizeBytes: copied.size,
    createdAt: DateTime.formatIso(DateTime.nowUnsafe()) as SessionEditorCopy["createdAt"],
  };
}

export class SessionEditor extends Context.Service<
  SessionEditor,
  {
    readonly read: (
      input: SessionEditorReadInput,
    ) => Effect.Effect<SessionEditorReadResult, SessionEditorError>;
    readonly readEntry: (
      input: SessionEditorReadEntryInput,
      resolveRoots?: ResolveRoots,
    ) => Effect.Effect<SessionEditorReadEntryResult, SessionEditorError>;
    readonly apply: (
      input: SessionEditorApplyInput,
      resolveRoots?: ResolveRoots,
    ) => Effect.Effect<SessionEditorApplyResult, SessionEditorError>;
    readonly putBack: (
      input: SessionEditorPutBackInput,
    ) => Effect.Effect<SessionEditorPutBackResult, SessionEditorError>;
    /** Where an apply on this thread writes, whether a turn is running, and the file's revision now. */
    readonly status: (
      threadId: ThreadId,
      includeRevision?: boolean,
    ) => Effect.Effect<
      {
        readonly route: ChangeRoute;
        readonly running: boolean;
        readonly revision: string | null;
      },
      SessionEditorError
    >;
  }
>()("t3/sessionEditor/SessionEditor") {}

const make = Effect.gen(function* () {
  const reporting = Option.getOrElse(yield* Effect.serviceOption(ErrorReporting), () => disabled);
  const reportFailure = (action: "save" | "restore") => (error: SessionEditorError) => {
    const { reason } = error;
    if (
      reason !== "failed" &&
      reason !== "disk-space" &&
      reason !== "broken-chain" &&
      reason !== "over-budget"
    )
      return Effect.void;
    // Direct and queued writes meet here. Details can contain transcript text and local paths.
    return Effect.sync(() =>
      reporting.report({
        kind: "session-editor",
        level: reason === "over-budget" ? "warning" : "error",
        message:
          reason === "over-budget" ? "Session edit refused" : `Session editor ${action} failed`,
        state: true,
        tags: { action, reason, ...(reason === "over-budget" ? { path: "portable" } : {}) },
        fingerprint: ["session-editor", action, reason],
      }),
    );
  };
  const projection = yield* ProjectionStore.ProjectionStoreV2;
  const events = yield* EventSink.EventSinkV2;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const home = yield* HostProcess.HomeDirectory;
  const config = yield* ServerConfig.ServerConfig;
  const withRecoveredFiles = yield* makeFileRecovery(config.stateDir, () =>
    reporting.report({
      kind: "session-editor",
      level: "error",
      message: "Session file recovery interrupted",
      state: true,
      tags: { action: "restore", reason: "failed" },
      fingerprint: ["session-editor", "file-recovery"],
    }),
  );
  const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const copiesDir = (threadId: ThreadId) =>
    NodePath.join(config.stateDir, "session-history", digest(threadId));
  const transcriptRecord = yield* SessionEditorRecord;
  const budget = handoffByteCap(
    yield* handoffTokenCapConfig.pipe(Effect.orElseSucceed(() => DEFAULT_HANDOFF_TOKEN_CAP)),
  );

  // The signal aborts when the calling fiber is interrupted (a timed-out apply), which stops the write.
  const attempt = <A>(what: string, run: (signal: AbortSignal) => Promise<A>) =>
    Effect.tryPromise({
      try: run,
      catch: (cause) =>
        cause instanceof TranscriptEditRefusal
          ? failure(cause.reason, cause.message)
          : failure("failed", `${what}: ${cause instanceof Error ? cause.message : String(cause)}`),
    });

  const locate = Effect.fn("SessionEditor.locate")(function* (
    threadId: ThreadId,
    includeHistory = true,
  ) {
    const state = yield* projection
      .getThreadRecords(
        threadId,
        includeHistory
          ? ["providerThreads", "runs", "messages", "turnItems"]
          : ["providerThreads", "runs"],
        includeHistory ? undefined : { runStatuses: ACTIVE_RUN_STATUSES },
      )
      .pipe(Effect.mapError(() => failure("failed", "The thread could not be read.")));
    const providerThread =
      state.providerThreads.find(
        (candidate) =>
          candidate.id === state.thread.activeProviderThreadId &&
          candidate.appThreadId === threadId,
      ) ??
      state.providerThreads
        .filter((candidate) => candidate.appThreadId === threadId && candidate.ownerNodeId === null)
        .toSorted((a, b) => (b.lastRunOrdinal ?? 0) - (a.lastRunOrdinal ?? 0))[0];
    if (!providerThread)
      return yield* failure("no-transcript", "This thread has no conversation yet.");
    const driver = providerThread.driver;
    const nativeId = providerThread.nativeThreadRef?.nativeId;
    const running = state.runs.some((run) =>
      ACTIVE_RUN_STATUSES.some((status) => status === run.status),
    );
    const base = {
      state,
      providerThread,
      running,
      driver,
      providerSessionId: providerThread.providerSessionId,
    };
    const writer = writerForDriver(driver);
    const portable = {
      ...base,
      path: null,
      writer: undefined,
      nativeId: null,
      route: "fallback" as const,
    };
    if (providerThread.pendingTranscriptEdit || !nativeId || (driver !== "claudeAgent" && !writer))
      return portable;
    const path = yield* attempt("Locating the transcript", async () => {
      if (writer !== undefined) {
        return findProviderHistoryFile(driver, nativeId, home, process.env);
      }
      const roots = new Set<string>();
      if (process.env.CLAUDE_CONFIG_DIR) roots.add(process.env.CLAUDE_CONFIG_DIR);
      for (const entry of await NodeFSP.readdir(home).catch(() => [])) {
        if (entry === ".claude" || entry.startsWith(".claude-"))
          roots.add(NodePath.join(home, entry));
      }
      let newest: { path: string; mtime: number } | undefined;
      for (const root of roots) {
        const projectsDir = NodePath.join(root, "projects");
        for (const project of await NodeFSP.readdir(projectsDir).catch(() => [])) {
          const candidate = NodePath.join(projectsDir, project, `${nativeId}.jsonl`);
          const info = await NodeFSP.stat(candidate).catch(() => null);
          if (info?.isFile() && (newest === undefined || info.mtimeMs > newest.mtime)) {
            newest = { path: candidate, mtime: info.mtimeMs };
          }
        }
      }
      return newest?.path;
    });
    if (path === undefined) return portable;
    return { ...base, path, nativeId, writer, route: "in_place" as const };
  });
  type Location = Effect.Success<ReturnType<typeof locate>>;

  const changesFile = (threadId: ThreadId, copyId: string) =>
    NodePath.join(copiesDir(threadId), digest(copyId) + CHANGES_SUFFIX);
  // A copy saved before changes were kept with it has no file; History then shows its time alone.
  const readChanges = async (threadId: ThreadId, copyId: string) => {
    const text = await NodeFSP.readFile(changesFile(threadId, copyId), "utf8").catch(
      (cause: NodeJS.ErrnoException) => {
        if (cause.code === "ENOENT") return null;
        throw cause;
      },
    );
    return text === null ? undefined : Option.getOrUndefined(decodeChanges(text));
  };
  // The change is already applied when this runs; a failed write leaves its History row unnamed.
  const keepChanges = (
    threadId: ThreadId,
    copyId: string,
    changes: ReadonlyArray<SessionEditorCopyChange>,
  ) =>
    attempt("Keeping the changes for History", async () => {
      await NodeFSP.mkdir(copiesDir(threadId), { recursive: true, mode: 0o700 });
      await NodeFSP.writeFile(changesFile(threadId, copyId), encodeChanges(changes), {
        mode: 0o600,
      });
    }).pipe(
      Effect.catch(() =>
        Effect.sync(() =>
          reporting.report({
            kind: "session-editor",
            level: "warning",
            message: "Session edit changes not kept for History",
            state: true,
            tags: { action: "save", reason: "failed" },
            fingerprint: ["session-editor", "history-changes"],
          }),
        ),
      ),
    );

  const listCopies = (threadId: ThreadId, path: string | null) =>
    attempt("Listing copies", async (): Promise<ReadonlyArray<SessionEditorCopy>> => {
      const dir = path === null ? copiesDir(threadId) : NodePath.dirname(path);
      const prefix = path === null ? "timeline." : `${NodePath.basename(path)}.`;
      const copies: Array<SessionEditorCopy> = [];
      const names = await NodeFSP.readdir(dir).catch((cause: NodeJS.ErrnoException) => {
        if (path === null && cause.code === "ENOENT") return [];
        throw cause;
      });
      for (const name of names) {
        if (!name.startsWith(prefix) || !name.endsWith(COPY_SUFFIX)) continue;
        const info = await NodeFSP.stat(NodePath.join(dir, name));
        const changes = await readChanges(threadId, name);
        copies.push({
          id: name,
          sizeBytes: info.size,
          createdAt: DateTime.formatIso(
            DateTime.makeUnsafe(info.mtimeMs),
          ) as SessionEditorCopy["createdAt"],
          ...(changes ? { changes } : {}),
        });
      }
      return copies.toSorted((a, b) => b.createdAt.localeCompare(a.createdAt));
    });

  const nativeRows = Effect.fn("SessionEditor.nativeRows")(function* (location: Location) {
    const { path, writer } = location;
    if (path === null) return { rows: [], revision: "", unparseableLines: 0 };
    if (writer)
      return yield* attempt("Reading the transcript", () =>
        readWithWriter(path, writer, undefined, Infinity),
      );
    return yield* attempt("Reading the transcript", async () => {
      const scan = await scanTranscript(path);
      const callOwner = new Map<string, string>();
      const resultOwner = new Map<string, string>();
      for (const line of scan.lines) {
        if (line.uuid === null) continue;
        for (const id of line.toolUseIds) callOwner.set(id, line.uuid);
        for (const id of line.toolResultIds) resultOwner.set(id, line.uuid);
      }
      const shown = scan.lines.filter((line) => line.kind !== null && line.uuid !== null);
      const rows: Array<SessionEditorRow> = shown.toReversed().map((line) => ({
        uuid: line.uuid!,
        kind: line.kind!,
        text: line.text,
        textTruncated: line.textTruncated,
        ...(line.fingerprint ? { fingerprint: line.fingerprint } : {}),
        toolName: line.toolName,
        pairUuid:
          line.kind === "tool_call"
            ? (resultOwner.get(line.toolUseIds[0] ?? "") ?? null)
            : line.kind === "tool_result"
              ? (callOwner.get(line.toolResultIds[0] ?? "") ?? null)
              : null,
      }));
      return {
        revision: scan.revision,
        rows,
        unparseableLines: scan.unparseableLines,
      };
    });
  });
  const conversation = Effect.fn("SessionEditor.conversation")(function* (location: Location) {
    const timeline = timelineOf(location.state);
    const native = yield* nativeRows(location);
    return {
      rows:
        location.path === null ? timeline.rows : bindTimeline(native.rows.toReversed(), timeline),
      texts: timeline.texts,
      revision: location.path === null ? timelineRevision(timeline.texts) : native.revision,
      unparseableLines: native.unparseableLines,
    };
  });

  const fingerprint = (location: Location, row: SessionEditorRow) =>
    digest(
      JSON.stringify([
        location.providerThread.id,
        location.nativeId,
        row.uuid,
        row.kind,
        row.itemId,
        row.messageId,
        row.pairUuid,
        row.fingerprint ?? row.text,
      ]),
    );

  // The event sequence covers the T3 projection. A provider can also replace its file
  // without a T3 event. Never use the read cache for a write or for its preconditions.
  const readKey = Effect.fn("SessionEditor.readKey")(function* (location: Location) {
    const { path } = location;
    const info =
      path === null ? null : yield* attempt("Reading the revision", () => NodeFSP.stat(path));
    return [
      location.providerThread.id,
      location.nativeId,
      path,
      info?.dev,
      info?.ino,
      info?.size,
      info?.mtimeMs,
      info?.ctimeMs,
    ] as const;
  });
  type ReadKey = Effect.Success<ReturnType<typeof readKey>>;
  const sameKey = (a: ReadKey, b: ReadKey) => a.every((value, i) => value === b[i]);
  type Preview = Pick<SessionEditorReadResult, "rows" | "revision" | "unparseableLines">;
  let last: { key: ReadKey; threadId: ThreadId; sequence: number; preview: Preview } | undefined;
  const read = Effect.fn("SessionEditor.read")(function* (input: SessionEditorReadInput) {
    const { threadId } = input;
    const sequence = yield* events
      .latestSequence({ threadId })
      .pipe(Effect.mapError(() => failure("failed", "The thread could not be read.")));
    const prior = last?.threadId === threadId && last.sequence === sequence ? last : undefined;
    let location = yield* locate(threadId, !prior);
    let key = yield* readKey(location);
    let preview: Preview;
    if (prior && sameKey(prior.key, key)) {
      preview = prior.preview;
    } else {
      if (prior) {
        location = yield* locate(threadId);
        key = yield* readKey(location);
      }
      const { rows, revision, unparseableLines } = yield* conversation(location);
      preview = { rows, revision, unparseableLines };
      // Bound the single working set and detach sliced previews from potentially huge tool bodies.
      if (
        rows.length <= 80_000 &&
        rows.reduce(
          (size, row) =>
            size +
            row.text.length +
            row.uuid.length +
            (row.messageId?.length ?? 0) +
            (row.itemId?.length ?? 0) +
            (row.pairUuid?.length ?? 0) +
            (row.toolName?.length ?? 0),
          0,
        ) <=
          24 * 1024 * 1024
      ) {
        last = {
          key,
          threadId,
          sequence,
          preview: {
            revision,
            unparseableLines,
            rows: rows.map((row) =>
              row.textTruncated
                ? { ...row, text: Buffer.from(row.text, "utf16le").toString("utf16le") }
                : row,
            ),
          },
        };
      } else last = undefined;
    }
    const end = Math.min(preview.rows.length, input.before ?? preview.rows.length);
    const start = Math.max(0, end - PAGE_SIZE);
    const copies = yield* listCopies(threadId, location.path);
    const portable = location.path === null ? [] : yield* listCopies(threadId, null);
    return {
      revision: preview.revision,
      route: location.route,
      unparseableLines: preview.unparseableLines,
      rows: preview.rows
        .slice(start, end)
        .reverse()
        .map((row) => ({ ...row, fingerprint: fingerprint(location, row) })),
      nextBefore: start || null,
      copies: [...copies, ...portable].sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    };
  });
  const readEntry = Effect.fn("SessionEditor.readEntry")(function* (
    input: SessionEditorReadEntryInput,
    resolveRoots?: ResolveRoots,
  ) {
    const location = yield* locate(input.threadId, false);
    const { path, writer, state } = location;
    const prior = last;
    const bound =
      path && prior?.threadId === input.threadId && sameKey(prior.key, yield* readKey(location))
        ? prior.preview.rows.find((row) => row.uuid === input.uuid)
        : undefined;
    const id = bound?.itemId ?? input.uuid;
    const readFailure = () => failure("failed", "The thread could not be read.");
    const item =
      id && id.trim() === id
        ? yield* projection
            .getTurnItem({ threadId: input.threadId, itemId: TurnItemId.make(id) })
            .pipe(Effect.mapError(readFailure))
        : null;
    if (input.reviewFile !== undefined) {
      if (!item || !resolveRoots)
        return yield* failure("unknown-entry", "This file change is unavailable.");
      const roots = yield* resolveRoots(input.threadId).pipe(Effect.mapError(readFailure));
      const index = input.reviewFile;
      const { preview } = yield* Effect.promise(() => inspectWrite(roots, item, index));
      return { text: "", file: preview };
    }
    if (item) {
      const { runs, messages } = yield* projection
        .getThreadRecords(input.threadId, ["runs", "messages"], {
          runIds: item.runId ? [item.runId] : [],
          messageIds:
            item.type === "user_message" || item.type === "assistant_message"
              ? [item.messageId]
              : [],
        })
        .pipe(Effect.mapError(readFailure));
      const value = timelineOf({ ...state, turnItems: [item], runs, messages }).texts.get(id);
      if (
        value !== undefined &&
        (!bound?.itemId ||
          bound.portable ||
          (bound.textTruncated ? digest(value) === bound.fingerprint : value === bound.text))
      )
        return { text: value };
    }
    if (path === null) return yield* failure("unknown-entry", "The entry no longer exists.");
    if (writer !== undefined) {
      const text = yield* attempt("Reading the entry", () =>
        readEntryWithWriter(path, writer, input.uuid),
      );
      if (text === null) return yield* failure("unknown-entry", `No entry ${input.uuid}.`);
      return { text };
    }
    const entry = yield* attempt("Reading the entry", () => readEntryText(path, input.uuid));
    if (entry === null) return yield* failure("unknown-entry", `No entry ${input.uuid}.`);
    return { text: entry.text };
  });

  // Codex and Pi hold the old conversation in a live process; ending the thread's session makes the
  // next turn resume from the rewritten file. Claude replaces its own process (markTranscriptEdited).
  const endLiveSession = (threadId: ThreadId, providerSessionId: ProviderSessionId | null) =>
    providerSessionId === null
      ? Effect.void
      : providerSessions
          .detach({
            providerSessionId,
            threadId,
            detail: "The session editor rewrote the transcript.",
          })
          .pipe(
            Effect.mapError((cause) =>
              failure(
                "failed",
                `The live session could not be ended before the rewrite: ${cause.message}`,
              ),
            ),
          );

  const prepareWrite = Effect.fn("SessionEditor.prepareWrite")(function* (
    location: Location,
    threadId: ThreadId,
  ) {
    if (
      location.running ||
      location.providerThread.pendingBackgroundTasks?.length ||
      (location.nativeId !== null && !location.writer && (yield* liveWorkOf(location.nativeId)))
    )
      return yield* failure("running", "Apply is unavailable during a turn or background work.");
    if (location.writer || location.path === null)
      yield* endLiveSession(threadId, location.providerSessionId);
  });
  const copyCurrent = async (location: Location, threadId: ThreadId, portable: boolean) => {
    const snapshot = snapshotOf(location.state);
    if (portable || !location.path)
      return writeSnapshot(
        copiesDir(threadId),
        `timeline.${SecureRandom.uuidV4Unsafe()}${COPY_SUFFIX}`,
        snapshot,
      );
    const copy = await copyBeside(location.path);
    await writeSnapshot(copiesDir(threadId), digest(copy.id), snapshot);
    return copy;
  };
  const apply = Effect.fn("SessionEditor.apply")(
    function* (input: SessionEditorApplyInput, resolveRoots?: ResolveRoots) {
      const { threadId } = input;
      const location = yield* locate(threadId);
      const { path, nativeId, writer } = location;
      const current = yield* conversation(location);
      // Entries appended after the read (a turn, a retry notice) change the revision but none of
      // the entries the changes name; those are checked one by one against their fingerprints.
      const verifiedByEntry = input.operations.every((op) => op.expected !== undefined);
      if (current.revision !== input.revision && !verifiedByEntry)
        return yield* failure("conflict", "The conversation changed since it was read.");
      const requested = withLaterEntries(current.rows, input.operations, (row) =>
        fingerprint(location, row),
      );
      const originals = new Map<string, string>();
      const byId = new Map(current.rows.map((row) => [row.uuid, row]));
      const operations: SessionEditorOperation[] = [];
      const deleted = new Set(requested.flatMap((op) => (op._tag === "delete" ? [op.uuid] : [])));
      if (requested.some((op) => op._tag === "insert" && deleted.has(op.afterUuid)))
        return yield* failure("not-editable", "An inserted message needs its original anchor.");
      let portable = path === null;
      let nativeOnly = false;
      for (const operation of requested) {
        const id = operation._tag === "insert" ? operation.afterUuid : operation.uuid;
        const row = byId.get(id);
        if (!row) return yield* failure("unknown-entry", "The selected entry no longer exists.");
        if (operation.expected !== undefined && operation.expected !== fingerprint(location, row))
          return yield* failure("conflict", "The selected entry changed since it was read.");
        if (operation._tag === "edit" && row.editable === false)
          return yield* failure("not-editable", "This entry can only be deleted.");
        if (row.portable) portable = true;
        if (!row.itemId) nativeOnly = true;
        const target = row.itemId ?? id;
        if (row.itemId) originals.set(target, current.texts.get(target) ?? "");
        operations.push(
          operation._tag === "insert"
            ? { ...operation, afterUuid: target }
            : { ...operation, uuid: target },
        );
      }
      if (!operations.length || (portable && nativeOnly))
        return yield* failure("not-editable", "Apply provider-only entries separately.");
      const plan = yield* transcriptRecord.prepare(location.state, operations, originals);
      if (portable) {
        if (plan.unmatched)
          return yield* failure(
            "unknown-entry",
            "A selected entry no longer belongs to this conversation.",
          );
        const size = measureHandoff(location.state, plan, location.providerThread, budget);
        if (size.missingEdit)
          return yield* failure(
            "over-budget",
            `The edited messages need ${size.bytes} bytes. The handoff limit is ${size.budget} bytes.`,
          );
      }
      const choices = input.restoreFiles;
      if (choices?.length && (!portable || !resolveRoots))
        return yield* failure("not-editable", "File recovery requires an immediate timeline edit.");
      const changes =
        choices?.length && resolveRoots
          ? yield* planRecovery(
              yield* resolveRoots(threadId).pipe(
                Effect.mapError(() =>
                  failure("failed", "The file locations could not be verified."),
                ),
              ),
              location.state.turnItems,
              plan.deletedTurnItemIds,
              choices,
            )
          : [];
      yield* prepareWrite(location, threadId);
      const nowMs = yield* Clock.currentTimeMillis;
      const makeCopy = () => copyCurrent(location, threadId, portable);
      const copy =
        portable || path === null
          ? yield* attempt("Saving the original conversation", makeCopy)
          : (yield* attempt("Writing the transcript", (signal) => {
              const values = {
                path,
                expectedRevision: current.revision,
                operations: requested,
                makeCopy,
                signal,
              };
              return writer
                ? applyWithWriter({
                    ...values,
                    writer,
                    nowMs,
                    newId: () => SecureRandom.uuidV4Unsafe(),
                  })
                : applyToFile(values);
            })).copy;
      if (nativeId && !portable) markTranscriptEdited(nativeId);
      const fileKey = changes.length ? digest(copy.id) : undefined;
      const commandId = fileKey
        ? CommandId.make(`server:session-editor-files:${fileKey}`)
        : undefined;
      const record = transcriptRecord
        .record({
          threadId,
          plan,
          ...(commandId ? { commandId } : {}),
          copies: [copy],
          ...(!portable ? { rewrittenProviderId: location.providerThread.id } : {}),
        })
        .pipe(
          Effect.flatMap((recorded) =>
            recorded
              ? Effect.void
              : failure("failed", "The timeline could not be updated. The original is in History."),
          ),
        );
      yield* commandId
        ? withRecoveredFiles(
            changes,
            NodePath.join(copiesDir(threadId), fileKey + ".files"),
            commandId,
            record,
          )
        : record;
      yield* keepChanges(
        threadId,
        copy.id,
        describePlan({ messages: location.state.messages, items: location.state.turnItems }, plan),
      );
      // Editing text preserves timeline order, so its revision needs no second projection read.
      if (portable && operations.length === 1 && operations[0]?._tag === "edit") {
        const item = plan.items[0];
        if (item && current.texts.has(item.id)) {
          current.texts.set(item.id, operations[0].text);
          return { revision: timelineRevision(current.texts), copy };
        }
      }
      const revision =
        portable || path === null
          ? (yield* status(threadId)).revision!
          : yield* currentRevision(location);
      return { revision, copy };
    },
    (effect, input) =>
      executor.withLock(input.threadId, effect).pipe(Effect.tapError(reportFailure("save"))),
  );

  const putBack = Effect.fn("SessionEditor.putBack")(
    function* (input: SessionEditorPutBackInput) {
      const { threadId, copyId } = input;
      const location = yield* locate(threadId);
      const { path, nativeId, state } = location;
      // The rename below checks the file's own revision; the caller's revision covers the entries.
      const fileRevision =
        path === null
          ? null
          : revisionOf(yield* attempt("Reading the revision", () => NodeFSP.stat(path)));
      const revision = yield* currentRevision(location);
      if (input.revision !== undefined && input.revision !== revision)
        return yield* failure("conflict", "The conversation changed since it was read.");
      const portable = copyId.startsWith("timeline.");
      const restoring = (yield* listCopies(threadId, portable ? null : path)).find(
        (copy) => copy.id === copyId,
      );
      if (!restoring)
        return yield* failure("unknown-entry", "That copy does not belong to this conversation.");
      const snapshot = yield* attempt("Reading the saved conversation", async () => {
        const file = NodePath.join(copiesDir(threadId), portable ? copyId : digest(copyId));
        // Timestamped copies predate timeline snapshots. Only those can restore
        // the provider file alone. A missing companion for a new copy is an error.
        if (!portable && /\.\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.editor-copy$/.test(copyId))
          return null;
        return readSnapshot(file);
      });
      if (snapshot && snapshot.lineage !== snapshotOf(state).lineage)
        return yield* failure(
          "conflict",
          "New turns have changed this conversation since the copy was made.",
        );
      yield* prepareWrite(location, threadId);
      const copy = yield* attempt("Saving the current conversation", () =>
        copyCurrent(location, threadId, portable),
      );
      if (!portable && path !== null) {
        yield* attempt("Restoring the copy", (signal) =>
          withPathLock(path, () =>
            replaceFile({
              path,
              expectedRevision: fileRevision!,
              signal,
              write: (temporary) =>
                NodeFSP.copyFile(
                  NodePath.join(NodePath.dirname(path), copyId),
                  temporary,
                  NodeFS.constants.COPYFILE_EXCL,
                ),
            }),
          ),
        );
        if (nativeId) markTranscriptEdited(nativeId);
      }
      yield* keepChanges(threadId, copy.id, [{ _tag: "putBack", to: restoring.createdAt }]);
      if (!snapshot) return { revision: (yield* status(threadId)).revision! };
      const recorded = yield* transcriptRecord.record({
        threadId,
        copies: [copy],
        plan: restorePlan(snapshotOf(state), snapshot),
        ...(!portable ? { rewrittenProviderId: location.providerThread.id } : {}),
      });
      if (!recorded) return yield* failure("failed", "The timeline could not be restored.");
      return { revision: (yield* status(threadId)).revision! };
    },
    (effect, input) =>
      executor.withLock(input.threadId, effect).pipe(Effect.tapError(reportFailure("restore"))),
  );
  const currentRevision = Effect.fn("SessionEditor.currentRevision")(function* ({
    path,
    state,
    writer,
  }: Location) {
    if (path === null) return timelineRevision(timelineOf(state).texts);
    if (writer === undefined)
      return yield* attempt("Reading the revision", () => conversationRevision(path));
    return revisionOf(yield* attempt("Reading the revision", () => NodeFSP.stat(path)));
  });
  const status = Effect.fn("SessionEditor.status")(function* (
    threadId: ThreadId,
    includeRevision = true,
  ) {
    let location = yield* locate(threadId, false);
    if (includeRevision && location.path === null) location = yield* locate(threadId);
    return {
      route: location.route,
      running: location.running,
      revision: includeRevision ? yield* currentRevision(location) : null,
    };
  });
  return SessionEditor.of({
    read,
    readEntry,
    status,
    apply,
    putBack,
  });
});

export const layer = Layer.effect(SessionEditor, make);
