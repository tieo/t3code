import type { PendingUserInputAnswer } from "@t3tools/client-runtime/state/pending-user-input";
import {
  CommandId,
  type EnvironmentId,
  type MessageId,
  type ProviderInteractionMode,
  type RuntimeMode,
  type RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts";
import { create } from "zustand";

interface ZenOutboxBase {
  readonly id: string;
  /** Sent with every try, so a retry or a second window replays the first delivery. */
  readonly commandId: CommandId;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly itemKey: string;
  readonly queuedAt: string;
  /** When a window started sending it; once on its way it may land, so it cannot be taken back. */
  readonly sendingAt?: string;
}

/** An answer or a message given in Zen while its machine was offline, sent once it is back. */
export type ZenOutboxEntry =
  | (ZenOutboxBase & {
      readonly kind: "answer";
      readonly requestId: RuntimeRequestId;
      readonly answers: Readonly<Record<string, PendingUserInputAnswer>>;
      /** The typed answer, shown while it waits; absent for a picked option. */
      readonly text?: string;
    })
  | (ZenOutboxBase & {
      readonly kind: "message";
      readonly messageId: MessageId;
      readonly text: string;
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: ProviderInteractionMode;
    });

type ZenOutboxEntries = Readonly<Record<string, ZenOutboxEntry>>;

// Kept on the device, so an answer given offline survives a reload before the machine is back.
// Every window reads and writes it whole, so each write starts from what is stored now.
const STORAGE_KEY = "t3code:zen-outbox:v2";
const LEGACY_STORAGE_KEY = "t3code:zen-outbox:v1";
// Longer than a send can take (the dispatch gives up after 60 s), so a send whose window closed
// mid-way counts as waiting again and goes out with its same command id.
const SENDING_STALE_MS = 2 * 60_000;

/** When a send some window started counts as given up, or null when none is on its way. */
export function zenOutboxSendingStaleAt(entry: ZenOutboxEntry): number | null {
  return entry.sendingAt === undefined ? null : Date.parse(entry.sendingAt) + SENDING_STALE_MS;
}

/** A send started in some window and not yet given up. */
export function isZenOutboxSending(entry: ZenOutboxEntry, now: number): boolean {
  const staleAt = zenOutboxSendingStaleAt(entry);
  return staleAt !== null && now < staleAt;
}

function entriesOf(value: unknown): Record<string, ZenOutboxEntry> {
  if (typeof value !== "object" || value === null) return {};
  const entries: Record<string, ZenOutboxEntry> = {};
  for (const [id, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry !== "object" || entry === null) continue;
    const stored = entry as ZenOutboxEntry & { readonly commandId?: string };
    // Entries saved before they carried a command id get one from what never changes about
    // them, so every window derives the same id and a replay is still recognized.
    entries[id] = {
      ...stored,
      commandId: CommandId.make(stored.commandId ?? `zen-outbox:${stored.id}:${stored.queuedAt}`),
    };
  }
  return entries;
}

/** The stored outbox, or the one saved under the earlier key when there is none yet. */
export function readZenOutbox(raw: string | null, legacyRaw: string | null): ZenOutboxEntries {
  try {
    if (raw !== null) return entriesOf((JSON.parse(raw) as { entries?: unknown }).entries);
    if (legacyRaw !== null)
      return entriesOf((JSON.parse(legacyRaw) as { state?: { entries?: unknown } }).state?.entries);
  } catch {
    // A value that does not parse holds nothing this device can still send.
  }
  return {};
}

export function putZenOutboxEntry(entries: ZenOutboxEntries, entry: ZenOutboxEntry) {
  return { ...entries, [entry.id]: entry };
}

/** Removes an entry, unless another window has since replaced it with a newer one. */
export function dropZenOutboxEntry(
  entries: ZenOutboxEntries,
  id: string,
  commandId: CommandId | string | null,
) {
  const current = entries[id];
  if (current === undefined || (commandId !== null && current.commandId !== commandId))
    return entries;
  const next = { ...entries };
  delete next[id];
  return next;
}

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

function load(): ZenOutboxEntries {
  const store = storage();
  if (store === null) return {};
  try {
    return readZenOutbox(store.getItem(STORAGE_KEY), store.getItem(LEGACY_STORAGE_KEY));
  } catch {
    return {};
  }
}

interface ZenOutboxState {
  readonly entries: ZenOutboxEntries;
}

export const useZenOutbox = create<ZenOutboxState>(() => ({ entries: load() }));

/** Applies one change to the outbox as stored now, so no window drops another's entries. */
function change(apply: (entries: ZenOutboxEntries) => ZenOutboxEntries) {
  const store = storage();
  const before = store === null ? useZenOutbox.getState().entries : load();
  const next = apply(before);
  if (store !== null && next !== before) {
    try {
      store.setItem(STORAGE_KEY, JSON.stringify({ entries: next }));
      store.removeItem(LEGACY_STORAGE_KEY);
    } catch {
      // Full or blocked storage keeps the entry in this window only; it still goes out from here.
    }
  }
  useZenOutbox.setState({ entries: next });
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key === STORAGE_KEY || event.key === null) useZenOutbox.setState({ entries: load() });
  });
}

/** One queued answer per request: answering again offline replaces it. */
export function zenOutboxAnswerId(environmentId: EnvironmentId, requestId: RuntimeRequestId) {
  return `answer:${environmentId}:${requestId}`;
}

/** Queues an entry; one already on its way stays, since it may land. */
export function queueZenOutbox(entry: ZenOutboxEntry) {
  change((entries) => {
    const current = entries[entry.id];
    if (current !== undefined && isZenOutboxSending(current, Date.now())) return entries;
    return putZenOutboxEntry(entries, entry);
  });
}

/**
 * Takes an entry back, or forgets one that was delivered. `commandId` names the copy meant, so a
 * newer one another window queued stays; null takes whatever waits under the id. Taking back a
 * send already on its way does nothing.
 */
export function removeZenOutbox(id: string, commandId: CommandId | null, delivered = false) {
  change((entries) => {
    const current = entries[id];
    if (current === undefined) return entries;
    if (!delivered && isZenOutboxSending(current, Date.now())) return entries;
    return dropZenOutboxEntry(entries, id, commandId);
  });
}

/** Marks an entry as on its way, or back to waiting when its send failed and will be tried again. */
export function setZenOutboxSending(id: string, commandId: CommandId, sending: boolean) {
  change((entries) => {
    const current = entries[id];
    if (current === undefined || current.commandId !== commandId) return entries;
    if (sending)
      return putZenOutboxEntry(entries, { ...current, sendingAt: new Date().toISOString() });
    const { sendingAt: _cleared, ...rest } = current;
    return putZenOutboxEntry(entries, rest as ZenOutboxEntry);
  });
}
