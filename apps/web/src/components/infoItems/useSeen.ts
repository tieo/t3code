import {
  canSee,
  seenDwellMs,
  SEEN_VISIBLE_RATIO,
  type ClientInfoItem,
} from "@t3tools/client-runtime/state/info-items";
import type { EnvironmentId, InfoItemId } from "@t3tools/contracts";
import { useEffect, useEffectEvent, useState, useSyncExternalStore } from "react";

import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";

function subscribeReadable(listener: () => void) {
  document.addEventListener("visibilitychange", listener);
  window.addEventListener("focus", listener);
  window.addEventListener("blur", listener);
  return () => {
    document.removeEventListener("visibilitychange", listener);
    window.removeEventListener("focus", listener);
    window.removeEventListener("blur", listener);
  };
}

function readable() {
  return canSee({ visible: document.visibilityState === "visible", focused: document.hasFocus() });
}

// Items this window already marked seen, so each goes once per window.
const seenSent = new Set<string>();

/** One observer for every card: a long list would otherwise hold one per card. */
const inViewListeners = new WeakMap<Element, (inView: boolean) => void>();
let sharedObserver: IntersectionObserver | undefined;
function observe(element: Element, listener: (inView: boolean) => void) {
  sharedObserver ??= new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        inViewListeners.get(entry.target)?.(
          entry.isIntersecting && entry.intersectionRatio >= SEEN_VISIBLE_RATIO,
        );
      }
    },
    { threshold: SEEN_VISIBLE_RATIO },
  );
  inViewListeners.set(element, listener);
  sharedObserver.observe(element);
  return () => {
    inViewListeners.delete(element);
    sharedObserver?.unobserve(element);
  };
}

/** Seen items wait a moment and go to their machine together, one call per machine. */
const SEEN_BATCH_MS = 250;
const pendingSeen = new Map<EnvironmentId, Set<InfoItemId>>();
let seenFlush: ReturnType<typeof setTimeout> | undefined;
function queueSeen(
  environmentId: EnvironmentId,
  itemId: InfoItemId,
  flush: (environmentId: EnvironmentId, itemIds: ReadonlyArray<InfoItemId>) => void,
) {
  const ids = pendingSeen.get(environmentId) ?? new Set<InfoItemId>();
  ids.add(itemId);
  pendingSeen.set(environmentId, ids);
  seenFlush ??= setTimeout(() => {
    seenFlush = undefined;
    const batches = [...pendingSeen];
    pendingSeen.clear();
    for (const [machine, itemIds] of batches) flush(machine, [...itemIds]);
  }, SEEN_BATCH_MS);
}

export interface SeenTracker {
  /** Attach to the element that shows the item. */
  readonly attach: (element: HTMLElement | null) => (() => void) | undefined;
  /** On screen and counting: the meter fills over `dwellMs`. */
  readonly dwelling: boolean;
  readonly dwellMs: number;
  /** Not seen yet: the meter shows. */
  readonly unseen: boolean;
}

/**
 * Counts an item as seen once at least half of it stays on screen for its dwell time while the
 * window is visible and focused, then tells its machine once. Seen anywhere is seen here, since
 * the state comes from the server.
 */
export function useSeen(item: ClientInfoItem | null): SeenTracker {
  const unseen = item !== null && (item.state === "stored" || item.state === "delivered");
  const [inView, setInView] = useState(false);
  const pageReadable = useSyncExternalStore(subscribeReadable, readable, () => false);
  const markSeen = useAtomCommand(serverEnvironment.markInfoItemsSeen, { reportFailure: false });
  const dwellMs = item === null ? 0 : seenDwellMs(item.text);
  const dwelling = unseen && inView && pageReadable;
  const itemKey = item === null ? null : `${item.environmentId}\n${item.itemId}`;

  // The React Compiler keeps this ref's identity while `unseen` holds, so a re-render never
  // re-observes the card.
  const attach = (element: HTMLElement | null) => {
    if (element === null || !unseen) return undefined;
    const stop = observe(element, setInView);
    return () => {
      stop();
      setInView(false);
    };
  };

  const send = useEffectEvent(() => {
    if (item === null || itemKey === null || seenSent.has(itemKey)) return;
    seenSent.add(itemKey);
    queueSeen(item.environmentId, item.itemId, (environmentId, itemIds) => {
      void markSeen({ environmentId, input: { itemIds } }).then((result) => {
        if (result._tag !== "Failure") return;
        // The next dwell tries these again.
        for (const itemId of itemIds) seenSent.delete(`${environmentId}\n${itemId}`);
        console.warn("Could not mark info items seen", { environmentId, itemIds });
      });
    });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the dwell is a timer on what the IntersectionObserver and the window's focus report
  useEffect(() => {
    if (!dwelling) return;
    const timer = setTimeout(send, dwellMs);
    return () => clearTimeout(timer);
  }, [dwelling, dwellMs]);

  return { attach, dwelling, dwellMs, unseen };
}
