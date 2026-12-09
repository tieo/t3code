import {
  canSee,
  seenDwellMs,
  SEEN_VISIBLE_RATIO,
  type ClientInfoItem,
} from "@t3tools/client-runtime/state/info-items";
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

  const attach = (element: HTMLElement | null) => {
    if (element === null || !unseen) return undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries.at(-1);
        if (entry) setInView(entry.isIntersecting && entry.intersectionRatio >= SEEN_VISIBLE_RATIO);
      },
      { threshold: SEEN_VISIBLE_RATIO },
    );
    observer.observe(element);
    return () => {
      observer.disconnect();
      setInView(false);
    };
  };

  const send = useEffectEvent(() => {
    if (item === null || itemKey === null || seenSent.has(itemKey)) return;
    seenSent.add(itemKey);
    void markSeen({
      environmentId: item.environmentId,
      input: { itemIds: [item.itemId] },
    }).then((result) => {
      if (result._tag !== "Failure") return;
      // The next dwell tries again.
      seenSent.delete(itemKey);
      console.warn("Could not mark an info item seen", { itemId: item.itemId });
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
