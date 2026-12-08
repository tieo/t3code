import { scopeThreadRef } from "@t3tools/client-runtime/environment";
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
import { msg } from "gt-react";
import { create } from "zustand";

import { readComposerDraftPrompt, useComposerDraftStore } from "~/composerDraftStore";
import { m } from "~/i18n/messages";
import { randomUUID } from "~/lib/utils";
import { toastManager } from "../ui/toast";
import { zenRequestMark } from "./zen.logic";
import { setZenPins, stepZenAnswer, useZenStore, type ZenPin } from "./zenStore";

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
      /** The entry it goes out after, as pinned notes go after their answer. */
      readonly after?: string;
      /** The pins it carries, by where they were kept, so taking it back puts them back. */
      readonly pins?: { readonly key: string; readonly pins: ReadonlyArray<ZenPin> };
    });

type ZenOutboxEntries = Readonly<Record<string, ZenOutboxEntry>>;

// Kept on the device, so an answer given offline survives a reload before the machine is back.
// Every window reads and writes it whole, so each write starts from what is stored now.
const STORAGE_KEY = "t3code:zen-outbox:v2";
const LEGACY_STORAGE_KEY = "t3code:zen-outbox:v1";
// Longer than a send can take (the dispatch gives up after 60 s), so a send whose window closed
// mid-way counts as waiting again and goes out with its same command id.
const SENDING_STALE_MS = 2 * 60_000;
// Names this window's sends, so it keeps trying its own while other windows wait them out.
const WINDOW_ID: string = randomUUID();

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
export function isZenOutboxSentElsewhere(entry: ZenOutboxEntry, now: number, windowId = WINDOW_ID) {
  return entry.sendingBy !== windowId && isZenOutboxSending(entry, now);
}

/** Only an entry no window has tried to send can be taken back or replaced. */
export function canTakeBackZenOutbox(entry: ZenOutboxEntry): boolean {
  return entry.attemptedAt === undefined;
}

/** Waits on an entry it goes out after, which is still to be sent. */
export function zenOutboxWaits(entries: ZenOutboxEntries, entry: ZenOutboxEntry): boolean {
  return entry.kind === "message" && entry.after !== undefined && entry.after in entries;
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
  windowId = WINDOW_ID,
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
  windowId = WINDOW_ID,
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
  windowId = WINDOW_ID,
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
    readonly windowId?: string;
  },
): { send: ReadonlyArray<ZenOutboxEntry>; recheckAt: number | null } {
  const send: ZenOutboxEntry[] = [];
  let recheckAt: number | null = null;
  for (const entry of Object.values(entries)) {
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

type OutboxStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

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
  store: OutboxStorage | null,
  apply: (entries: ZenOutboxEntries) => ZenOutboxEntries,
  pending: ZenOutboxPending,
  options: { readonly forget?: boolean } = {},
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
  const entries = apply(base);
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
  /** The device refused to store the outbox; what waits lives only in this window. */
  readonly storeFailed: boolean;
}

export const useZenOutbox = create<ZenOutboxState>(() => ({ entries: load(), storeFailed: false }));

let pending: ZenOutboxPending = NO_ZEN_OUTBOX_PENDING;

function change(
  apply: (entries: ZenOutboxEntries) => ZenOutboxEntries,
  options?: { readonly forget?: boolean },
) {
  const before = useZenOutbox.getState();
  const store = storage();
  const write = writeZenOutbox(
    store,
    apply,
    store === null ? { put: before.entries, removed: {} } : pending,
    options,
  );
  pending = write.pending;
  reportLost(write.lost);
  if (write.failed && !before.storeFailed) {
    console.error("Zen could not store its outbox on this device; it is kept in this window.");
    toastManager.add({
      type: "warning",
      title: m(msg("This device could not store what waits to be sent")),
      description: m(msg("It stays in this window and goes out from here. Keep the window open.")),
    });
  }
  useZenOutbox.setState({ entries: write.entries, storeFailed: write.failed });
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key !== STORAGE_KEY && event.key !== null) return;
    const joined = joinZenOutbox(load(), pending);
    pending = joined.pending;
    reportLost(joined.lost);
    useZenOutbox.setState({ entries: joined.entries });
  });
}

