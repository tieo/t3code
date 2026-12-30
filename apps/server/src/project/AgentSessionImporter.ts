import {
  AgentSessionImportProjectChangedError,
  AgentSessionImportProjectNotFoundError,
  AgentSessionScanError,
  AgentSessionSource,
  type AgentSessionImportInput,
  type AgentSessionImportSource,
  type AgentSessionImportResult,
} from "@t3tools/contracts/agentSessions";
import {
  CommandId,
  EventId,
  ProjectId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { DEFAULT_MODEL, DEFAULT_MODEL_BY_PROVIDER } from "@t3tools/contracts/model";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  isRuntimeModeAbove,
} from "@t3tools/contracts/providerPolicy";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ImportedHistory from "../orchestration-v2/importedHistory.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ProviderSessionRuntime from "../persistence/ProviderSessionRuntime.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AgentSessionScanner from "./AgentSessionScanner.ts";
import * as PaseoAgentTitles from "./PaseoAgentTitles.ts";
import * as ProjectService from "./ProjectService.ts";

// Keeps each IN (?) query below SQLite's 32,766 bound-parameter limit.
const THREAD_METADATA_BATCH_SIZE = 10_000;
const IMPORT_EVENT_PREFIX = "agent-session-import:v2";
const CLAUDE_SESSION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type ImportOutcome = "imported" | "existing" | "thread-diverged" | "thread-deleting" | "failed";
type ImportSkipReason =
  | AgentSessionScanner.AgentSessionSkipReason
  | Exclude<ImportOutcome, "imported" | "existing">;

class AgentSessionUnresumableSessionError extends Schema.TaggedError<AgentSessionUnresumableSessionError>()(
  "AgentSessionUnresumableSessionError",
  {
    source: AgentSessionSource,
    providerSessionId: Schema.String,
  },
) {
  override get message(): string {
    return `Session '${this.providerSessionId}' from '${this.source}' cannot be resumed.`;
  }
}

class AgentSessionThreadProjectConflictError extends Schema.TaggedError<AgentSessionThreadProjectConflictError>()(
  "AgentSessionThreadProjectConflictError",
  {
    threadId: ThreadId,
    expectedProjectId: ProjectId,
    actualProjectId: ProjectId,
  },
) {
  override get message(): string {
    return `Imported thread '${this.threadId}' belongs to project '${this.actualProjectId}', not '${this.expectedProjectId}'.`;
  }
}

class AgentSessionThreadModifiedError extends Schema.TaggedError<AgentSessionThreadModifiedError>()(
  "AgentSessionThreadModifiedError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return `Imported thread '${this.threadId}' already contains non-imported activity.`;
  }
}

class NativeHistoryUnsupportedError extends Schema.TaggedError<NativeHistoryUnsupportedError>()(
  "NativeHistoryUnsupportedError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return `The agent of thread '${this.threadId}' cannot load its native session's history.`;
  }
}

// ACP imports read the history while holding the session-mutation lock, and an agent can
// leave session/resume or initialize unanswered. Longer than session/load's own deadline.
const NATIVE_HISTORY_READ_TIMEOUT = "2 minutes";

/**
 * Whether a thread bound to a native session still lacks its native history.
 * Once a turn has run, the native session also holds that turn's messages, so
 * its history can no longer be imported as run-less items.
 */
export function isNativeHistoryPending(input: {
  readonly historyOrigin: OrchestrationV2AppThread["historyOrigin"];
  readonly hasRun: boolean;
}): boolean {
  return input.historyOrigin !== "v1_import" && !input.hasRun;
}

type ScannedOutcome = {
  readonly outcome: AgentSessionScanner.AgentSessionRecentThread;
  /** The folder the scan read, where the session keeps working unless it ran in a worktree. */
  readonly folder: string;
};
type ScannedImportable = ScannedOutcome & {
  readonly outcome: Extract<AgentSessionScanner.AgentSessionRecentThread, { _tag: "Importable" }>;
};

const isImportable = (scanned: ScannedOutcome): scanned is ScannedImportable =>
  scanned.outcome._tag === "Importable";

/** Negative when `left` matters more: more messages the person typed, then the more recent. */
const byImportance = (left: ScannedImportable, right: ScannedImportable) =>
  right.outcome.thread.typedMessageCount - left.outcome.thread.typedMessageCount ||
  right.outcome.thread.updatedAt.localeCompare(left.outcome.thread.updatedAt);

/**
 * Reads every session once and keeps only the `top` most important conversations, less those
 * the project already holds, so a repeated call imports nothing new.
 */
const collectTop = Effect.fnUntraced(function* <E>(
  scanned: Stream.Stream<ScannedOutcome, E>,
  top: number,
) {
  const best: Array<ScannedImportable> = [];
  const rest: Array<ScannedOutcome> = [];
  yield* Stream.runForEach(scanned, (entry) =>
    Effect.sync(() => {
      if (!isImportable(entry)) {
        rest.push(entry);
        return;
      }
      const index = best.findIndex((held) => byImportance(entry, held) < 0);
      if (index === -1) {
        if (best.length < top) best.push(entry);
        return;
      }
      best.splice(index, 0, entry);
      if (best.length > top) best.pop();
    }),
  );
  const held = rest.filter((entry) => entry.outcome._tag === "AlreadyImported").length;
  return { chosen: best.slice(0, Math.max(0, top - held)), rest };
});

