import { createDeferredStorage } from "~/lib/storage";
import { randomUUID } from "~/lib/utils";

import type { ZenDrafts } from "./zenMachine";

const KEY = "t3code:zen-drafts";
const TAB_KEY = "t3code:zen-tab-id";
const TAB_CHANNEL = "t3code:zen-tabs";
const TAB_LOCK_PREFIX = "t3code:zen-tab:";
const SAVE_AFTER_MS = 300;
const LOCK_RETRY_MS = 20;
const CHANNEL_PROBE_MS = 80;

/**
 * Decides whether drafts read from sessionStorage belong to this tab (a reload or restored closed
 * tab) or were copied from a tab that is still open (a browser tab duplicate). A duplicate starts
 * with a fresh tab id and no drafts, so two live tabs never hold the same pins or typed text.
 */
export function resolveTabDrafts(
  saved: ZenDrafts | null,
  tabId: string | null,
  otherTabAlive: boolean,
  newTabId: () => string,
): { readonly tabId: string; readonly drafts: ZenDrafts | null; readonly duplicated: boolean } {
  if (tabId !== null && otherTabAlive) return { tabId: newTabId(), drafts: null, duplicated: true };
  return { tabId: tabId ?? newTabId(), drafts: saved, duplicated: false };
}

type TabChannelMessage =
  | { readonly type: "who"; readonly tabId: string; readonly from: string }
  | { readonly type: "alive"; readonly tabId: string; readonly from: string };

/**
 * Keeps unsent Zen drafts in sessionStorage per tab. Each tab claims its own tab id via Web Locks
 * (or BroadcastChannel fallback), so duplicating a live tab clears the copied drafts.
 */
