import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { ThreadId } from "@t3tools/contracts/baseSchemas";

export type ApplyMode = "after_turn" | "now";

/**
 * Base revision of changes that carry a fingerprint per entry: a turn or notice appends to the
 * file, and the changes address entries by id, so the file's revision when they fire is the one
 * to apply against.
 */
export const REVISION_AT_TURN_END = "at-turn-end";

export interface PendingApplyEntry {
  readonly threadId: ThreadId;
  /** Changes in the order the editor made them; opaque to the scheduler, handed back to `apply`. */
  readonly changes: unknown;
  readonly mode: ApplyMode;
  /** Identifies one arming; a second arm replaces it with a new id. */
  readonly armId: string;
  readonly armedAt: number;
  /** Revision of the provider file the changes were read at. */
  readonly baseRevision: string;
  readonly state: "armed" | "firing" | "refused";
  readonly reason?: string;
}

export class PendingApplyError extends Schema.TaggedError<PendingApplyError>()(
  "PendingApplyError",
  { message: Schema.String },
) {}

/** Persistence for armed applies. `load` and `save` must survive a process restart. */
export interface PendingApplyBackend {
  readonly load: Effect.Effect<ReadonlyArray<PendingApplyEntry>, PendingApplyError>;
  readonly save: (
    entries: ReadonlyArray<PendingApplyEntry>,
  ) => Effect.Effect<void, PendingApplyError>;
}

const entriesJson = Schema.fromJsonString(Schema.Array(Schema.Unknown));
const decodeEntryList = Schema.decodeUnknownSync(entriesJson);
const entryShape = Schema.Struct({
  threadId: Schema.String,
  mode: Schema.Literals(["after_turn", "now"]),
  armId: Schema.String,
  armedAt: Schema.Number,
  baseRevision: Schema.String,
  state: Schema.Literals(["armed", "firing", "refused"]),
});
const isEntry = Schema.is(entryShape);
/** Entries that do not have the expected shape are dropped and returned beside the valid ones. */
const decodeEntries = (text: string) => {
  const dropped: Array<unknown> = [];
  const entries = decodeEntryList(text).filter((raw) => {
    const valid = isEntry(raw);
    if (!valid) dropped.push(raw);
    return valid;
  });
  return { entries: entries as unknown as ReadonlyArray<PendingApplyEntry>, dropped };
};
const encodeEntries = Schema.encodeSync(entriesJson);

const asError = (cause: unknown) =>
  new PendingApplyError({ message: cause instanceof Error ? cause.message : String(cause) });

export const memoryBackend = (): PendingApplyBackend => {
  let held: ReadonlyArray<PendingApplyEntry> = [];
  return {
    load: Effect.sync(() => held),
    save: (entries) => Effect.sync(() => void (held = entries)),
  };
};

/** One JSON file, replaced by rename so a crash leaves the old or the new content, never half. */
export const fileBackend = Effect.fn("PendingApply.fileBackend")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const backend: PendingApplyBackend = {
    load: fs.readFileString(file).pipe(
      Effect.flatMap((text) => {
        const { entries, dropped } = decodeEntries(text);
        return dropped.length === 0
          ? Effect.succeed(entries)
          : Effect.logWarning("session editor dropped corrupt pending apply entries", {
              count: dropped.length,
            }).pipe(Effect.as(entries));
      }),
      Effect.catchIf(
        (error) => error._tag === "PlatformError" && error.reason._tag === "NotFound",
        () => Effect.succeed<ReadonlyArray<PendingApplyEntry>>([]),
      ),
      Effect.mapError(asError),
    ),
    save: (entries) =>
      writeFileStringAtomically({
        filePath: file,
        contents: encodeEntries(entries),
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.provideService(HostProcess.Platform, platform),
        Effect.mapError(asError),
      ),
  };
  return backend;
});

export interface PendingApplyStore {
  /** Replaces the thread's entry unless it is firing; returns false then. */
  readonly put: (
    entry: PendingApplyEntry,
    expectedArmId?: string | null,
  ) => Effect.Effect<boolean, PendingApplyError>;
  /** armed to firing, once: the caller that gets the entry may fire it. */
  readonly claim: (
    threadId: ThreadId,
    armId: string,
  ) => Effect.Effect<PendingApplyEntry | null, PendingApplyError>;
  /** Removes the entry (applied) or keeps it as refused with its changes. */
  readonly finish: (
    threadId: ThreadId,
    armId: string,
    outcome: { readonly refused: string } | null,
  ) => Effect.Effect<void, PendingApplyError>;
  readonly get: (threadId: ThreadId) => Effect.Effect<PendingApplyEntry | null, PendingApplyError>;
  readonly remove: (
    threadId: ThreadId,
    armId?: string,
  ) => Effect.Effect<boolean, PendingApplyError>;
  readonly list: () => Effect.Effect<ReadonlyArray<PendingApplyEntry>, PendingApplyError>;
  /** After a restart: an entry left firing never reported back, so it is refused with its changes kept. */
  readonly settleInterrupted: () => Effect.Effect<void, PendingApplyError>;
}

