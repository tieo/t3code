import type { PendingUserInputAnswer } from "@t3tools/client-runtime/state/pending-user-input";
import {
  CommandId,
  type EnvironmentId,
  type MessageId,
  type OpenItemId,
  type ProviderInteractionMode,
  type RuntimeMode,
  type RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts";

import type { ZenPin } from "./zen.logic";

interface ZenOutboxBase {
  readonly id: string;
  /** Sent with every try, so a retry or a second window replays the first delivery. */
  readonly commandId: CommandId;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly itemKey: string;
  readonly queuedAt: string;
  /** When a window first tried to send it: from then on it may land, so it cannot be taken back. */
  readonly attemptedAt?: string;
  /** When a window last started sending it, and which window, so others wait that send out. */
  readonly sendingAt?: string;
  readonly sendingBy?: string;
  /** The window that queued it, which alone may take it back; absent on entries from before. */
  readonly queuedBy?: string;
  /** How another window's send of it ended, kept for the window that queued it to read. */
  readonly settled?: {
    readonly outcome: "ok" | "refused";
    readonly at: string;
    /** A Done's or Keep's pinned notes went out before the rest was refused. */
    readonly notesSent?: true;
  };
}

/** Notes pinned on an item's pages, sent as their own message. */
export interface ZenOutboxNotes {
  readonly messageId: MessageId;
  readonly text: string;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  /** Where the pins were kept, so a send that cannot go puts them back. */
  readonly pins: {
    readonly key: string;
    readonly requestId?: string | null;
    readonly pins: ReadonlyArray<ZenPin>;
  };
}

/**
 * What the user gave in Zen, kept on the device until it is sent: answers and messages given
 * offline, and every Done, Keep and Remind, which wait out a cut send the same way.
 */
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
      /** The entry it goes out after, as pinned notes go after their answer. */
      readonly after?: string;
      /** The pins it carries, by where they were kept, so taking it back puts them back. */
      readonly pins?: {
        readonly key: string;
        readonly requestId?: string | null;
        readonly pins: ReadonlyArray<ZenPin>;
      };
    })
  | (ZenOutboxBase & {
      /** Done, or Keep, which pins the thread too. */
      readonly kind: "read";
      readonly keep: boolean;
      /** A reply is marked read as of when the user read it, not when the send got through. */
      readonly readAt: string | null;
      readonly openItems: ReadonlyArray<{
        readonly environmentId: EnvironmentId;
        readonly itemId: OpenItemId;
      }>;
      /** Sent first, so notes that cannot go keep the item open with its pins. */
      readonly notes?: ZenOutboxNotes;
    })
  | (ZenOutboxBase & {
      readonly kind: "snooze";
      readonly until: string;
    });

export type ZenOutboxEntries = Readonly<Record<string, ZenOutboxEntry>>;

// Kept on the device, so an answer given offline survives a reload before the machine is back.
// Every window reads and writes it whole, so each write starts from what is stored now.
const STORAGE_KEY = "t3code:zen-outbox:v2";
const LEGACY_STORAGE_KEY = "t3code:zen-outbox:v1";
// Longer than a send can take (the dispatch gives up after 60 s), so a send whose window closed
// mid-way counts as waiting again and goes out with its same command id.
const SENDING_STALE_MS = 2 * 60_000;
// Long enough for the window that queued an entry to read how another window's send ended.
const SETTLED_STALE_MS = 10 * 60_000;

/** When a send some window started counts as given up, or null when none is on its way. */
function zenOutboxSendingStaleAt(entry: ZenOutboxEntry): number | null {
  return entry.sendingAt === undefined ? null : Date.parse(entry.sendingAt) + SENDING_STALE_MS;
}

/** A send started in some window and not yet given up. */
export function isZenOutboxSending(entry: ZenOutboxEntry, now: number): boolean {
  const staleAt = zenOutboxSendingStaleAt(entry);
  return staleAt !== null && now < staleAt;
}

/** Another window is sending it, so this one waits until that send is given up. */
export function isZenOutboxSentElsewhere(entry: ZenOutboxEntry, now: number, windowId: string) {
  return entry.sendingBy !== windowId && isZenOutboxSending(entry, now);
}

/** Only an entry no window has tried to send can be taken back or replaced. */
export function canTakeBackZenOutbox(entry: ZenOutboxEntry): boolean {
  return entry.attemptedAt === undefined;
}

/** Waits on an entry it goes out after, which is still to be sent. */
export function zenOutboxWaits(entries: ZenOutboxEntries, entry: ZenOutboxEntry): boolean {
  if (entry.kind !== "message" || entry.after === undefined) return false;
  const after = entries[entry.after];
  return after !== undefined && after.settled?.outcome !== "ok";
}

