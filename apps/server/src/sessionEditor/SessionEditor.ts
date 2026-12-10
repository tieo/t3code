// @effect-diagnostics nodeBuiltinImport:off - Copies, locks and the atomic replace are Promise-based file work shared with the stream rewrite.
import {
  SessionEditorError,
  type SessionEditorApplyInput,
  type SessionEditorApplyResult,
  type SessionEditorCopy,
  type SessionEditorPutBackInput,
  type SessionEditorPutBackResult,
  type SessionEditorReadEntryInput,
  type SessionEditorReadEntryResult,
  type SessionEditorReadInput,
  type SessionEditorReadResult,
  type SessionEditorRow,
  type ProviderSessionId,
  type ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import { replaceFile, withPathLock } from "./atomicReplace.ts";
import {
  applyToFile,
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
import { changeRoute, type ChangeRoute } from "./FallbackSession.ts";
import { SessionEditorRecord } from "./TranscriptRecord.ts";

const COPY_SUFFIX = ".editor-copy";

// A turn that is starting, running or waiting on an approval may still write the transcript.
const ACTIVE_RUN_STATUSES: ReadonlySet<string> = new Set([
  "preparing",
  "starting",
  "running",
  "waiting",
]);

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
  const id = `${NodePath.basename(path)}.${DateTime.formatIso(DateTime.nowUnsafe()).replace(/[:.]/g, "-")}${COPY_SUFFIX}`;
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
    ) => Effect.Effect<SessionEditorReadEntryResult, SessionEditorError>;
    readonly apply: (
      input: SessionEditorApplyInput,
    ) => Effect.Effect<SessionEditorApplyResult, SessionEditorError>;
    readonly putBack: (
      input: SessionEditorPutBackInput,
    ) => Effect.Effect<SessionEditorPutBackResult, SessionEditorError>;
    /** Where an apply on this thread writes, whether a turn is running, and the file's revision now. */
    readonly status: (threadId: ThreadId) => Effect.Effect<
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
  const projection = yield* ProjectionStore.ProjectionStoreV2;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const home = yield* HostProcess.HomeDirectory;
  const transcriptRecord = yield* SessionEditorRecord;

  // The signal aborts when the calling fiber is interrupted (a timed-out apply), which stops the write.
  const attempt = <A>(what: string, run: (signal: AbortSignal) => Promise<A>) =>
    Effect.tryPromise({
      try: run,
      catch: (cause) =>
        cause instanceof TranscriptEditRefusal
          ? failure(cause.reason, cause.message)
          : failure("failed", `${what}: ${cause instanceof Error ? cause.message : String(cause)}`),
    });

  // The thread's Claude session, its transcript file, and whether a turn is running.
  const locate = Effect.fn("SessionEditor.locate")(function* (threadId: ThreadId) {
    const state = yield* projection
      .getThreadProjection(threadId)
      .pipe(Effect.mapError((cause) => failure("failed", `Thread not readable: ${cause.message}`)));
    const providerThread = state.providerThreads.find(
      (candidate) => candidate.appThreadId === threadId && candidate.nativeThreadRef?.nativeId,
    );
    const driver = providerThread?.driver;
    const writer = driver === undefined ? undefined : writerForDriver(driver);
    if (
      providerThread === undefined ||
      driver === undefined ||
      (driver !== "claudeAgent" && writer === undefined)
    ) {
      return yield* failure(
        "unsupported-provider",
        "Editing is not supported for this provider yet.",
      );
    }
    const nativeId = providerThread.nativeThreadRef!.nativeId!;
    const running = state.runs.some((run) => ACTIVE_RUN_STATUSES.has(run.status));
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
    if (path === undefined) {
      return yield* failure("no-transcript", "The transcript file of this thread was not found.");
    }
    return {
      path,
      nativeId,
      running,
      driver,
      writer,
      providerSessionId: providerThread.providerSessionId,
    };
  });

  const listCopies = (path: string) =>
    attempt("Listing copies", async (): Promise<ReadonlyArray<SessionEditorCopy>> => {
      const dir = NodePath.dirname(path);
      const prefix = `${NodePath.basename(path)}.`;
      const copies: Array<SessionEditorCopy> = [];
      for (const name of await NodeFSP.readdir(dir)) {
        if (!name.startsWith(prefix) || !name.endsWith(COPY_SUFFIX)) continue;
        const info = await NodeFSP.stat(NodePath.join(dir, name));
        copies.push({
          id: name,
          sizeBytes: info.size,
          createdAt: DateTime.formatIso(
            DateTime.makeUnsafe(info.mtimeMs),
          ) as SessionEditorCopy["createdAt"],
        });
      }
      return copies.toSorted((a, b) => b.createdAt.localeCompare(a.createdAt));
    });

  const read = Effect.fn("SessionEditor.read")(function* (input: SessionEditorReadInput) {
    const { path, writer } = yield* locate(input.threadId);
    if (writer !== undefined) {
      const result = yield* attempt("Reading the transcript", () =>
        readWithWriter(path, writer, input.before),
      );
      const copies = yield* listCopies(path);
      return { ...result, copies };
    }
    return yield* attempt("Reading the transcript", async () => {
      const before = await NodeFSP.stat(path);
      const scan = await scanTranscript(path);
      const callOwner = new Map<string, string>();
      const resultOwner = new Map<string, string>();
      for (const line of scan.lines) {
        if (line.uuid === null) continue;
        for (const id of line.toolUseIds) callOwner.set(id, line.uuid);
        for (const id of line.toolResultIds) resultOwner.set(id, line.uuid);
      }
      const shown = scan.lines.filter(
        (line) =>
          line.kind !== null && line.uuid !== null && line.index < (input.before ?? Infinity),
      );
      const page = shown.slice(-PAGE_SIZE);
      const rows: Array<SessionEditorRow> = page.toReversed().map((line) => ({
        uuid: line.uuid!,
        kind: line.kind!,
        text: line.text,
        textTruncated: line.textTruncated,
        toolName: line.toolName,
        pairUuid:
          line.kind === "tool_call"
            ? (resultOwner.get(line.toolUseIds[0] ?? "") ?? null)
            : line.kind === "tool_result"
              ? (callOwner.get(line.toolResultIds[0] ?? "") ?? null)
              : null,
      }));
      return {
        revision: revisionOf(before),
        rows,
        nextBefore: shown.length > page.length ? page[0]!.index : null,
        unparseableLines: scan.unparseableLines,
        copies: [] as ReadonlyArray<SessionEditorCopy>,
      };
    }).pipe(
      Effect.flatMap((result) =>
        listCopies(path).pipe(Effect.map((copies) => ({ ...result, copies }))),
      ),
    );
  });

  const readEntry = Effect.fn("SessionEditor.readEntry")(function* (
    input: SessionEditorReadEntryInput,
  ) {
    const { path, writer } = yield* locate(input.threadId);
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

  const apply = Effect.fn("SessionEditor.apply")(function* (input: SessionEditorApplyInput) {
    const { path, nativeId, running, writer, providerSessionId } = yield* locate(input.threadId);
    if (running) {
      return yield* failure("running", "The thread has a running turn. Apply when it ends.");
    }
    if (writer === undefined) {
      // A Claude process that keeps background work or a scheduled wakeup is never replaced, so the
      // edit would not reach it.
      if (yield* liveWorkOf(nativeId)) {
        return yield* failure(
          "running",
          "Apply is refused while the agent has background work or a scheduled wakeup.",
        );
      }
    } else {
      yield* endLiveSession(input.threadId, providerSessionId ?? null);
    }
    const applied = yield* attempt("Writing the transcript", (signal) =>
    // T3's own timeline finds the changed messages again by the text they had before the write.
    const originals = new Map<string, string>();
    for (const operation of input.operations) {
      const uuid = operation._tag === "insert" ? operation.afterUuid : operation.uuid;
      if (originals.has(uuid)) continue;
      const text = yield* attempt("Reading the entry", async () =>
        writer === undefined
          ? ((await readEntryText(path, uuid))?.text ?? null)
          : await readEntryWithWriter(path, writer, uuid),
      );
      if (text !== null) originals.set(uuid, text);
    }
    const applied = yield* attempt("Writing the transcript", () =>
    const nowMs = yield* Clock.currentTimeMillis;
    const applied = yield* attempt("Writing the transcript", (signal) =>
      writer === undefined
        ? applyToFile({
            path,
            expectedRevision: input.revision,
            operations: input.operations,
            makeCopy: () => copyBeside(path),
            signal,
          })
        : applyWithWriter({
            path,
            writer,
            expectedRevision: input.revision,
            operations: input.operations,
            makeCopy: () => copyBeside(path),
            nowMs,
            newId: () => SecureRandom.uuidV4Unsafe(),
            signal,
          }),
    );
    markTranscriptEdited(nativeId);
    yield* transcriptRecord.record({
      threadId: input.threadId,
      operations: input.operations,
      originals,
      copies: [applied.copy],
    });
    return applied;
  });

  const putBack = Effect.fn("SessionEditor.putBack")(function* (input: SessionEditorPutBackInput) {
    const { path, nativeId, running, writer, providerSessionId } = yield* locate(input.threadId);
    if (running)
      return yield* failure("running", "The thread has a running turn. Put back when it ends.");
    const prefix = `${NodePath.basename(path)}.`;
    if (
      !input.copyId.startsWith(prefix) ||
      !input.copyId.endsWith(COPY_SUFFIX) ||
      input.copyId.includes("/")
    ) {
      return yield* failure("unknown-entry", "That copy does not belong to this thread.");
    }
    if (writer === undefined) {
      if (yield* liveWorkOf(nativeId)) {
        return yield* failure(
          "running",
          "Put back is refused while the agent has background work or a scheduled wakeup.",
        );
      }
    } else {
      yield* endLiveSession(input.threadId, providerSessionId ?? null);
    }
    const copyPath = NodePath.join(NodePath.dirname(path), input.copyId);
    yield* attempt("Restoring the copy", (signal) =>
      withPathLock(path, async () => {
        // The current file is copied first, so a put back can be put back.
        const before = await NodeFSP.stat(path);
        await copyBeside(path);
        await replaceFile({
          path,
          expectedRevision: revisionOf(before),
          signal,
          write: (temporary) =>
            NodeFSP.copyFile(copyPath, temporary, NodeFS.constants.COPYFILE_EXCL),
        });
      }),
    );
    markTranscriptEdited(nativeId);
    const after = yield* attempt("Reading the revision", () => NodeFSP.stat(path));
    return { revision: revisionOf(after) };
  });

  const status = Effect.fn("SessionEditor.status")(function* (threadId: ThreadId) {
    const { path, running, driver } = yield* locate(threadId);
    const info = yield* attempt("Reading the revision", () => NodeFSP.stat(path));
    return { route: changeRoute(driver), running, revision: revisionOf(info) };
  });

  return SessionEditor.of({ read, readEntry, apply, putBack, status });
});

export const layer = Layer.effect(SessionEditor, make);