export const makeStore = Effect.fn("PendingApply.makeStore")(function* (
  backend: PendingApplyBackend,
) {
  const lock = yield* Semaphore.make(1);
  const guarded = <A>(
    body: (entries: PendingApplyEntry[]) => { next?: PendingApplyEntry[]; value: A },
  ) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const entries = [...(yield* backend.load)];
        const { next, value } = body(entries);
        if (next !== undefined) yield* backend.save(next);
        return value;
      }),
    );
  const store: PendingApplyStore = {
    put: (entry, expectedArmId) =>
      guarded((entries) => {
        const existing = entries.find((candidate) => candidate.threadId === entry.threadId);
        if (
          existing?.state === "firing" ||
          (expectedArmId !== undefined && (existing?.armId ?? null) !== expectedArmId)
        )
          return { value: false };
        return {
          next: [...entries.filter((candidate) => candidate.threadId !== entry.threadId), entry],
          value: true,
        };
      }),
    claim: (threadId, armId) =>
      guarded((entries) => {
        const existing = entries.find((candidate) => candidate.threadId === threadId);
        if (existing?.armId !== armId || existing.state !== "armed") return { value: null };
        const firing = { ...existing, state: "firing" as const };
        return {
          next: entries.map((candidate) => (candidate === existing ? firing : candidate)),
          value: firing,
        };
      }),
    finish: (threadId, armId, outcome) =>
      guarded((entries) => {
        const existing = entries.find((candidate) => candidate.threadId === threadId);
        if (existing?.armId !== armId) return { value: undefined };
        return {
          next:
            outcome === null
              ? entries.filter((candidate) => candidate !== existing)
              : entries.map((candidate) =>
                  candidate === existing
                    ? { ...existing, state: "refused" as const, reason: outcome.refused }
                    : candidate,
                ),
          value: undefined,
        };
      }),
    get: (threadId) =>
      guarded((entries) => ({
        value: entries.find((candidate) => candidate.threadId === threadId) ?? null,
      })),
    remove: (threadId, armId) =>
      guarded((entries) => {
        const existing = entries.find((candidate) => candidate.threadId === threadId);
        // A firing entry is already being written; removing it would hide the write.
        if (
          existing === undefined ||
          (armId !== undefined && existing.armId !== armId) ||
          existing.state === "firing"
        )
          return { value: false };
        return { next: entries.filter((candidate) => candidate !== existing), value: true };
      }),
    list: () => guarded((entries) => ({ value: entries })),
    settleInterrupted: () =>
      guarded((entries) => ({
        next: entries.map((entry) =>
          entry.state === "firing"
            ? {
                ...entry,
                state: "refused" as const,
                reason:
                  "The server stopped while this was being applied. Check the thread, then apply again.",
              }
            : entry,
        ),
        value: undefined,
      })),
  };
  return store;
});

export interface PendingApplyPorts {
  readonly isTurnRunning: (threadId: ThreadId) => Effect.Effect<boolean>;
  /** Stops the running turn and resolves once the thread is idle. */
  readonly interruptTurn: (threadId: ThreadId) => Effect.Effect<void, PendingApplyError>;
  /** Revision of the provider file now; differs from the entry's `baseRevision` after a conflict. */
  readonly currentRevision: (threadId: ThreadId) => Effect.Effect<string, PendingApplyError>;
  /** The editor's Apply (in place or fallback). A refusal or failure keeps the changes. */
  readonly apply: (entry: PendingApplyEntry) => Effect.Effect<void, PendingApplyError>;
  readonly now: () => number;
}

export type ArmOutcome =
  | { readonly _tag: "Armed"; readonly armId: string; readonly waitingForTurn: boolean }
  | { readonly _tag: "Fired"; readonly armId: string }
  | { readonly _tag: "Refused"; readonly armId: string; readonly reason: string };

export interface PendingApplyServiceShape {
  readonly arm: (input: {
    readonly threadId: ThreadId;
    readonly mode: ApplyMode;
    readonly changes: unknown;
    readonly baseRevision: string;
    readonly expectedArmId?: string | null;
  }) => Effect.Effect<ArmOutcome, PendingApplyError>;
  readonly disarm: (
    threadId: ThreadId,
    armId?: string,
  ) => Effect.Effect<boolean, PendingApplyError>;
  /** Call when a thread's turn ended. */
  readonly onTurnEnded: (threadId: ThreadId) => Effect.Effect<void, PendingApplyError>;
  /** Call once at startup, after the store is open. */
  readonly recover: () => Effect.Effect<void, PendingApplyError>;
  readonly get: (threadId: ThreadId) => Effect.Effect<PendingApplyEntry | null, PendingApplyError>;
}

