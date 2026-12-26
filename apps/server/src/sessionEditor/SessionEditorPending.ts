import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { forkParked } from "../serverActivation.ts";
import * as SessionEditor from "./SessionEditor.ts";
import * as PendingApply from "./PendingApply.ts";
import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { SessionEditorError, type SessionEditorOperation } from "@t3tools/contracts/sessionEditor";
import type {
  SessionEditorArmApplyInput,
  SessionEditorArmApplyResult,
  SessionEditorGetPendingApplyResult,
} from "@t3tools/contracts/sessionEditorPending";

const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "interrupted",
  "failed",
  "cancelled",
]);

/** How long "now" waits for the stopped turn to leave the running state. */
const STOP_WAIT = Duration.seconds(30);
const STOP_POLL = Duration.millis(200);

export class SessionEditorPending extends Context.Service<
  SessionEditorPending,
  {
    readonly arm: (
      input: SessionEditorArmApplyInput,
    ) => Effect.Effect<SessionEditorArmApplyResult, SessionEditorError>;
    readonly disarm: (
      threadId: ThreadId,
      armId?: string,
    ) => Effect.Effect<boolean, SessionEditorError>;
    readonly get: (
      threadId: ThreadId,
      includeChanges?: boolean,
    ) => Effect.Effect<SessionEditorGetPendingApplyResult, SessionEditorError>;
  }
>()("t3/sessionEditor/SessionEditorPending") {}

const failed = (cause: unknown) =>
  new SessionEditorError({
    reason: "failed",
    detail: cause instanceof Error ? cause.message : String(cause),
  });

const isSessionEditorError = Schema.is(SessionEditorError);

const asPendingError = (cause: unknown) =>
  new PendingApply.PendingApplyError({
    message: isSessionEditorError(cause) ? cause.detail : String(cause),
  });

/**
 * Armed applies: "after this turn" waits for the thread's turn to end, "now" stops the turn first.
 * Entries live in a file so a restart still applies them; `recover` runs once at startup.
 */