const rankedConversation = ({ outcome, folder }: ScannedImportable) => ({
  folder,
  typedMessageCount: outcome.thread.typedMessageCount,
  lastActiveAt: outcome.thread.updatedAt,
  firstTypedMessage: outcome.thread.firstTypedMessage ?? "",
});

const sessionKey = (source: AgentSessionImportSource) =>
  `${source.provider}\0${source.providerSessionId}`;

/**
 * Which of a session's threads is the one it keeps: one not archived, then the one that ran last,
 * then one T3 started, then the one with the most open items, then the oldest.
 */
const byCanonical = (
  left: ProjectionStore.ProjectionNativeSessionThread & { readonly openItemCount?: number },
  right: ProjectionStore.ProjectionNativeSessionThread & { readonly openItemCount?: number },
) =>
  Number(left.archived) - Number(right.archived) ||
  (right.lastRunAt ?? "").localeCompare(left.lastRunAt ?? "") ||
  Number(left.imported) - Number(right.imported) ||
  (right.openItemCount ?? 0) - (left.openItemCount ?? 0) ||
  left.createdAt.localeCompare(right.createdAt) ||
  left.threadId.localeCompare(right.threadId);

function dateTime(value: string): DateTime.Utc {
  return DateTime.makeUnsafe(value);
}

const messageEvents = (input: {
  readonly threadId: ThreadId;
  readonly index: number;
  readonly message: ImportedHistory.ImportedHistoryMessage;
}) => ImportedHistory.importedMessageEvents({ prefix: IMPORT_EVENT_PREFIX, ...input });

const importedContextUsage = (thread: AgentSessionScanner.AgentSessionThread) =>
  thread.contextTokens === null ? null : { usedTokens: thread.contextTokens };

const providerThreadEvent = (
  threadId: ThreadId,
  payload: OrchestrationV2ProviderThread,
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`${IMPORT_EVENT_PREFIX}:provider-thread:${payload.id}`),
  type: "provider-thread.updated",
  threadId,
  driver: payload.driver,
  providerInstanceId: payload.providerInstanceId,
  occurredAt: payload.updatedAt,
  payload,
});

function historyTruncatedEvent(input: {
  readonly threadId: ThreadId;
  readonly at: DateTime.Utc;
  readonly omittedMessageCount: number;
}): OrchestrationV2DomainEvent {
  const { threadId, at, omittedMessageCount } = input;
  return {
    id: EventId.make(`${IMPORT_EVENT_PREFIX}:history-truncated:${threadId}`),
    type: "turn-item.updated",
    threadId,
    occurredAt: at,
    payload: {
      id: TurnItemId.make(`${IMPORT_EVENT_PREFIX}:history-truncated:${threadId}`),
      threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "completed",
      title: null,
      startedAt: at,
      completedAt: at,
      updatedAt: at,
      type: "system_notice",
      message: `${omittedMessageCount} earlier ${omittedMessageCount === 1 ? "message was" : "messages were"} not imported. This thread keeps the first user message and the most recent history. The original session transcript is unchanged.`,
    },
  };
}

