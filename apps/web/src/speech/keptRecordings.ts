import { reportClientError } from "@t3tools/client-runtime/errorReporting";
import { randomUUID } from "~/lib/utils";

/**
 * Recordings not yet transcribed, kept in IndexedDB so a dropped connection, a server restart or a
 * page reload never loses them. One is removed only once its transcript was committed or the user
 * discarded it.
 */
export type KeptRecording = {
  readonly id: string;
  /** The destination and consent grant the audio was recorded for; it is sent nowhere else. */
  readonly scope: string;
  readonly ownerKey: string;
  readonly audio: Blob;
  readonly createdAt: number;
  /** Number of failed or interrupted transcription attempts; prevents auto-retry loops on reload. */
  readonly attempts?: number;
};

const DATABASE = "t3code-voice";
const RECORDINGS = "recordings";

let database: Promise<IDBDatabase> | null = null;

function requestOf<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

function open(): Promise<IDBDatabase> {
  database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(RECORDINGS, { keyPath: "id" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB open failed"));
  }).catch((error: unknown) => {
    database = null;
    throw error;
  });
  return database;
}

async function store(mode: IDBTransactionMode): Promise<IDBObjectStore> {
  return (await open()).transaction(RECORDINGS, mode).objectStore(RECORDINGS);
}

/** Recording ids by the blob URL this page made for them. */
const idsByUri = new Map<string, string>();
/** Ids whose transcript landed; a write still in flight for one deletes what it wrote. */
const forgotten = new Set<string>();
/** Releases the Web Lock that keeps every other window off a recording this page holds. */
const releases = new Map<string, () => void>();

/** Holds `id` for this page; false when another window already holds it. */
function hold(id: string): Promise<boolean> {
  if (typeof navigator === "undefined" || !navigator.locks) return Promise.resolve(true);
  return new Promise((resolve) => {
    void navigator.locks.request(`t3code-voice:${id}`, { ifAvailable: true }, (lock) => {
      if (!lock) {
        resolve(false);
        return undefined;
      }
      resolve(true);
      return new Promise<void>((release) => releases.set(id, release));
    });
  });
}

function release(id: string): void {
  releases.get(id)?.();
  releases.delete(id);
}

export function keptRecordingScope(input: {
  readonly environmentId: string | null;
  readonly grantId: string;
  readonly cloudProvider: string | undefined;
  readonly cloudModel: string | undefined;
}): string {
  return JSON.stringify([
    input.environmentId,
    input.grantId,
    input.cloudProvider ?? null,
    input.cloudModel ?? null,
  ]);
}

/** Stores the audio behind `uri` until `forgetRecording`; a uri already kept is left as it is. */
export function keepRecording(uri: string, ownerKey: string, scope: string): Promise<void> {
  if (idsByUri.has(uri)) return Promise.resolve();
  const id = randomUUID();
  idsByUri.set(uri, id);
  void hold(id);
  return fetch(uri)
    .then((response) => response.blob())
    .then(async (audio) => {
      const record: KeptRecording = { id, scope, ownerKey, audio, createdAt: Date.now() };
      await requestOf((await store("readwrite")).put(record));
      // Transcribed and forgotten before the write finished: the write must not outlive it.
      if (forgotten.delete(id)) await requestOf((await store("readwrite")).delete(id));
    })
    .catch((error: unknown) => {
      reportClientError({ kind: "voice-recording-not-kept", error });
    });
}

/** Lets go of `uri` in this page and keeps its audio stored for a later page or session. */
export function releaseKeptRecording(uri: string): void {
  const id = idsByUri.get(uri);
  if (id === undefined) return;
  idsByUri.delete(uri);
  release(id);
}

export function forgetRecording(uri: string): void {
  const id = idsByUri.get(uri);
  if (id === undefined) return;
  idsByUri.delete(uri);
  forgotten.add(id);
  void store("readwrite")
    .then((recordings) => requestOf(recordings.delete(id)))
    .catch((error: unknown) => reportClientError({ kind: "voice-recording-not-forgotten", error }))
    .finally(() => release(id));
}

/** Increments the attempt count of a kept recording so a subsequent reload does not auto-loop. */
export function markKeptRecordingAttempt(uri: string): Promise<void> {
  const id = idsByUri.get(uri);
  if (id === undefined) return Promise.resolve();
  return store("readwrite")
    .then(async (recordings) => {
      const existing = (await requestOf(recordings.get(id))) as KeptRecording | undefined;
      if (!existing || forgotten.has(id)) return;
      await requestOf(recordings.put({ ...existing, attempts: (existing.attempts ?? 0) + 1 }));
    })
    .catch((error: unknown) => {
      reportClientError({ kind: "voice-recording-not-kept", error });
    });
}

/**
 * Hands this page the recordings kept for `scope` that no page here holds yet, oldest first, each
 * as a blob URL that `forgetRecording` ends.
 */
export async function takeKeptRecordings(scope: string): Promise<
  ReadonlyArray<{
    readonly uri: string;
    readonly ownerKey: string;
    readonly attempts: number;
  }>
> {
  let records: KeptRecording[];
  try {
    records = await requestOf((await store("readonly")).getAll() as IDBRequest<KeptRecording[]>);
  } catch (error) {
    reportClientError({ kind: "voice-recordings-unreadable", error });
    return [];
  }
  const held = new Set(idsByUri.values());
  const taken: Array<{
    readonly uri: string;
    readonly ownerKey: string;
    readonly attempts: number;
  }> = [];
  for (const record of records.toSorted((a, b) => a.createdAt - b.createdAt)) {
    if (record.scope !== scope || held.has(record.id) || !(await hold(record.id))) continue;
    const uri = URL.createObjectURL(record.audio);
    idsByUri.set(uri, record.id);
    taken.push({ uri, ownerKey: record.ownerKey, attempts: record.attempts ?? 0 });
  }
  return taken;
}