const make = Effect.gen(function* () {
  const editor = yield* SessionEditor.SessionEditor;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const clock = yield* Clock.Clock;

  const backend = yield* PendingApply.fileBackend(
    path.join(config.stateDir, "session-editor-pending.json"),
  ).pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.provideService(Path.Path, path));
  const store = yield* PendingApply.makeStore(backend);

  const isTurnRunning = (threadId: ThreadId) =>
    editor.status(threadId, false).pipe(
      Effect.map((status) => status.running),
      // A thread the editor cannot read has no turn to wait for.
      Effect.orElseSucceed(() => false),
    );

  const lastApplied = new Map<ThreadId, string>();
  const pending = PendingApply.make(store, {
    isTurnRunning,
    interruptTurn: Effect.fn("SessionEditorPending.interruptTurn")(function* (threadId) {
      yield* orchestrator
        .dispatch({
          type: "thread.stop",
          commandId: CommandId.make(
            `server:session-editor-stop:${threadId}:${yield* Clock.currentTimeMillis}`,
          ),
          threadId,
          reason: "The session editor applies changes.",
        })
        .pipe(Effect.mapError(asPendingError));
      yield* isTurnRunning(threadId).pipe(
        Effect.flatMap((running) =>
          running
            ? Effect.fail(
                new PendingApply.PendingApplyError({ message: "The turn is still running." }),
              )
            : Effect.void,
        ),
        Effect.retry({
          schedule: Schedule.spaced(STOP_POLL),
          times: Duration.toMillis(STOP_WAIT) / Duration.toMillis(STOP_POLL),
        }),
      );
    }),
    currentRevision: (threadId) =>
      editor.status(threadId).pipe(
        Effect.flatMap((status) =>
          status.revision === null
            ? Effect.fail(new PendingApply.PendingApplyError({ message: "No transcript." }))
            : Effect.succeed(status.revision),
        ),
        Effect.mapError(asPendingError),
      ),
    apply: Effect.fn("SessionEditorPending.apply")(function* (
      entry: PendingApply.PendingApplyEntry,
    ) {
      const operations = entry.changes as ReadonlyArray<SessionEditorOperation>;
      if (
        entry.baseRevision === PendingApply.REVISION_AT_TURN_END &&
        operations.some((operation) => !operation.expected)
      )
        return yield* new PendingApply.PendingApplyError({
          message: "Reopen the editor to verify these changes.",
        });
      const revision =
        entry.baseRevision === PendingApply.REVISION_AT_TURN_END
          ? ((yield* editor.status(entry.threadId)).revision ?? entry.baseRevision)
          : entry.baseRevision;
      yield* editor.apply({
        threadId: entry.threadId,
        revision,
        operations,
      });
      lastApplied.set(entry.threadId, entry.armId);
    }, Effect.mapError(asPendingError)),
    now: () => clock.currentTimeMillisUnsafe(),
  });

  const arm: Context.Service.Shape<typeof SessionEditorPending>["arm"] = Effect.fn(
    "SessionEditorPending.arm",
  )(function* (input) {
    const { running, revision } = yield* editor.status(input.threadId);
    const verifiedByEntry = input.operations.every((operation) => operation.expected);
    if (
      (!running && revision !== input.revision && !verifiedByEntry) ||
      (running && !verifiedByEntry)
    )
      return yield* new SessionEditorError({
        reason: "conflict",
        detail: "Reopen the editor to verify these changes.",
      });
    const outcome = yield* pending
      .arm({
        threadId: input.threadId,
        mode: input.mode,
        changes: input.operations,
        ...(input.expectedArmId !== undefined ? { expectedArmId: input.expectedArmId } : {}),
        baseRevision:
          (input.mode === "after_turn" && running) || verifiedByEntry
            ? PendingApply.REVISION_AT_TURN_END
            : input.revision,
      })
      .pipe(Effect.mapError(failed));
    return {
      armId: outcome.armId,
      fired: outcome._tag === "Fired",
      waitingForTurn: outcome._tag === "Armed" && outcome.waitingForTurn,
      refusedReason: outcome._tag === "Refused" ? outcome.reason : null,
    };
  });

  const get: Context.Service.Shape<typeof SessionEditorPending>["get"] = Effect.fn(
    "SessionEditorPending.get",
  )(function* (threadId, includeChanges) {
    const { route, running } = yield* editor.status(threadId, false);
    const entry = yield* pending.get(threadId).pipe(Effect.mapError(failed));
    return {
      route,
      turnRunning: running,
      ...(lastApplied.has(threadId) ? { lastAppliedArmId: lastApplied.get(threadId)! } : {}),
      pending:
        entry === null
          ? null
          : {
              armId: entry.armId,
              mode: entry.mode,
              state: entry.state,
              reason: entry.reason ?? null,
              operationCount: Array.isArray(entry.changes) ? entry.changes.length : 0,
              armedAt: entry.armedAt,
              ...(includeChanges
                ? { operations: entry.changes as ReadonlyArray<SessionEditorOperation> }
                : {}),
              revision: entry.baseRevision,
            },
    };
  });

  // A turn that ends fires its armed apply once; the store's claim makes a second event a no-op.
  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
      event.type === "run.updated" && TERMINAL_RUN_STATUSES.has(event.payload.status)
        ? pending.onTurnEnded(event.threadId).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("session editor armed apply failed", {
                threadId: event.threadId,
                cause,
              }),
            ),
          )
        : Effect.void,
    ).pipe(
      Effect.catch((cause) => Effect.logWarning("session editor event stream ended", { cause })),
    ),
  );
  yield* forkParked(
    pending
      .recover()
      .pipe(Effect.catch((cause) => Effect.logWarning("session editor recover failed", { cause }))),
  );

  return SessionEditorPending.of({
    arm,
    disarm: Effect.fn("SessionEditorPending.disarm")(
      (threadId: ThreadId, armId?: string) => pending.disarm(threadId, armId),
      Effect.mapError(failed),
    ),
    get,
  });
});

export const layer = Layer.effect(SessionEditorPending, make);
