import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

/**
 * An entry is valid while the thread's version, the newest event sequence of the thread and of
 * every fork source its window inherits from, equals the one read before the build. A version-less
 * thread has no event to key on and is built every time. The build outlives an asker that leaves.
 */
const SNAPSHOT_WINDOW_CACHE_MAX_ENTRIES = 16;
const SNAPSHOT_WINDOW_CACHE_MAX_BYTES = 32 * 1024 * 1024;
/** Windows larger than this are built every time instead of crowding out the rest. */
const SNAPSHOT_WINDOW_CACHE_MAX_ENTRY_BYTES = 8 * 1024 * 1024;
/**
 * Bounds how long a window can miss a projection change that carries no event of its own thread.
 */
const SNAPSHOT_WINDOW_CACHE_TTL_MS = 5 * 60 * 1000;

interface Entry<A> {
  readonly value: A;
  readonly version: string;
  readonly bytes: number;
  readonly storedAt: number;
}

function encodedSizeBytes(value: unknown): number {
  return JSON.stringify(value)?.length ?? 0;
}

/** Every option that shapes the window; a field left out would let two different windows share an entry. */
export function snapshotWindowCacheKey(
  threadId: string,
  options: {
    readonly rowLimit: number;
    readonly userTurnLimit?: number | undefined;
    readonly deferWork?: boolean | string | undefined;
    readonly pruneOffWindowMessages?: boolean | undefined;
    readonly anchorItemId?: string | undefined;
    readonly anchorThreadId?: string | undefined;
    readonly requiredRunId?: string | undefined;
  },
): string {
  return JSON.stringify([
    threadId,
    options.rowLimit,
    options.userTurnLimit ?? null,
    options.deferWork ?? null,
    options.pruneOffWindowMessages ?? null,
    options.anchorItemId ?? null,
    options.anchorThreadId ?? null,
    options.requiredRunId ?? null,
  ]);
}

export function makeSnapshotWindowCache<A, E>(input: {
  readonly maxEntries?: number;
  readonly maxBytes?: number;
  readonly maxEntryBytes?: number;
  readonly ttlMs?: number;
  readonly sizeOf?: (value: A) => number;
}) {
  const maxEntries = input.maxEntries ?? SNAPSHOT_WINDOW_CACHE_MAX_ENTRIES;
  const maxBytes = input.maxBytes ?? SNAPSHOT_WINDOW_CACHE_MAX_BYTES;
  const maxEntryBytes = input.maxEntryBytes ?? SNAPSHOT_WINDOW_CACHE_MAX_ENTRY_BYTES;
  const ttlMs = input.ttlMs ?? SNAPSHOT_WINDOW_CACHE_TTL_MS;
  const sizeOf = input.sizeOf ?? encodedSizeBytes;

  // Map order is recency: a hit moves its entry to the end, eviction takes from the front.
  const entries = new Map<string, Entry<A>>();
  const inflight = new Map<string, Deferred.Deferred<A, E>>();
  let totalBytes = 0;

  const drop = (key: string) => {
    const entry = entries.get(key);
    if (entry === undefined) return;
    entries.delete(key);
    totalBytes -= entry.bytes;
  };

  const overBounds = () => entries.size > maxEntries || totalBytes > maxBytes;

  const store = (key: string, value: A, version: string, now: number) => {
    drop(key);
    const bytes = sizeOf(value);
    if (bytes > maxEntryBytes) return;
    entries.set(key, { value, version, bytes, storedAt: now });
    totalBytes += bytes;
    while (overBounds()) {
      const oldest = entries.keys().next();
      if (oldest.done === true) break;
      drop(oldest.value);
    }
  };

  const get = Effect.fn("ThreadSnapshotWindowCache.get")(function* (
    key: string,
    readVersion: Effect.Effect<string | null, E>,
    build: Effect.Effect<A, E>,
  ) {
    const joined = inflight.get(key);
    if (joined !== undefined) return yield* Deferred.await(joined);

    const version = yield* readVersion;
    if (version === null) return yield* build;
    const now = yield* Clock.currentTimeMillis;
    const cached = entries.get(key);
    if (cached !== undefined) {
      if (cached.version === version && now - cached.storedAt <= ttlMs) {
        entries.delete(key);
        entries.set(key, cached);
        return cached.value;
      }
      drop(key);
    }

    // Another asker may have registered while the version was read.
    const racing = inflight.get(key);
    if (racing !== undefined) return yield* Deferred.await(racing);

    const flight = Deferred.makeUnsafe<A, E>();
    inflight.set(key, flight);
    // The build runs detached: an asker that leaves must not interrupt it for the others.
    yield* build.pipe(
      Effect.onExit((exit) =>
        Effect.gen(function* () {
          inflight.delete(key);
          if (Exit.isSuccess(exit)) store(key, exit.value, version, yield* Clock.currentTimeMillis);
          yield* Deferred.done(flight, exit);
        }),
      ),
      Effect.forkDetach,
    );
    return yield* Deferred.await(flight);
  });

  return { get, stats: () => ({ entries: entries.size, bytes: totalBytes }) };
}
