import type { ScopedThreadRef } from "@t3tools/contracts";
import { useEffect, useRef } from "react";
import { AsyncResult } from "effect/reactivity";
import * as Option from "effect/Option";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentThreadStateAtom } from "~/state/threads";

const INTENT_DELAY_MS = 150;
// A tap leaves the row before its click opens the thread, so the hold outlives the pointer.
const RELEASE_DELAY_MS = 1_000;
// Settled rows prefetch in the background so a Done thread is loaded when clicked, not
// loaded by the click. A slow host can take seconds on a cold snapshot; the hover
// prefetch above starts too late for that, so near-viewport settled rows start earlier,
// at most a couple at a time, after the row has settled in view.
const SETTLED_PREFETCH_DELAY_MS = 700;
const SETTLED_PREFETCH_RETRY_MS = 500;
const SETTLED_PREFETCH_MAX_ACTIVE = 2;
const SETTLED_PREFETCH_POLL_MS = 250;

let settledPrefetchesActive = 0;

/**
 * Loads a thread's detail once the pointer rests on its row, or at pointerdown, so the click
 * renders the timeline in its first frame instead of an empty one. The opened thread holds its own
 * subscription, so the row lets go soon after the pointer leaves.
 */
export function useThreadIntentPrefetch(threadRef: ScopedThreadRef) {
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const release = useRef<(() => void) | null>(null);
  const stop = () => {
    clearTimeout(timer.current);
    release.current?.();
    release.current = null;
  };
  const start = () => {
    clearTimeout(timer.current);
    if (release.current !== null) return;
    release.current = appAtomRegistry.mount(
      environmentThreadStateAtom(threadRef.environmentId, threadRef.threadId),
    );
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases a held thread subscription when the row unmounts
  useEffect(
    () => () => {
      clearTimeout(timer.current);
      release.current?.();
      release.current = null;
    },
    [],
  );
  return {
    onPointerEnter: (event: React.PointerEvent) => {
      if (event.pointerType !== "mouse") return;
      clearTimeout(timer.current);
      timer.current = setTimeout(start, release.current === null ? INTENT_DELAY_MS : 0);
    },
    onPointerLeave: () => {
      clearTimeout(timer.current);
      if (release.current !== null) timer.current = setTimeout(stop, RELEASE_DELAY_MS);
    },
    onPointerDown: start,
  };
}

/**
 * While `enabled`, mount a settled thread's detail in the background so opening it
 * renders loaded data. The snapshot survives in the resume cache after release.
 * At most two idle loads run at once; hover intent bypasses the slot queue.
 */
export function useThreadSettledPrefetch(threadRef: ScopedThreadRef, enabled: boolean) {
  const { environmentId, threadId } = threadRef;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mounts the thread subscription while the settled row is near the viewport
  useEffect(() => {
    if (!enabled) return;
    const atom = environmentThreadStateAtom(environmentId, threadId);
    let cancelled = false;
    let releaseMount: (() => void) | null = null;
    let slotHeld = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const releaseSlot = () => {
      if (!slotHeld) return;
      slotHeld = false;
      settledPrefetchesActive -= 1;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    };
    // The slot covers the load, not the mount: once the detail has landed (or failed),
    // the next waiting row may start while this row keeps its snapshot warm.
    const pollLoaded = () => {
      if (cancelled || releaseMount === null) return;
      const result = appAtomRegistry.get(atom);
      const value = AsyncResult.isSuccess(result) ? result.value : null;
      if (
        value !== null &&
        (value.status === "live" || Option.isSome(value.data) || Option.isSome(value.error))
      ) {
        releaseSlot();
        return;
      }
      timer = setTimeout(pollLoaded, SETTLED_PREFETCH_POLL_MS);
    };
    const tryStart = () => {
      if (cancelled || releaseMount !== null) return;
      if (settledPrefetchesActive >= SETTLED_PREFETCH_MAX_ACTIVE) {
        timer = setTimeout(tryStart, SETTLED_PREFETCH_RETRY_MS);
        return;
      }
      settledPrefetchesActive += 1;
      slotHeld = true;
      releaseMount = appAtomRegistry.mount(atom);
      timer = setTimeout(pollLoaded, SETTLED_PREFETCH_POLL_MS);
    };
    timer = setTimeout(tryStart, SETTLED_PREFETCH_DELAY_MS);
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
      releaseMount?.();
      releaseSlot();
    };
  }, [enabled, environmentId, threadId]);
}