class PendingApplyService extends Context.Service<PendingApplyService, PendingApplyServiceShape>()(
  "t3/sessionEditor/PendingApply/PendingApplyService",
) {}

const APPLY_TIMEOUT = Duration.seconds(180);

export const make = (
  store: PendingApplyStore,
  ports: PendingApplyPorts,
  options?: { readonly applyTimeout?: Duration.Duration },
) => {
  const applyTimeout = options?.applyTimeout ?? APPLY_TIMEOUT;
  let counter = 0;

  const refuse = (entry: PendingApplyEntry, reason: string) =>
    store
      .finish(entry.threadId, entry.armId, { refused: reason })
      .pipe(Effect.as({ _tag: "Refused", armId: entry.armId, reason } as const));

  /** Writes the claimed entry once, or refuses it and keeps its changes. */
  const fire = Effect.fn("PendingApply.fire")(function* (
    entry: PendingApplyEntry,
    stopped = false,
  ) {
    const claimed = yield* store.claim(entry.threadId, entry.armId);
    if (claimed === null) return null;
    if (yield* ports.isTurnRunning(claimed.threadId))
      return yield* refuse(claimed, "A turn started before the changes were applied.");
    const revision = yield* Effect.result(ports.currentRevision(claimed.threadId));
    if (revision._tag === "Failure") return yield* refuse(claimed, revision.failure.message);
    if (
      !stopped &&
      claimed.baseRevision !== REVISION_AT_TURN_END &&
      revision.success !== claimed.baseRevision
    )
      return yield* refuse(claimed, "The conversation changed since it was read.");
    const written = yield* Effect.result(
      ports.apply(stopped ? { ...claimed, baseRevision: REVISION_AT_TURN_END } : claimed).pipe(
        Effect.timeoutOrElse({
          duration: applyTimeout,
          orElse: () => Effect.fail(new PendingApplyError({ message: "Applying timed out." })),
        }),
      ),
    );
    if (written._tag === "Failure") return yield* refuse(claimed, written.failure.message);
    yield* store.finish(claimed.threadId, claimed.armId, null);
    return { _tag: "Fired", armId: claimed.armId } as const;
  });

  const arm: PendingApplyServiceShape["arm"] = Effect.fn("PendingApply.arm")(function* (input) {
    counter += 1;
    const entry: PendingApplyEntry = {
      threadId: input.threadId,
      changes: input.changes,
      mode: input.mode,
      armId: `${ports.now()}-${counter}`,
      armedAt: ports.now(),
      baseRevision: input.baseRevision,
      state: "armed",
    };
    const stored = yield* store.put(entry, input.expectedArmId);
    if (!stored && input.expectedArmId !== undefined)
      return yield* new PendingApplyError({
        message: "The pending apply changed on another device.",
      });
    if (!stored)
      return {
        _tag: "Refused",
        armId: entry.armId,
        reason: "An apply is already running.",
      } as const;
    const running = yield* ports.isTurnRunning(input.threadId);
    if (input.mode === "after_turn" && running)
      return { _tag: "Armed", armId: entry.armId, waitingForTurn: true } as const;
    if (input.mode === "now" && running) {
      const stopped = yield* Effect.result(ports.interruptTurn(input.threadId));
      if (stopped._tag === "Failure") return yield* refuse(entry, stopped.failure.message);
    }
    const outcome = yield* fire(entry, input.mode === "now" && running);
    return (
      outcome ??
      ({
        _tag: "Refused",
        armId: entry.armId,
        reason: "The pending apply was cancelled or replaced.",
      } as const)
    );
  });

  const onTurnEnded: PendingApplyServiceShape["onTurnEnded"] = Effect.fn(
    "PendingApply.onTurnEnded",
  )(function* (threadId) {
    const entry = yield* store.get(threadId);
    if (entry === null || entry.state !== "armed" || entry.mode !== "after_turn") return;
    yield* fire(entry);
  });

  const recover: PendingApplyServiceShape["recover"] = Effect.fn("PendingApply.recover")(
    function* () {
      yield* store.settleInterrupted();
      for (const entry of yield* store.list()) {
        if (entry.state !== "armed") continue;
        if (yield* ports.isTurnRunning(entry.threadId)) continue;
        yield* fire(entry);
      }
    },
  );

  return PendingApplyService.of({
    arm,
    disarm: Effect.fn("PendingApply.disarm")(function* (threadId, armId) {
      return yield* store.remove(threadId, armId);
    }),
    onTurnEnded,
    recover,
    get: Effect.fn("PendingApply.get")(function* (threadId) {
      return yield* store.get(threadId);
    }),
  });
};