/** Moves text given offline that can no longer go out to its thread's message box; true if any. */
export function keepZenOutboxText(entries: ReadonlyArray<ZenOutboxEntry>): boolean {
  let kept = false;
  for (const entry of entries) {
    if (entry.text === undefined) continue;
    const threadRef = scopeThreadRef(entry.environmentId, entry.threadId);
    const before = readComposerDraftPrompt(threadRef)?.trim() ?? "";
    useComposerDraftStore
      .getState()
      .setPrompt(threadRef, before.length > 0 ? `${before}\n\n${entry.text}` : entry.text);
    kept = true;
  }
  return kept;
}

/** Another window's answer took the place of what this window gave offline: say so, keep the text. */
function reportLost(lost: ReadonlyArray<ZenOutboxEntry>) {
  if (lost.length === 0) return;
  for (const entry of lost)
    if (entry.kind === "answer")
      stepZenAnswer(zenRequestMark(entry.environmentId, entry.requestId), "unqueue");
  keepZenOutboxText(lost);
  toastManager.add({
    type: "error",
    title: m(msg("An answer given offline could not be sent")),
    description: m(msg("Another window sent its own answer first.")),
  });
}

/** One queued answer per request: answering again offline replaces it. */
export function zenOutboxAnswerId(environmentId: EnvironmentId, requestId: RuntimeRequestId) {
  return `answer:${environmentId}:${requestId}`;
}

function reportUnchanged() {
  toastManager.add({
    type: "error",
    title: m(msg("Could not change what waits to be sent")),
    description: m(msg("This device cannot store changes right now. Try again in a moment.")),
  });
}

/**
 * Queues an entry. False when it did not take: one under its id was already tried, which stays
 * since it may land, or the device could not store the replacement.
 */
export function queueZenOutbox(entry: ZenOutboxEntry): boolean {
  const replacing = useZenOutbox.getState().entries[entry.id] !== undefined;
  change((entries) => queueZenOutboxEntry(entries, entry));
  const queued = useZenOutbox.getState().entries[entry.id]?.commandId === entry.commandId;
  if (!queued && replacing && useZenOutbox.getState().storeFailed) reportUnchanged();
  return queued;
}

/**
 * Takes back an entry no window has tried to send yet, with the notes waiting after it; their
 * pins go back to where they were kept. `commandId` names the copy meant.
 */
export function takeBackZenOutbox(id: string, commandId: CommandId | null) {
  const before = useZenOutbox.getState().entries;
  const taken = [before[id], ...zenOutboxNotesAfter(before, id)];
  change((entries) => takeBackZenOutboxEntry(entries, id, commandId));
  const after = useZenOutbox.getState().entries;
  if (after[id] !== undefined && after[id].commandId === before[id]?.commandId) {
    if (useZenOutbox.getState().storeFailed) reportUnchanged();
    return;
  }
  for (const entry of taken) {
    if (entry?.kind === "answer")
      stepZenAnswer(zenRequestMark(entry.environmentId, entry.requestId), "unqueue");
    if (entry?.kind !== "message" || entry.pins === undefined) continue;
    const kept = useZenStore.getState().pins[entry.pins.key] ?? [];
    setZenPins(entry.pins.key, [...entry.pins.pins, ...kept]);
  }
}

/** Forgets an entry that was delivered, or one its machine refused with the notes after it. */
export function forgetZenOutbox(id: string, commandId: CommandId, withNotes = false) {
  change(
    (entries) =>
      withNotes
        ? dropZenOutboxEntryWithNotes(entries, id, commandId)
        : dropZenOutboxEntry(entries, id, commandId),
    { forget: true },
  );
}

/** Starts this window's send of an entry; false when it is not this window's to send now. */
export function beginZenOutboxSend(entry: ZenOutboxEntry): boolean {
  const now = new Date().toISOString();
  change((entries) => zenOutboxBeginSend(entries, entry, now));
  return isZenOutboxBegun(useZenOutbox.getState().entries, entry, now);
}