const make = Effect.gen(function* () {
  const scanner = yield* AgentSessionScanner.AgentSessionScanner;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projects = yield* ProjectService.ProjectService;
  const eventSink = yield* EventSink.EventSinkV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
  const registry = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const ceiling = settingsService.managedPolicy?.limits?.maxRuntimeMode;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const readPaseoAgentTitles = PaseoAgentTitles.readPaseoAgentTitles().pipe(
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
  );
  // Copies through a staged name, so a resume never reads a half copy; an existing target is
  // never replaced.
  const placeCopy = Effect.fnUntraced(function* (from: string, to: string) {
    if (yield* fileSystem.exists(to)) return;
    const staged = `${to}.import-${process.pid}`;
    yield* fileSystem.copy(from, staged).pipe(
      Effect.andThen(fileSystem.rename(staged, to)),
      Effect.onError(() =>
        fileSystem.remove(staged, { recursive: true, force: true }).pipe(Effect.ignore),
      ),
    );
  });
  // Claude Code finds a session in the projects folder named after the cwd it resumes in. A
  // transcript a Windows agent wrote in WSL sits under its UNC or drive path's folder, so the
  // thread gets a copy where a resume in its project looks, with the session's folder of tool
  // results and subagent transcripts beside it.
  const placeClaudeTranscript = Effect.fn("AgentSessionImporter.placeClaudeTranscript")(
    function* (filePath: string, cwd: string) {
      if (!filePath.endsWith(".jsonl")) return;
      const targetDir = path.join(
        path.dirname(path.dirname(filePath)),
        cwd.replace(/[^a-zA-Z0-9]/g, "-"),
      );
      if (targetDir === path.dirname(filePath)) return;
      yield* fileSystem.makeDirectory(targetDir, { recursive: true });
      const sessionDir = filePath.slice(0, -".jsonl".length);
      if (yield* fileSystem.exists(sessionDir)) {
        yield* placeCopy(sessionDir, path.join(targetDir, path.basename(sessionDir)));
      }
      yield* placeCopy(filePath, path.join(targetDir, path.basename(filePath)));
    },
    (effect, filePath) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("an imported Claude session cannot be resumed from its project", {
            filePath,
            cause: Cause.pretty(cause),
          }),
        ),
      ),
  );
  const sessionDriver = (source: AgentSessionImportSource) =>
    ProviderDriverKind.make(source.provider);
  // Pi resumes by session file path; its session UUID only names the thread.
  const nativeIdOf = (source: AgentSessionImportSource) =>
    source.provider === "pi" ? source.filePath : source.providerSessionId;
  /**
   * The thread a session belongs to. Every instance of a driver shares it, since seat homes can
   * share one projects folder and a seat move takes the session along: an instance only names
   * where the transcript was found.
   */
  const sessionThread = (source: AgentSessionImportSource) =>
    projections
      .listNativeSessionThreads({
        driver: sessionDriver(source),
        providerInstanceId: source.providerInstanceId,
        sessionId: source.providerSessionId,
        nativeId: nativeIdOf(source),
      })
      .pipe(
        Effect.map((held) => held.toSorted(byCanonical)[0] ?? null),
        Effect.mapError(
          (cause) => new AgentSessionScanError({ operation: "read-projects", cause }),
        ),
      );
  // A session T3 already continued changes its transcript, so the transcript no longer matches
  // the imported one; its thread has runs and holds that session already. So does a thread T3
  // started for it.
  const heldByThread = (
    outcome: AgentSessionScanner.AgentSessionRecentThread,
  ): Effect.Effect<AgentSessionScanner.AgentSessionRecentThread, AgentSessionScanError> =>
    outcome._tag !== "Importable"
      ? Effect.succeed(outcome)
      : sessionThread(outcome.source).pipe(
          Effect.map((held): AgentSessionScanner.AgentSessionRecentThread =>
            held !== null && (held.runCount > 0 || !held.imported)
              ? { _tag: "AlreadyImported", source: outcome.source }
              : outcome,
          ),
        );
  const scanFolders = (
    folders: ReadonlyArray<string>,
    completedSources: ReadonlyArray<AgentSessionImportSource>,
    options: { readonly includeOlder: boolean; readonly unbounded?: boolean },
  ): Stream.Stream<ScannedOutcome, AgentSessionScanError> =>
    Stream.fromIterable(folders).pipe(
      Stream.flatMap((folder) =>
        scanner
          .recentThreads(folder, completedSources, options)
          .pipe(
            Stream.mapEffect((outcome) =>
              heldByThread(outcome).pipe(Effect.map((held) => ({ outcome: held, folder }))),
            ),
          ),
      ),
    );

  // What an import would bring in, importing nothing; `importedCount` is that count.
  const countImportable = Effect.fnUntraced(function* (
    folders: ReadonlyArray<string>,
    completedSources: ReadonlyArray<AgentSessionImportSource>,
    includeOlder: boolean | undefined,
    top: number | undefined,
  ) {
    if (top !== undefined) {
      const { chosen, rest } = yield* collectTop(
        scanFolders(folders, completedSources, { includeOlder: true, unbounded: true }),
        top,
      );
      return {
        importedCount: chosen.length,
        skippedCount: rest.filter((entry) => entry.outcome._tag === "Skipped").length,
        ranked: chosen.map(rankedConversation),
      } satisfies AgentSessionImportResult;
    }
    let wouldImport = 0;
    let unreadable = 0;
    yield* Stream.runForEach(
      scanFolders(folders, completedSources, {
        includeOlder: includeOlder === true,
        // A bulk import repeats until none is left, so its count covers every batch.
        unbounded: includeOlder === true,
      }),
      ({ outcome }) =>
        Effect.sync(() => {
          if (outcome._tag === "Importable") wouldImport += 1;
          if (outcome._tag === "Skipped") unreadable += 1;
        }),
    );
    return {
      importedCount: wouldImport,
      skippedCount: unreadable,
    } satisfies AgentSessionImportResult;
  });

  /** Counts a folder's sessions that would import into a project made for it. */
  const countFolderSessions = Effect.fn("AgentSessionImporter.countFolderSessions")(
    function* (input: {
      readonly workspaceRoot: string;
      readonly includeOlder?: boolean;
      readonly top?: number;
    }) {
      return yield* countImportable([input.workspaceRoot], [], input.includeOlder, input.top);
    },
  );

  const importRecentAgentThreads = Effect.fn("importRecentAgentThreadsV2")(function* (
    input: AgentSessionImportInput,
  ) {
    const project = yield* projects.getById(input.projectId).pipe(
      Effect.mapError((cause) => new AgentSessionScanError({ operation: "read-projects", cause })),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(new AgentSessionImportProjectNotFoundError({ projectId: input.projectId })),
          onSome: Effect.succeed,
        }),
      ),
    );
    if (
      input.expectedWorkspaceRoot !== undefined &&
      normalizeProjectPathForComparison(project.workspaceRoot) !==
        normalizeProjectPathForComparison(input.expectedWorkspaceRoot)
    ) {
      return yield* new AgentSessionImportProjectChangedError({ projectId: input.projectId });
    }
    // Imports run in full access, except under a policy ceiling: then in the project's default,
    // which the policy keeps under it, so imported threads never sit above the ceiling.
    const runtimeMode =
      ceiling === undefined
        ? DEFAULT_RUNTIME_MODE
        : yield* settingsService.getSettings.pipe(
            Effect.mapError(
              (cause) => new AgentSessionScanError({ operation: "read-settings", cause }),
            ),
            Effect.map((settings) => {
              const mode = resolveProjectSettings(settings, input.projectId, project).settings
                .defaultRuntimeMode;
              return isRuntimeModeAbove(mode, ceiling) ? ceiling : mode;
            }),
          );
    const runtimeRows = yield* runtimes
      .list()
      .pipe(
        Effect.mapError(
          (cause) => new AgentSessionScanError({ operation: "read-projects", cause }),
        ),
      );
    // The thread's project owns its transcripts: a linked worktree import records the worktree as cwd.
    // A deleted thread's transcripts are not imported any more, so the scan reads them again.
    // A session keeps one thread across instances, whichever instance's home a transcript is in.
    const sessionThreads = new Map<string, ThreadId>();
    const importedRows = runtimeRows.flatMap((runtime) => {
      const sources = AgentSessionScanner.decodeImportedTranscriptPayload(
        runtime.runtimePayload,
      ).pipe(
        Option.flatMapNullishOr((payload) => payload.importedTranscripts),
        Option.getOrElse(() => []),
      );
      return sources.length === 0 ? [] : [{ threadId: runtime.threadId, sources }];
    });
    const completedSources: Array<(typeof importedRows)[number]["sources"][number]> = [];
    for (let offset = 0; offset < importedRows.length; offset += THREAD_METADATA_BATCH_SIZE) {
      const batch = importedRows.slice(offset, offset + THREAD_METADATA_BATCH_SIZE);
      const threads = yield* orchestrator
        .getThreadLinkMetadata(batch.map(({ threadId }) => threadId))
        .pipe(
          Effect.mapError(
            (cause) => new AgentSessionScanError({ operation: "read-projects", cause }),
          ),
        );
      for (const { threadId, sources } of batch) {
        if (threads[threadId]?.projectId !== input.projectId) continue;
        for (const source of sources) {
          sessionThreads.set(sessionKey(source), threadId);
          completedSources.push(source);
        }
      }
    }
    const folders = input.folders ?? [project.workspaceRoot];
    if (input.dryRun === true) {
      return yield* countImportable(folders, completedSources, input.includeOlder, input.top);
    }
    const projectRoot = normalizeProjectPathForComparison(project.workspaceRoot);
    // Read once, and only when a thread is created.
    const paseoTitles = yield* Effect.cached(readPaseoAgentTitles);
    // A session picked by `top` is one the user means to work in, so it arrives active; any
    // other import brings back history the user did not pick, so it arrives settled.
    const arrivesSettled = input.top === undefined;
    let importedCount = 0;
    let skippedCount = 0;
    const skipped = new Map<ImportSkipReason, number>();
    const skip = (reason: ImportSkipReason) => {
      skippedCount += 1;
      skipped.set(reason, (skipped.get(reason) ?? 0) + 1);
    };

    const importOutcome = Effect.fnUntraced(function* ({ outcome, folder }: ScannedOutcome) {
      if (outcome._tag === "Skipped") {
        skip(outcome.reason);
        return;
      }
      const source = outcome.source;
      const key = sessionKey(source);
      if (outcome._tag === "AlreadyImported") {
        if (!sessionThreads.has(key)) {
          const held = yield* sessionThread(source).pipe(Effect.orElseSucceed(() => null));
          if (held !== null) sessionThreads.set(key, held.threadId);
        }
        return;
      }
      if (outcome._tag === "Duplicate") {
        const held = sessionThreads.get(key);
        if (held !== undefined) {
          yield* runtimes.recordImportedTranscript({ threadId: held, source }).pipe(Effect.ignore);
        }
        return;
      }
      // A run-less import found under another instance takes this transcript's changes.
      const held = yield* sessionThread(source).pipe(Effect.orElseSucceed(() => null));
      const threadId =
        held?.threadId ??
        ThreadId.make(`import:${source.providerInstanceId}:${source.providerSessionId}`);

      const imported: ImportOutcome = yield* Effect.gen(function* () {
        const thread = outcome.thread;
        if (
          thread.source === "claudeAgent" &&
          !CLAUDE_SESSION_ID_PATTERN.test(thread.providerSessionId)
        ) {
          return yield* new AgentSessionUnresumableSessionError({
            source: thread.source,
            providerSessionId: thread.providerSessionId,
          });
        }
        const driver = ProviderDriverKind.make(thread.source);
        const nativeThreadId = nativeIdOf(source);
        // A session from another checkout of the repository keeps working in that checkout.
        const checkout =
          outcome.worktree?.path ??
          (normalizeProjectPathForComparison(folder) === projectRoot ? null : folder);
        const cwd = checkout ?? project.workspaceRoot;
        const persistRuntime = (
          thread.source === "claudeAgent" && outcome.windowsCwd
            ? placeClaudeTranscript(source.filePath, cwd)
            : Effect.void
        ).pipe(
          Effect.andThen(
            runtimes.upsert({
              threadId,
              providerName: driver,
              providerInstanceId: thread.providerInstanceId,
              adapterKey: driver,
              runtimeMode,
              status: "stopped",
              lastSeenAt: thread.updatedAt,
              resumeCursor: outcome.resumeFromHistory
                ? null
                : thread.source === "claudeAgent"
                  ? { threadId, resume: thread.providerSessionId }
                  : { threadId: nativeThreadId },
              runtimePayload: { cwd },
            }),
          ),
        );
        const existing = yield* Effect.option(orchestrator.getThreadRecords(threadId, []));
        if (Option.isSome(existing)) {
          // A deleted thread is created again below, in the project that imports it now.
          if (
            existing.value.thread.deletedAt === null &&
            existing.value.thread.projectId !== input.projectId
          ) {
            return yield* new AgentSessionThreadProjectConflictError({
              threadId,
              expectedProjectId: input.projectId,
              actualProjectId: existing.value.thread.projectId,
            });
          }
          if (existing.value.thread.historyOrigin !== "v1_import") {
            return yield* new AgentSessionThreadModifiedError({ threadId });
          }
        }
        if (Option.isSome(existing) && existing.value.thread.deletedAt === null) {
          // A transcript can change after the import. A thread without runs holds only
          // imported history, so it takes the changed messages; record the transcript
          // only once the thread holds exactly its messages.
          const current = yield* threadCommands.withLock(
            threadId,
            Effect.gen(function* () {
              const {
                thread: lockedThread,
                messages: stored,
                runs,
                providerThreads,
              } = yield* orchestrator.getThreadRecords(threadId, [
                "messages",
                "runs",
                "providerThreads",
              ]);
              if (lockedThread.deletedAt !== null || lockedThread.historyOrigin !== "v1_import") {
                return "thread-diverged" as const;
              }
              const changed = thread.messages.flatMap((message, index) =>
                stored[index]?.role === message.role && stored[index]?.text === message.text
                  ? []
                  : messageEvents({ threadId, index, message }),
              );
              // Import event ids name a message slot, and a slot's later revisions need their own.
              const writeRevision = Effect.fnUntraced(function* (
                events: ReadonlyArray<OrchestrationV2DomainEvent>,
              ) {
                if (events.length === 0) return;
                yield* eventSink.write({
                  events: yield* Effect.forEach(events, (event) =>
                    Effect.map(idAllocator.allocate.event({ threadId }), (id) => ({
                      ...event,
                      id,
                    })),
                  ),
                });
              });
              // Turns run here measure the context themselves.
              const contextUsage = providerThreads
                .filter(
                  (providerThread) =>
                    runs.length === 0 &&
                    providerThread.id === lockedThread.activeProviderThreadId &&
                    (providerThread.contextUsage?.usedTokens ?? null) !== thread.contextTokens,
                )
                .map((providerThread) =>
                  providerThreadEvent(threadId, {
                    ...providerThread,
                    contextUsage: importedContextUsage(thread),
                    updatedAt: dateTime(thread.updatedAt),
                  }),
                );
              if (changed.length === 0 && stored.length === thread.messages.length) {
                yield* writeRevision(contextUsage);
                yield* persistRuntime;
                yield* runtimes.recordImportedTranscript({ threadId, source });
                return "imported" as const;
              }
              if (runs.length > 0) {
                // Turns run here shift positions against a capped transcript window, so match
                // by content: only a transcript message the thread lacks counts as skipped.
                const unmatched = new Map<string, number>();
                for (const { role, text } of stored) {
                  const key = `${role}:${text}`;
                  unmatched.set(key, (unmatched.get(key) ?? 0) + 1);
                }
                const holdsAll = thread.messages.every(({ role, text }) => {
                  const key = `${role}:${text}`;
                  const left = unmatched.get(key) ?? 0;
                  unmatched.set(key, left - 1);
                  return left > 0;
                });
                return holdsAll ? ("existing" as const) : ("thread-diverged" as const);
              }
              if (stored.length > thread.messages.length) return "thread-diverged" as const;
              yield* writeRevision([
                ...(thread.omittedMessageCount > 0
                  ? [
                      historyTruncatedEvent({
                        threadId,
                        at: lockedThread.createdAt,
                        omittedMessageCount: thread.omittedMessageCount,
                      }),
                    ]
                  : []),
                ...changed,
                ...contextUsage,
              ]);
              yield* persistRuntime;
              yield* runtimes.recordImportedTranscript({ threadId, source });
              return "imported" as const;
            }),
          );
          if (current !== "imported") return current;
          sessionThreads.set(key, threadId);
          return "existing" as const;
        }

        const model = thread.model ?? DEFAULT_MODEL_BY_PROVIDER[driver] ?? DEFAULT_MODEL;
        const providerThreadId = idAllocator.derive.providerThread({
          driver,
          providerInstanceId: thread.providerInstanceId,
          nativeThreadId,
        });
        const createdAt = dateTime(thread.createdAt);
        const updatedAt = dateTime(thread.updatedAt);
        const title =
          (yield* paseoTitles).get(thread.providerSessionId) ??
          PaseoAgentTitles.withoutForkSuffix(thread.title);
        const appThread: OrchestrationV2AppThread = {
          createdBy: "system",
          creationSource: "server",
          id: threadId,
          projectId: input.projectId,
          title: title === "" ? "Untitled thread" : title,
          providerInstanceId: thread.providerInstanceId,
          modelSelection: { instanceId: thread.providerInstanceId, model },
          importedModelSelection: true,
          runtimeMode,
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          branch: outcome.worktree?.branch ?? null,
          worktreePath: checkout,
          linkedPullRequest: null,
          branchPullRequest: null,
          activeProviderThreadId: providerThreadId,
          historyOrigin: "v1_import",
          lineage: {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: threadId,
          },
          forkedFrom: null,
          createdAt,
          updatedAt,
          archivedAt: null,
          settledOverride: arrivesSettled ? "settled" : null,
          settledAt: arrivesSettled ? updatedAt : null,
          unsettledAt: null,
          snoozedUntil: null,
          snoozedAt: null,
          pinnedAt: null,
          pinOrderKey: null,
          activeOrderKey: null,
          lastVisitedAt: null,
          deletedAt: null,
        };
        const providerThread: OrchestrationV2ProviderThread = {
          id: providerThreadId,
          driver,
          providerInstanceId: thread.providerInstanceId,
          providerSessionId: null,
          appThreadId: threadId,
          ownerNodeId: null,
          nativeThreadRef: outcome.resumeFromHistory
            ? null
            : { driver, nativeId: nativeThreadId, strength: "strong" },
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          contextUsage: importedContextUsage(thread),
          pendingBackgroundTasks: [],
          createdAt,
          updatedAt,
        };

        const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
          {
            id: EventId.make(`${IMPORT_EVENT_PREFIX}:thread:${threadId}:created`),
            type: "thread.created",
            threadId,
            providerInstanceId: thread.providerInstanceId,
            occurredAt: createdAt,
            payload: appThread,
          },
          ...(thread.omittedMessageCount > 0
            ? [
                historyTruncatedEvent({
                  threadId,
                  at: createdAt,
                  omittedMessageCount: thread.omittedMessageCount,
                }),
              ]
            : []),
          ...thread.messages.flatMap((message, index) =>
            messageEvents({ threadId, index, message }),
          ),
          {
            id: EventId.make(`${IMPORT_EVENT_PREFIX}:provider-thread:${providerThreadId}`),
            type: "provider-thread.updated",
            threadId,
            driver,
            providerInstanceId: thread.providerInstanceId,
            occurredAt: updatedAt,
            payload: providerThread,
          },
        ];
        // A deleted thread comes back as its transcript alone. Finish its purge, then create
        // it again in the tombstone: clients reload a thread whose replay holds a creation.
        const committed = Option.isNone(existing)
          ? yield* eventSink.write({ unlessNativeThreadOwned: providerThread, events })
          : yield* threadCommands.withLock(
              threadId,
              Effect.gen(function* () {
                yield* maintenance.purgeDeletedThread(threadId);
                // The purge leaves a thread that a live fork still shows or that queued teardown
                // still reads; its title marks one that ran. That teardown works by thread id,
                // so it must not find the thread restored.
                const kept = yield* orchestrator.getThreadRecords(threadId, []);
                if (
                  kept.thread.deletedAt === null ||
                  kept.thread.title !== ProjectionMaintenance.DELETED_THREAD_TITLE
                ) {
                  return null;
                }
                // The tombstone keeps the first import's creation event, and its id with it.
                return yield* eventSink.write({
                  unlessNativeThreadOwned: providerThread,
                  events: yield* Effect.forEach(events, (event) =>
                    Effect.map(idAllocator.allocate.event({ threadId }), (id) => ({
                      ...event,
                      id,
                    })),
                  ),
                });
              }),
            );
        if (committed === null) return "thread-deleting" as const;
        if (committed.length === 0) return "existing" as const;
        yield* persistRuntime;
        yield* runtimes.recordImportedTranscript({ threadId, source });
        return "imported" as const;
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not import an agent session", {
            provider: outcome.thread.source,
            sessionId: outcome.thread.providerSessionId,
            cause,
          }).pipe(Effect.as("failed" as const)),
        ),
      );
      if (imported === "imported") {
        sessionThreads.set(key, threadId);
        importedCount += 1;
      } else if (imported !== "existing") {
        skip(imported);
      }
    });

    const logSkipped = Effect.suspend(() =>
      skippedCount === 0
        ? Effect.void
        : Effect.logWarning("Skipped agent sessions during import", {
            projectId: input.projectId,
            skipped: Object.fromEntries(skipped),
          }),
    );

    if (input.top === undefined) {
      yield* Stream.runForEach(
        scanFolders(folders, completedSources, { includeOlder: input.includeOlder === true }),
        importOutcome,
      );
      yield* logSkipped;
      return { importedCount, skippedCount } satisfies AgentSessionImportResult;
    }
    const { chosen, rest } = yield* collectTop(
      scanFolders(folders, completedSources, { includeOlder: true, unbounded: true }),
      input.top,
    );
    // Imports before duplicates, so a copy of an imported session records its transcript.
    yield* Effect.forEach(
      [
        ...rest.filter((entry) => entry.outcome._tag !== "Duplicate"),
        ...chosen,
        ...rest.filter((entry) => entry.outcome._tag === "Duplicate"),
      ],
      importOutcome,
      { discard: true },
    );
    yield* logSkipped;
    return {
      importedCount,
      skippedCount,
      ranked: chosen.map(rankedConversation),
    } satisfies AgentSessionImportResult;
  });

  /**
   * Loading a native session replays its history only into the adapter's own
   * snapshot, so copy that snapshot into the thread as run-less history. The
   * `v1_import` origin keeps it in forks and marks the import done, so a call
   * after a failed read repairs the thread and any later call does nothing.
   */
  const importNativeHistory = Effect.fn("importNativeHistoryV2")(function* (input: {
    readonly threadId: ThreadId;
    readonly workspaceRoot: string;
  }) {
    const pendingThread = Effect.map(
      orchestrator.getThreadRecords(input.threadId, ["providerThreads", "runs"]),
      (records) =>
        records.thread.deletedAt === null &&
        isNativeHistoryPending({
          historyOrigin: records.thread.historyOrigin,
          hasRun: records.runs.length > 0,
        })
          ? records
          : null,
    );
    // Thread commands write whole thread rows, so hold their lock from the
    // re-read through the write to keep both this marker and their changes.
    const commit = (messages: ReadonlyArray<ImportedHistory.ImportedHistoryMessage>) =>
      threadCommands.withLock(
        input.threadId,
        Effect.gen(function* () {
          const current = yield* pendingThread;
          if (current === null) return 0;
          yield* eventSink.write({
            events: [
              ...messages.flatMap((message, index) =>
                messageEvents({ threadId: input.threadId, index, message }),
              ),
              {
                id: EventId.make(`${IMPORT_EVENT_PREFIX}:thread:${input.threadId}:native-history`),
                type: "thread.metadata-updated",
                threadId: input.threadId,
                providerInstanceId: current.thread.providerInstanceId,
                occurredAt: yield* DateTime.now,
                payload: { ...current.thread, historyOrigin: "v1_import" },
              },
            ],
          });
          return messages.length;
        }),
      );
    const records = yield* pendingThread;
    if (records === null) return 0;
    const { thread, providerThreads } = records;
    const providerThread = providerThreads.find(
      (candidate) => candidate.appThreadId === input.threadId && candidate.nativeThreadRef !== null,
    );
    const nativeThreadId = providerThread?.nativeThreadRef?.nativeId;
    if (providerThread === undefined || nativeThreadId == null) return 0;
    const providerSessionId = yield* idAllocator.allocate.providerSession({
      providerInstanceId: providerThread.providerInstanceId,
      threadId: input.threadId,
    });
    // The registry admits this open against sign-in changes, like any other open.
    const adapter = yield* registry.get(thread.modelSelection.instanceId);
    const snapshot = yield* adapter
      .openSession({
        threadId: input.threadId,
        providerSessionId,
        modelSelection: thread.modelSelection,
        runtimePolicy: {
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          cwd: thread.worktreePath ?? input.workspaceRoot,
        },
        initialNativeThreadId: nativeThreadId,
        requireExistingSession: true,
        ...(providerThread.nativeMetadata?.itemIdentityVersion === undefined
          ? {}
          : {
              initialProviderItemIdentityVersion: providerThread.nativeMetadata.itemIdentityVersion,
            }),
      })
      .pipe(
        Effect.flatMap(
          Effect.fnUntraced(function* (session) {
            // session/resume replays nothing, so its empty snapshot is not an empty conversation.
            if (!session.providerSession.capabilities.threads.canReadThreadSnapshot) {
              return yield* new NativeHistoryUnsupportedError({ threadId: input.threadId });
            }
            return yield* session.readThreadSnapshot({ providerThread });
          }),
        ),
        Effect.timeout(NATIVE_HISTORY_READ_TIMEOUT),
        Effect.scoped,
      );
    const reasoningIds = new Set(snapshot.reasoningMessageIds);
    const messages = snapshot.messages.flatMap((message) =>
      (message.role === "user" || message.role === "assistant") && message.text.trim() !== ""
        ? [
            {
              role: reasoningIds.has(message.id) ? ("reasoning" as const) : message.role,
              text: message.text,
              createdAt: DateTime.formatIso(message.createdAt),
            },
          ]
        : [],
    );
    // Loading the session can take a while, and the thread is usable meanwhile.
    return yield* commit(messages);
  });

  return {
    importRecentAgentThreads,
    importNativeHistory,
    countFolderSessions,
    scan: scanner.scan,
  };
});

