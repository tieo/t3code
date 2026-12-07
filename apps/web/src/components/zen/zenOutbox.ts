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

import { m } from "~/i18n/messages";
import { randomUUID } from "~/lib/utils";
import { toastManager } from "../ui/toast";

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
export function zenOutboxSendingStaleAt(entry: ZenOutboxEntry): number | null {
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

/** Takes an entry back, which only an entry never tried can be. */
export function takeBackZenOutboxEntry(
  entries: ZenOutboxEntries,
  id: string,
  commandId: CommandId | string | null,
) {
  const current = entries[id];
  return current === undefined || !canTakeBackZenOutbox(current)
    ? entries
    : dropZenOutboxEntry(entries, id, commandId);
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

type OutboxStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/**
 * Applies one change to the outbox as stored now, so no window drops another's entries. Entries
 * this window could not store (`unsaved`) stay part of every change until a write takes them.
 */
export function writeZenOutbox(
  store: OutboxStorage | null,
  apply: (entries: ZenOutboxEntries) => ZenOutboxEntries,
  unsaved: ZenOutboxEntries,
): { entries: ZenOutboxEntries; unsaved: ZenOutboxEntries; failed: boolean } {
  const stored =
    store === null
      ? {}
      : readZenOutbox(store.getItem(STORAGE_KEY), store.getItem(LEGACY_STORAGE_KEY));
  const entries = apply({ ...stored, ...unsaved });
  if (store === null) return { entries, unsaved: entries, failed: false };
  try {
    store.setItem(STORAGE_KEY, JSON.stringify({ entries }));
    store.removeItem(LEGACY_STORAGE_KEY);
    return { entries, unsaved: {}, failed: false };
  } catch {
    return { entries, unsaved: entries, failed: true };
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

let unsaved: ZenOutboxEntries = {};

function change(apply: (entries: ZenOutboxEntries) => ZenOutboxEntries) {
  const before = useZenOutbox.getState();
  const store = storage();
  const write = writeZenOutbox(store, apply, store === null ? before.entries : unsaved);
  unsaved = store === null ? {} : write.unsaved;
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
    if (event.key === STORAGE_KEY || event.key === null)
      useZenOutbox.setState({ entries: { ...load(), ...unsaved } });
  });
}

/** One queued answer per request: answering again offline replaces it. */
export function zenOutboxAnswerId(environmentId: EnvironmentId, requestId: RuntimeRequestId) {
  return `answer:${environmentId}:${requestId}`;
}

/** Queues an entry. False when one under its id was already tried, which stays, since it may land. */
export function queueZenOutbox(entry: ZenOutboxEntry): boolean {
  let queued = false;
  change((entries) => {
    const next = queueZenOutboxEntry(entries, entry);
    queued = next !== entries;
    return next;
  });
  return queued;
}

/** Takes back an entry no window has tried to send yet. `commandId` names the copy meant. */
export function takeBackZenOutbox(id: string, commandId: CommandId | null) {
  change((entries) => takeBackZenOutboxEntry(entries, id, commandId));
}

/** Forgets an entry that was delivered, or that its machine refused. */
export function forgetZenOutbox(id: string, commandId: CommandId) {
  change((entries) => dropZenOutboxEntry(entries, id, commandId));
}

/** Marks an entry as on its way from this window. */
export function attemptZenOutbox(id: string, commandId: CommandId) {
  change((entries) => attemptZenOutboxEntry(entries, id, commandId, new Date().toISOString()));
}