export function openZenDraftStore() {
  let session: Storage;
  try {
    session = window.sessionStorage;
  } catch (error) {
    console.error("Zen cannot keep drafts in this tab.", error);
    return null;
  }
  const deferred = createDeferredStorage<ZenDrafts>(
    {
      getItem: (name) => session.getItem(name),
      setItem: (name, text) => {
        try {
          session.setItem(name, text);
        } catch (error) {
          console.error("Zen could not keep what this tab has not sent.", error);
        }
      },
      removeItem: (name) => session.removeItem(name),
    },
    JSON.stringify,
    SAVE_AFTER_MS,
  );

  const instanceId = randomUUID();
  let ownedTabId: string | null = null;
  let releaseLock: (() => void) | null = null;
  let channel: BroadcastChannel | null = null;
  let ready = false;
  let generation = 0;

  const openChannel = () => {
    if (channel !== null || typeof BroadcastChannel === "undefined") return channel;
    try {
      const next = new BroadcastChannel(TAB_CHANNEL);
      next.addEventListener("message", (event: MessageEvent<TabChannelMessage>) => {
        const data = event.data;
        if (
          data?.type === "who" &&
          data.from !== instanceId &&
          ownedTabId !== null &&
          data.tabId === ownedTabId
        ) {
          const reply: TabChannelMessage = { type: "alive", tabId: ownedTabId, from: instanceId };
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel is scoped to the origin
          next.postMessage(reply);
        }
      });
      channel = next;
    } catch {
      channel = null;
    }
    return channel;
  };

  type LockAttempt = "acquired" | "held" | "unavailable";

  const tryAcquireLock = (tabId: string, gen: number): Promise<LockAttempt> => {
    const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
    if (locks === undefined) return Promise.resolve("unavailable");
    return new Promise<LockAttempt>((resolve) => {
      try {
        void locks
          .request(`${TAB_LOCK_PREFIX}${tabId}`, { ifAvailable: true }, (lock) => {
            if (lock === null || gen !== generation) {
              resolve("held");
              return;
            }
            return new Promise<void>((release) => {
              if (gen !== generation) {
                release();
                resolve("held");
                return;
              }
              releaseLock = release;
              resolve("acquired");
            });
          })
          .catch(() => resolve("unavailable"));
      } catch {
        resolve("unavailable");
      }
    });
  };

  const probeChannelAlive = (tabId: string): Promise<boolean> => {
    const bc = openChannel();
    if (bc === null) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (alive: boolean) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        bc.removeEventListener("message", onMessage);
        resolve(alive);
      };
      const onMessage = (event: MessageEvent<TabChannelMessage>) => {
        const data = event.data;
        if (data?.type === "alive" && data.from !== instanceId && data.tabId === tabId)
          finish(true);
      };
      bc.addEventListener("message", onMessage);
      const timer = window.setTimeout(() => finish(false), CHANNEL_PROBE_MS);
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel is scoped to the origin
      bc.postMessage({ type: "who", tabId, from: instanceId } satisfies TabChannelMessage);
    });
  };

  const readRaw = (): ZenDrafts | null => {
    try {
      const raw = session.getItem(KEY);
      return raw === null ? null : (JSON.parse(raw) as ZenDrafts);
    } catch (error) {
      console.error("Zen could not read what this tab had not sent.", error);
      return null;
    }
  };

  const readTabId = (): string | null => {
    try {
      return session.getItem(TAB_KEY);
    } catch {
      return null;
    }
  };

  const writeTabId = (tabId: string) => {
    try {
      session.setItem(TAB_KEY, tabId);
    } catch (error) {
      console.error("Zen could not keep this tab's id.", error);
    }
  };

  const release = () => {
    generation += 1;
    deferred.flush();
    releaseLock?.();
    releaseLock = null;
    ownedTabId = null;
    channel?.close();
    channel = null;
  };

  const claim = async (): Promise<ZenDrafts | null> => {
    release();
    const gen = generation;
    const savedTabId = readTabId();
    const saved = readRaw();
    const hasLocks = typeof navigator !== "undefined" && navigator.locks !== undefined;
    let locksWorking = hasLocks;
    let otherTabAlive = false;
    if (savedTabId !== null) {
      if (hasLocks) {
        let attempt = await tryAcquireLock(savedTabId, gen);
        if (gen !== generation) return null;
        if (attempt === "held") {
          await new Promise<void>((resolve) => window.setTimeout(resolve, LOCK_RETRY_MS));
          if (gen !== generation) return null;
          attempt = await tryAcquireLock(savedTabId, gen);
          if (gen !== generation) return null;
        }
        if (attempt === "unavailable") {
          locksWorking = false;
          otherTabAlive = await probeChannelAlive(savedTabId);
          if (gen !== generation) return null;
        } else {
          otherTabAlive = attempt === "held";
        }
      } else {
        otherTabAlive = await probeChannelAlive(savedTabId);
        if (gen !== generation) return null;
      }
    }
    const resolved = resolveTabDrafts(saved, savedTabId, otherTabAlive, randomUUID);
    ownedTabId = resolved.tabId;
    writeTabId(resolved.tabId);
    if (resolved.duplicated) {
      try {
        session.removeItem(KEY);
      } catch {
        // Ignore storage errors when clearing a duplicated tab's copied drafts.
      }
    }
    if (locksWorking && (savedTabId === null || resolved.duplicated)) {
      void tryAcquireLock(resolved.tabId, gen).then((attempt) => {
        if (attempt === "unavailable" && gen === generation) openChannel();
      });
    }
    if (!locksWorking) openChannel();
    ready = true;
    return resolved.drafts;
  };

  const reacquire = () => {
    const tabId = readTabId();
    if (tabId === null) return;
    const gen = ++generation;
    releaseLock?.();
    releaseLock = null;
    ownedTabId = tabId;
    const hasLocks = typeof navigator !== "undefined" && navigator.locks !== undefined;
    if (hasLocks) {
      void tryAcquireLock(tabId, gen).then((attempt) => {
        if (attempt === "unavailable" && gen === generation) openChannel();
      });
    } else openChannel();
  };

  return {
    claim,
    save: (drafts: ZenDrafts) => {
      if (!ready) return;
      deferred.setItem(KEY, drafts);
    },
    flush: () => deferred.flush(),
    release,
    reacquire,
  };
}
