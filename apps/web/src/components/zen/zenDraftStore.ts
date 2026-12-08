import { createDeferredStorage } from "~/lib/storage";

import type { ZenDrafts } from "./zenMachine";

const KEY = "t3code:zen-drafts";
const SAVE_AFTER_MS = 300;

/**
 * What this tab's Zen has not sent, kept as the composer keeps its drafts: written once changes
 * pause and at once as the page closes. It sits in the tab's session storage, so a reload or a
 * restored session finds it, and no other window holds the same pins to send.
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
  return {
    read: (): ZenDrafts | null => {
      try {
        const raw = session.getItem(KEY);
        return raw === null ? null : (JSON.parse(raw) as ZenDrafts);
      } catch (error) {
        console.error("Zen could not read what this tab had not sent.", error);
        return null;
      }
    },
    save: (drafts: ZenDrafts) => deferred.setItem(KEY, drafts),
    flush: () => deferred.flush(),
  };
}
