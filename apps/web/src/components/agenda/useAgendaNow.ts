import { useSyncExternalStore } from "react";

// Wall-clock time re-read every half minute, so rendering stays pure.
const TICK_MS = 30_000;
let nowIso = new Date().toISOString();
const tickListeners = new Set<() => void>();
let tickTimer: ReturnType<typeof setInterval> | undefined;

function subscribeTick(listener: () => void) {
  tickListeners.add(listener);
  tickTimer ??= setInterval(() => {
    nowIso = new Date().toISOString();
    for (const notify of tickListeners) notify();
  }, TICK_MS);
  return () => {
    tickListeners.delete(listener);
    if (tickListeners.size === 0 && tickTimer !== undefined) {
      clearInterval(tickTimer);
      tickTimer = undefined;
    }
  };
}

/** Wall-clock time that moves on the tick, so rendering stays pure. */
export function useAgendaNow(): string {
  return useSyncExternalStore(subscribeTick, () => nowIso);
}