/** Settled entries no window read back in time, as when the window that queued them closed. */
export function staleZenOutboxSettled(entries: ZenOutboxEntries, now: number) {
  return Object.values(entries).filter(
    (entry) =>
      entry.settled !== undefined && Date.parse(entry.settled.at) + SETTLED_STALE_MS <= now,
  );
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

/** Queues an entry, unless one under its id was already tried: that one may land, so it stays. */
export function queueZenOutboxEntry(entries: ZenOutboxEntries, entry: ZenOutboxEntry) {
  const current = entries[entry.id];
  return current !== undefined && !canTakeBackZenOutbox(current)
    ? entries
    : putZenOutboxEntry(entries, entry);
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

/** The notes waiting to go out after an entry. */
export function zenOutboxNotesAfter(entries: ZenOutboxEntries, id: string) {
  return Object.values(entries).filter((entry) => entry.kind === "message" && entry.after === id);
}

/** Removes an entry with the notes waiting after it, which can no longer go with it. */
export function dropZenOutboxEntryWithNotes(
  entries: ZenOutboxEntries,
  id: string,
  commandId: CommandId | string | null,
) {
  const next = dropZenOutboxEntry(entries, id, commandId);
  if (next === entries) return entries;
  return zenOutboxNotesAfter(next, id).reduce(
    (rest, note) => dropZenOutboxEntry(rest, note.id, note.commandId),
    next,
  );
}

/** Takes an entry back with its notes, which only an entry never tried can be. */
export function takeBackZenOutboxEntry(
  entries: ZenOutboxEntries,
  id: string,
  commandId: CommandId | string | null,
) {
  const current = entries[id];
  return current === undefined || !canTakeBackZenOutbox(current)
    ? entries
    : dropZenOutboxEntryWithNotes(entries, id, commandId);
}

/** Marks an entry as on its way from a window; it keeps that mark until it is delivered or refused. */
export function attemptZenOutboxEntry(
  entries: ZenOutboxEntries,
  id: string,
  commandId: CommandId | string,
  now: string,
  windowId: string,
) {
  const current = entries[id];
  if (current === undefined || current.commandId !== commandId) return entries;
  return putZenOutboxEntry(entries, {
    ...current,
    attemptedAt: current.attemptedAt ?? now,
    sendingAt: now,
    sendingBy: windowId,
  });
}

/**
 * Marks an entry as on its way from this window, unless it changed or another window is sending
 * it: a window that has not heard of a change yet must not send what it holds.
 */
export function zenOutboxBeginSend(
  entries: ZenOutboxEntries,
  entry: ZenOutboxEntry,
  now: string,
  windowId: string,
): ZenOutboxEntries {
  const current = entries[entry.id];
  if (
    current === undefined ||
    current.commandId !== entry.commandId ||
    isZenOutboxSentElsewhere(current, Date.parse(now), windowId)
  )
    return entries;
  return attemptZenOutboxEntry(entries, entry.id, entry.commandId, now, windowId);
}

/** This window's own mark of a send it began at `now`, so only that send goes out. */
export function isZenOutboxBegun(
  entries: ZenOutboxEntries,
  entry: ZenOutboxEntry,
  now: string,
  windowId: string,
) {
  const current = entries[entry.id];
  return (
    current?.commandId === entry.commandId &&
    current.sendingAt === now &&
    current.sendingBy === windowId
  );
}

/** The entries this window sends now, and when to look again for one another window is sending. */
export function zenOutboxDue(
  entries: ZenOutboxEntries,
  input: {
    readonly now: number;
    readonly connected: (environmentId: string) => boolean;
    /** Sending or waiting to send again in this window already. */
    readonly busy: (id: string) => boolean;
    readonly windowId: string;
  },
): { send: ReadonlyArray<ZenOutboxEntry>; recheckAt: number | null } {
  const send: ZenOutboxEntry[] = [];
  let recheckAt: number | null = null;
  for (const entry of Object.values(entries)) {
    if (entry.settled !== undefined) continue;
    if (!input.connected(entry.environmentId) || input.busy(entry.id)) continue;
    // Notes go once their answer has; the answer's going changes the outbox and runs this again.
    if (zenOutboxWaits(entries, entry)) continue;
    // Another window is sending it; it comes back here only once that send goes stale.
    if (isZenOutboxSentElsewhere(entry, input.now, input.windowId)) {
      const staleAt = zenOutboxSendingStaleAt(entry)!;
      recheckAt = recheckAt === null ? staleAt : Math.min(recheckAt, staleAt);
      continue;
    }
    send.push(entry);
  }
  return { send, recheckAt };
}

export type ZenOutboxStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** What this window changed and could not store yet: entries it put, and ones it removed. */
export interface ZenOutboxPending {
  readonly put: ZenOutboxEntries;
  /** Removed entries, by id, with the command id of the copy removed. */
  readonly removed: Readonly<Record<string, string>>;
}
export const NO_ZEN_OUTBOX_PENDING: ZenOutboxPending = { put: {}, removed: {} };

/**
 * Whether this window's unsaved entry stays over the one another window stored under its id: a
 * later answer replaces one no window tried to send yet, as answering again does.
 */
function keepsOver(stored: ZenOutboxEntry | undefined, mine: ZenOutboxEntry) {
  return (
    stored === undefined ||
    stored.commandId === mine.commandId ||
    (canTakeBackZenOutbox(stored) && stored.queuedAt < mine.queuedAt)
  );
}

/**
 * The outbox as this window knows it: what is stored, with what it could not store yet. `lost`
 * holds this window's unsaved entries another window's stored one took the place of, with the
 * notes waiting after them; they can no longer go out.
 */
export function joinZenOutbox(stored: ZenOutboxEntries, pending: ZenOutboxPending) {
  const entries: Record<string, ZenOutboxEntry> = { ...stored };
  for (const [id, commandId] of Object.entries(pending.removed))
    if (entries[id]?.commandId === commandId) delete entries[id];
  const put: Record<string, ZenOutboxEntry> = { ...pending.put };
  const lost: ZenOutboxEntry[] = [];
  for (const [id, entry] of Object.entries(pending.put)) {
    if (keepsOver(entries[id], entry)) entries[id] = entry;
    else lost.push(entry);
  }
  for (const entry of Object.values(pending.put))
    if (entry.kind === "message" && lost.some((gone) => gone.id === entry.after)) {
      lost.push(entry);
      delete entries[entry.id];
    }
  for (const entry of lost) delete put[entry.id];
  return {
    entries: entries as ZenOutboxEntries,
    pending: { put, removed: pending.removed } as ZenOutboxPending,
    lost: lost as ReadonlyArray<ZenOutboxEntry>,
  };
}

const sameEntry = (left: ZenOutboxEntry | undefined, right: ZenOutboxEntry | undefined) =>
  left === right || JSON.stringify(left) === JSON.stringify(right);

function pendingOf(stored: ZenOutboxEntries, entries: ZenOutboxEntries): ZenOutboxPending {
  const put: Record<string, ZenOutboxEntry> = {};
  for (const [id, entry] of Object.entries(entries))
    if (!sameEntry(stored[id], entry)) put[id] = entry;
  const removed: Record<string, string> = {};
  for (const [id, entry] of Object.entries(stored))
    if (entries[id] === undefined) removed[id] = entry.commandId;
  return { put, removed };
}

/**
 * Applies one change to the outbox as stored now, so no window drops another's entries; what this
 * window could not store (`pending`) is part of every change until a write takes it. Another
 * window may hold a stored entry and send it, so while writes fail a stored entry changes only
 * when it settled (`forget`): it is never taken back, replaced or sent from memory alone.
 */
export function writeZenOutbox(
  store: ZenOutboxStorage | null,
  apply: (entries: ZenOutboxEntries) => ZenOutboxEntries,
  pending: ZenOutboxPending,
  options: { readonly forget?: boolean; readonly now?: string } = {},
): {
  entries: ZenOutboxEntries;
  pending: ZenOutboxPending;
  failed: boolean;
  lost: ReadonlyArray<ZenOutboxEntry>;
} {
  const stored =
    store === null
      ? {}
      : readZenOutbox(store.getItem(STORAGE_KEY), store.getItem(LEGACY_STORAGE_KEY));
  const { entries: base, lost } = joinZenOutbox(stored, pending);
  const applied = apply(base);
  // A mark of how an entry ended counts its time from when other windows can first read it, so
  // one held back while the device could not store it is not dropped unread.
  const now = options.now;
  const entries =
    now === undefined
      ? applied
      : Object.fromEntries(
          Object.entries(applied).map(([id, entry]) =>
            entry.settled !== undefined && stored[id]?.settled === undefined
              ? [id, { ...entry, settled: { ...entry.settled, at: now } }]
              : [id, entry],
          ),
        );
  if (store === null) return { entries, pending: NO_ZEN_OUTBOX_PENDING, failed: false, lost };
  try {
    store.setItem(STORAGE_KEY, JSON.stringify({ entries }));
    store.removeItem(LEGACY_STORAGE_KEY);
    return { entries, pending: NO_ZEN_OUTBOX_PENDING, failed: false, lost };
  } catch {
    const kept: Record<string, ZenOutboxEntry> = { ...entries };
    if (options.forget !== true)
      for (const id of new Set([...Object.keys(base), ...Object.keys(entries)])) {
        if (stored[id] === undefined || entries[id] === base[id]) continue;
        if (base[id] === undefined) delete kept[id];
        else kept[id] = base[id];
      }
    return { entries: kept, pending: pendingOf(stored, kept), failed: true, lost };
  }
}

/** The outbox as stored on the device now. */
export function readStoredZenOutbox(store: ZenOutboxStorage | null): ZenOutboxEntries {
  if (store === null) return {};
  try {
    return readZenOutbox(store.getItem(STORAGE_KEY), store.getItem(LEGACY_STORAGE_KEY));
  } catch {
    // A device that refuses reads holds nothing this window can send.
    return {};
  }
}

/** A storage event that may change the outbox. */
export const isZenOutboxStorageKey = (key: string | null) => key === null || key === STORAGE_KEY;

/** One queued answer per request: answering again offline replaces it. */
export function zenOutboxAnswerId(environmentId: string, requestId: string) {
  return `answer:${environmentId}:${requestId}`;
}