type AgentSessionImporterShape = Effect.Success<typeof make>;

export class AgentSessionImporter extends Context.Service<
  AgentSessionImporter,
  AgentSessionImporterShape
>()("t3/project/AgentSessionImporter") {}

export const layer = Layer.effect(AgentSessionImporter, make);

/**
 * Keeps one thread per native session: imports that never ran are archived and their open items
 * move over. A copy that ran is never archived; several such copies raise one question instead.
 * Each copy and question is done once recorded, so an unarchive sticks and a crash resumes.
 */
export const repairSessionThreads = Effect.fn("AgentSessionImporter.repairSessionThreads")(
  function* () {
    const sql = yield* SqlClient.SqlClient;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    // A fork-only table, kept out of the numbered migrations so upstream's numbering never collides.
    yield* sql`
      CREATE TABLE IF NOT EXISTS session_thread_repairs (
        thread_id TEXT PRIMARY KEY, kept_thread_id TEXT NOT NULL, outcome TEXT NOT NULL,
        repaired_at TEXT NOT NULL
      )
    `;
    const recorded = new Map(
      (yield* sql<{
        readonly thread_id: string;
        readonly outcome: string;
      }>`SELECT thread_id, outcome FROM session_thread_repairs`).map((row) => [
        row.thread_id,
        row.outcome,
      ]),
    );
    const isDone = (key: string) => {
      const outcome = recorded.get(key);
      return outcome !== undefined && outcome !== "refused";
    };
    const now = yield* DateTime.now;
    const record = (
      key: string,
      keptThreadId: ThreadId,
      outcome: "archived" | "kept" | "asked" | "refused",
    ) =>
      sql`
        INSERT OR REPLACE INTO session_thread_repairs ${sql.insert({
          thread_id: key,
          kept_thread_id: keptThreadId,
          outcome,
          repaired_at: DateTime.formatIso(now),
        })}
      `;
    const held = yield* projections.listNativeSessionThreads();
    const sessions = Map.groupBy(held, (thread) =>
      JSON.stringify([thread.driver, thread.scopeInstanceId ?? "", thread.sessionId]),
    );
    let archivedCount = 0;
    let reportedCount = 0;
    for (const [sessionKey, threads] of sessions) {
      const questionKey = `question:${sessionKey}`;
      const ran = threads.filter((thread) => thread.runCount > 0 && !thread.archived);
      const asks = ran.length > 1 && !isDone(questionKey);
      // Imports the repair may archive (never ran) or finish (archived by hand or by a crashed start).
      const settle = threads.filter(
        (thread) =>
          thread.imported && !isDone(thread.threadId) && (thread.archived || thread.runCount === 0),
      );
      if (!asks && settle.length === 0) continue;
      const [kept] = threads.toSorted(byCanonical);
      if (kept === undefined) continue;
      if (asks) {
        yield* record(questionKey, kept.threadId, "asked");
        yield* Effect.logWarning("A session runs in several threads that all ran", {
          sessionKey,
          threadIds: ran.map((thread) => thread.threadId),
          keptThreadId: kept.threadId,
        });
        reportedCount += 1;
      }
      for (const extra of settle) {
        const details = {
          driver: extra.driver,
          sessionId: extra.sessionId,
          threadId: extra.threadId,
          keptThreadId: kept.threadId,
        };
        if (extra.threadId === kept.threadId) {
          yield* record(extra.threadId, kept.threadId, "kept");
          continue;
        }
        if (!extra.archived) {
          // Each start dispatches its own command: a refused archive's receipt replays forever.
          const archived = yield* orchestrator
            .dispatch({
              type: "thread.archive",
              commandId: CommandId.make(
                `session-thread-repair:archive:${extra.threadId}:${DateTime.toEpochMillis(now)}`,
              ),
              threadId: extra.threadId,
            })
            .pipe(
              Effect.as(true),
              Effect.catch((cause) =>
                (recorded.get(extra.threadId) === "refused" ? Effect.logDebug : Effect.logWarning)(
                  "Could not archive a second thread of one session; a later start retries",
                  { ...details, cause },
                ).pipe(
                  Effect.andThen(record(extra.threadId, kept.threadId, "refused")),
                  Effect.as(false),
                ),
              ),
            );
          if (!archived) continue;
          archivedCount += 1;
        }
        yield* record(extra.threadId, kept.threadId, "archived");
        yield* Effect.logInfo(
          extra.archived
            ? "Moved the open items of an archived second thread of one session"
            : "Archived a second thread of one session that never ran",
          { ...details },
        );
      }
    }
    return { archivedCount, reportedCount };
  },
);

export const layerSessionThreadRepair = Layer.effectDiscard(
  forkParked(
    repairSessionThreads().pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not repair the threads of sessions imported twice", {
          cause: Cause.pretty(cause),
        }),
      ),
    ),
  ),
);
