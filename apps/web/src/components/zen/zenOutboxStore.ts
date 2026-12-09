import { randomUUID } from "~/lib/utils";

import {
  applyZenOutboxOps,
  LEGACY_ZEN_OUTBOX_KEYS,
  readLegacyZenOutbox,
  type ZenOutboxEntries,
  type ZenOutboxEntry,
  type ZenOutboxGone,
  type ZenOutboxOp,
  type ZenOutboxOpResult,
  type ZenOutboxReceipts,
} from "./zenOutbox";

/**
 * The outbox every window of this browser shares. A change runs as one IndexedDB readwrite
 * transaction over the whole outbox, which the browser runs one at a time across every window and
 * process, so no window writes from a stale copy; localStorage gives no such guarantee between
 * renderer processes.
 */
export interface ZenOutboxStore {
  readonly transact: (ops: ReadonlyArray<ZenOutboxOp>) => Promise<{
    entries: ZenOutboxEntries;
    results: ReadonlyArray<ZenOutboxOpResult>;
    gone: ZenOutboxGone;
    receipts: ZenOutboxReceipts;
  }>;
  readonly read: () => Promise<{
    entries: ZenOutboxEntries;
    gone: ZenOutboxGone;
    receipts: ZenOutboxReceipts;
  }>;
  /** Called after another window changed the outbox. */
  readonly onChange: (listener: () => void) => () => void;
  /**
   * Keeps changes a closing page could not finish storing, at once and synchronously: a page
   * that unloads aborts its unfinished IndexedDB transactions. Returns the hand-off's key, or
   * null when nothing was kept.
   */
  readonly handOff: (ops: ReadonlyArray<ZenOutboxOp>) => string | null;
  /** Takes this page's own hand-off back; false only when another page took it already. */
  readonly takeBack: (key: string) => boolean;
  /** Takes the changes closed pages handed on, oldest first, for this window to store. */
  readonly takeHandOffs: () => ReadonlyArray<ReadonlyArray<ZenOutboxOp>>;
  /** Called when another page handed changes on as it closed. */
  readonly onHandOff: (listener: () => void) => () => void;
}

const DATABASE = "t3code-zen";
const OUTBOX = "outbox";
const META = "meta";
const CHANNEL = "t3code:zen-outbox";
const HAND_OFF = "t3code:zen-outbox-handoff:";
const GONE = "gone";
const RECEIPTS = "receipts";

function requestOf<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

function done(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB write aborted"));
    transaction.onerror = () => reject(transaction.error ?? new Error("IndexedDB write failed"));
  });
}

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(OUTBOX, { keyPath: "id" });
      request.result.createObjectStore(META);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB open failed"));
    request.onblocked = () => reject(new Error("IndexedDB open blocked"));
  });
}

const byId = (rows: ReadonlyArray<ZenOutboxEntry>): ZenOutboxEntries =>
  Object.fromEntries(rows.map((entry) => [entry.id, entry]));

/** Moves what an earlier version kept in localStorage into the store once, in one transaction. */
async function migrate(db: IDBDatabase) {
  let raw: string | null = null;
  let legacyRaw: string | null = null;
  try {
    raw = window.localStorage.getItem(LEGACY_ZEN_OUTBOX_KEYS[0]);
    legacyRaw = window.localStorage.getItem(LEGACY_ZEN_OUTBOX_KEYS[1]);
  } catch {
    return;
  }
  if (raw === null && legacyRaw === null) return;
  const transaction = db.transaction([OUTBOX, META], "readwrite");
  const outbox = transaction.objectStore(OUTBOX);
  const meta = transaction.objectStore(META);
  const migrated = await requestOf(meta.get("migrated"));
  if (migrated === undefined) {
    const stored = byId(await requestOf(outbox.getAll() as IDBRequest<ZenOutboxEntry[]>));
    const ops = Object.values(readLegacyZenOutbox(raw, legacyRaw)).map((entry): ZenOutboxOp => ({
      op: "queue",
      entry,
    }));
    const { entries } = applyZenOutboxOps(stored, ops, Date.now());
    for (const entry of Object.values(entries)) if (stored[entry.id] !== entry) outbox.put(entry);
    meta.put(true, "migrated");
  }
  await done(transaction);
  for (const key of LEGACY_ZEN_OUTBOX_KEYS) window.localStorage.removeItem(key);
}

// localStorage is the one storage a closing page writes synchronously. A copy another renderer
// reads late may hand the same changes on twice; queueing a command that left the outbox does
// nothing, so a second copy changes nothing.
function handOff(ops: ReadonlyArray<ZenOutboxOp>) {
  if (ops.length === 0) return null;
  const key = `${HAND_OFF}${Date.now().toString(36).padStart(10, "0")}:${randomUUID()}`;
  try {
    window.localStorage.setItem(key, JSON.stringify(ops));
    return key;
  } catch (error) {
    console.error("Zen could not keep what this page had not stored yet.", error);
    return null;
  }
}

