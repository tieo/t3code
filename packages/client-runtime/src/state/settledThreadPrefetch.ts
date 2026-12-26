// oxlint-disable effecttsgo/global-timers -- Prefetch scheduling is driven by row mount and release, outside an Effect runtime.
import * as Option from "effect/Option";

import type { EnvironmentThreadState } from "./threadState.ts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

// A settled row waits a beat before its load starts, so a row sweeping past the
// viewport on scroll does not start a load it will not stay for.
const SETTLED_PREFETCH_DELAY_MS = 700;
// The slot queue retries this often while its slots are taken.
const SETTLED_PREFETCH_RETRY_MS = 500;
// How often a started load checks whether its first page has landed.
const SETTLED_PREFETCH_POLL_MS = 250;
// At most this many background loads run at once, so a list of settled threads
// does not ask a slow host for every snapshot at the same moment.
const SETTLED_PREFETCH_MAX_ACTIVE = 2;
// A load that never lands frees its slot after this long, so one stuck thread
// cannot starve every other row's prefetch. Its mount stays until released.
const SETTLED_PREFETCH_LOAD_TIMEOUT_MS = 30_000;

export interface SettledThreadPrefetcher {
  /**
   * Mounts the thread's state after a short delay, so a settled row's thread is
   * loaded — and live — before it is opened. The slot is freed once the first
   * page lands (or the load times out); the mount is held until the returned
   * release runs, so the caller decides how long the thread stays warm.
   */
  readonly acquire: (ref: ScopedThreadRef) => () => void;
}

/** Whether a background load has landed its first page: live, painted from cache or host, or failed. */
export function settledPrefetchLanded(state: EnvironmentThreadState): boolean {
  return state.status === "live" || Option.isSome(state.data) || Option.isSome(state.error);
}

/**
 * Bounds settled-thread background loads across every row of one client: at most
 * `maxActive` loads start at once, each frees its slot when its first page lands
 * or after the load timeout, and each mount survives until its release runs.
 */
export function createSettledThreadPrefetcher(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly stateAtom: (
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) => Atom.Atom<AsyncResult.AsyncResult<EnvironmentThreadState, unknown>>;
  readonly delayMs?: number;
  readonly retryMs?: number;
  readonly pollMs?: number;
  readonly maxActive?: number;
  readonly loadTimeoutMs?: number;
}): SettledThreadPrefetcher {
  const delayMs = input.delayMs ?? SETTLED_PREFETCH_DELAY_MS;
  const retryMs = input.retryMs ?? SETTLED_PREFETCH_RETRY_MS;
  const pollMs = input.pollMs ?? SETTLED_PREFETCH_POLL_MS;
  const maxActive = input.maxActive ?? SETTLED_PREFETCH_MAX_ACTIVE;
  const loadTimeoutMs = input.loadTimeoutMs ?? SETTLED_PREFETCH_LOAD_TIMEOUT_MS;
  let activeLoads = 0;

  return {
    acquire: (ref) => {
      const atom = input.stateAtom(ref.environmentId, ref.threadId);
      let released = false;
      let releaseMount: (() => void) | null = null;
      let slotHeld = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let loadTimer: ReturnType<typeof setTimeout> | undefined;
      const releaseSlot = () => {
        if (!slotHeld) return;
        slotHeld = false;
        activeLoads -= 1;
        if (timer !== undefined) clearTimeout(timer);
        timer = undefined;
        if (loadTimer !== undefined) clearTimeout(loadTimer);
        loadTimer = undefined;
      };
      const pollLoaded = () => {
        if (released || releaseMount === null) return;
        let landed = true;
        try {
          const result = input.registry.get(atom);
          landed = AsyncResult.isSuccess(result) && settledPrefetchLanded(result.value);
        } catch {
          landed = true;
        }
        if (landed) {
          releaseSlot();
          return;
        }
        timer = setTimeout(pollLoaded, pollMs);
      };
      const tryStart = () => {
        if (released || releaseMount !== null) return;
        if (activeLoads >= maxActive) {
          timer = setTimeout(tryStart, retryMs);
          return;
        }
        activeLoads += 1;
        slotHeld = true;
        releaseMount = input.registry.mount(atom);
        timer = setTimeout(pollLoaded, pollMs);
        loadTimer = setTimeout(() => {
          if (!released && slotHeld) releaseSlot();
        }, loadTimeoutMs);
      };
      timer = setTimeout(tryStart, delayMs);
      return () => {
        if (released) return;
        released = true;
        if (timer !== undefined) clearTimeout(timer);
        timer = undefined;
        releaseMount?.();
        releaseMount = null;
        releaseSlot();
      };
    },
  };
}