function takeBack(key: string) {
  try {
    if (window.localStorage.getItem(key) === null) return false;
    window.localStorage.removeItem(key);
    return true;
  } catch (error) {
    // A storage this page cannot read gives no other page the hand-off either: the page keeps it.
    console.error("Zen could not read back what this page handed on.", error);
    return true;
  }
}

function takeHandOffs(): ReadonlyArray<ReadonlyArray<ZenOutboxOp>> {
  const taken: Array<ReadonlyArray<ZenOutboxOp>> = [];
  try {
    const keys = Object.keys(window.localStorage)
      .filter((key) => key.startsWith(HAND_OFF))
      .toSorted();
    for (const key of keys) {
      const raw = window.localStorage.getItem(key);
      window.localStorage.removeItem(key);
      if (raw === null) continue;
      try {
        taken.push(JSON.parse(raw) as ReadonlyArray<ZenOutboxOp>);
      } catch (error) {
        console.error("Zen could not read what a closed page handed on.", error);
      }
    }
  } catch (error) {
    console.error("Zen could not read what closed pages handed on.", error);
  }
  return taken;
}

function onHandOff(listener: () => void) {
  const handle = (event: StorageEvent) => {
    if (event.key?.startsWith(HAND_OFF) === true && event.newValue !== null) listener();
  };
  window.addEventListener("storage", handle);
  return () => window.removeEventListener("storage", handle);
}

/** A store kept in this window's memory, for a browser without IndexedDB. */
function memoryStore(): ZenOutboxStore {
  let entries: ZenOutboxEntries = {};
  let gone: ZenOutboxGone = {};
  let receipts: ZenOutboxReceipts = {};
  return {
    transact: async (ops) => {
      const applied = applyZenOutboxOps(entries, ops, Date.now(), gone, receipts);
      entries = applied.entries;
      gone = applied.gone;
      receipts = applied.receipts;
      return applied;
    },
    read: async () => ({ entries, gone, receipts }),
    onChange: () => () => {},
    // What this window holds dies with it: there is no store to hand it on to.
    handOff: () => null,
    takeBack: () => false,
    takeHandOffs: () => [],
    onHandOff: () => () => {},
  };
}

export function openZenOutboxStore(): ZenOutboxStore {
  if (typeof indexedDB === "undefined") return memoryStore();
  let channel: BroadcastChannel | null = null;
  if (typeof BroadcastChannel !== "undefined") {
    try {
      channel = new BroadcastChannel(CHANNEL);
    } catch {
      channel = null;
    }
  }
  let ready: Promise<IDBDatabase> | null = null;
  const getDb = () => {
    if (ready !== null) return ready;
    const pending: Promise<IDBDatabase> = open()
      .then(async (db) => {
        db.onclose = () => {
          if (ready === pending) ready = null;
        };
        db.onversionchange = () => {
          db.close();
          if (ready === pending) ready = null;
        };
        await migrate(db).catch((error: unknown) => {
          console.error("Zen could not move its earlier outbox into IndexedDB.", error);
        });
        return db;
      })
      .catch((error: unknown) => {
        if (ready === pending) ready = null;
        throw error;
      });
    ready = pending;
    return pending;
  };
  return {
    transact: async (ops) => {
      const db = await getDb();
      const transaction = db.transaction([OUTBOX, META], "readwrite");
      const outbox = transaction.objectStore(OUTBOX);
      const meta = transaction.objectStore(META);
      const stored = byId(await requestOf(outbox.getAll() as IDBRequest<ZenOutboxEntry[]>));
      const [gone, receipts] = await Promise.all([
        requestOf(meta.get(GONE)),
        requestOf(meta.get(RECEIPTS)),
      ]);
      const applied = applyZenOutboxOps(
        stored,
        ops,
        Date.now(),
        (gone ?? {}) as ZenOutboxGone,
        (receipts ?? {}) as ZenOutboxReceipts,
      );
      for (const id of Object.keys(stored))
        if (applied.entries[id] === undefined) outbox.delete(id);
      for (const entry of Object.values(applied.entries))
        if (stored[entry.id] !== entry) outbox.put(entry);
      meta.put(applied.gone, GONE);
      meta.put(applied.receipts, RECEIPTS);
      await done(transaction);
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel is scoped to the origin
      channel?.postMessage("changed");
      return applied;
    },
    read: async () => {
      const db = await getDb();
      const transaction = db.transaction([OUTBOX, META], "readonly");
      const [rows, gone, receipts] = await Promise.all([
        requestOf(transaction.objectStore(OUTBOX).getAll() as IDBRequest<ZenOutboxEntry[]>),
        requestOf(transaction.objectStore(META).get(GONE)),
        requestOf(transaction.objectStore(META).get(RECEIPTS)),
      ]);
      return {
        entries: byId(rows),
        gone: (gone ?? {}) as ZenOutboxGone,
        receipts: (receipts ?? {}) as ZenOutboxReceipts,
      };
    },
    handOff,
    takeBack,
    takeHandOffs,
    onHandOff,
    onChange: (listener) => {
      if (channel === null) return () => {};
      const handle = () => listener();
      channel.addEventListener("message", handle);
      return () => channel.removeEventListener("message", handle);
    },
  };
}
