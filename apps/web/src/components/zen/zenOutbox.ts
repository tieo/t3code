import type { PendingUserInputAnswer } from "@t3tools/client-runtime/state/pending-user-input";
import type { ZenItem } from "@t3tools/client-runtime/state/zen-queue";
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

import { zenPinsMessage, type ZenPin } from "./zen.logic";

interface ZenOutboxBase {
  readonly id: string;
  /** Sent with every try, so a retry or a second window replays the first delivery. */
  readonly commandId: CommandId;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly itemKey: string;
  /** The item as the user saw it then, so its card can show a refusal after it left the list. */
  readonly item?: ZenItem;
  readonly queuedAt: string;
  /** The window that queued it, which alone may take it back; absent on entries from before. */
  readonly queuedBy?: string;
  /** When a window first claimed it: from then on it may land, so it cannot be taken back. */
  readonly attemptedAt?: string;
  /** The window sending it now and until when that holds; renewed before every step it sends. */
  readonly claim?: { readonly by: string; readonly until: string };
  /** Sends whose outcome nobody knows, and when the next one may start, in every window. */
  readonly attempts?: number;
  readonly retryAt?: string;
  /** Steps that landed, so a send that goes again starts after them. */
  readonly landed?: ReadonlyArray<string>;
  /** How its send ended: a landing until every window read it, a refusal until the user moved past it. */
  readonly settled?: {
    readonly outcome: "ok" | "refused";
    readonly at: string;
    /** The window whose send ended it. */
    readonly by: string;
    readonly message?: string;
    /** A Done's or Keep's pinned notes went out before the rest was refused. */
    readonly notesSent?: true;
    /** The window whose send ended it already moved its text/pins and showed its toast. */
    readonly handled?: true;
    /** It waited past ZEN_OUTBOX_EXPIRE_MS unsent, so it was never sent. */
    readonly expired?: true;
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

export interface ZenOutboxOpenItem {
  readonly environmentId: EnvironmentId;
  readonly itemId: OpenItemId;
}

/**
 * What the user gave in Zen, kept on the device until it is sent: answers and messages given
 * offline, every Done, Keep and Remind, and every undo of them.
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
      readonly openItems: ReadonlyArray<ZenOutboxOpenItem>;
      /** Sent first, so notes that cannot go keep the item open with its pins. */
      readonly notes?: ZenOutboxNotes;
    })
  | (ZenOutboxBase & {
      readonly kind: "snooze";
      readonly until: string;
    })
  | (ZenOutboxBase & {
      /** An undo of a Done, Keep or Remind: each part brings back what that action changed. */
      readonly kind: "reopen";
      readonly unpin: boolean;
      readonly unsnooze: boolean;
      readonly unread: boolean;
      readonly openItems: ReadonlyArray<ZenOutboxOpenItem>;
    })
  | (ZenOutboxBase & {
      /** A send made while connected that the machine refused; never sent, always settled. */
      readonly kind: "refused";
      readonly what: "answer" | "decision" | "message";
      readonly requestId: RuntimeRequestId | null;
      /** What the user gave, which the card shows as not counted. */
      readonly text?: string;
    });

export type ZenOutboxEntries = Readonly<Record<string, ZenOutboxEntry>>;

/** The longest one step of a send may take before it counts as one that may have landed. */
export const ZEN_STEP_BOUND_MS = 60_000;
// Outlives the step it was renewed for, so no other window starts the entry while one goes.
const CLAIM_MS = ZEN_STEP_BOUND_MS + 30_000;
// Long enough for every window that shows an entry to read how it ended.
const SETTLED_STALE_MS = 10 * 60_000;
// Longer than any page stays closed before it is opened again to hand on what it held.
const GONE_MS = 24 * 60 * 60_000;
/**
 * How long an entry may wait unsent before it no longer goes out on its own: past it, what the
 * user gave shows as not sent instead of landing long after they moved on.
 */
export const ZEN_OUTBOX_EXPIRE_MS = 24 * 60 * 60_000;

/** One change to the stored outbox. Each holds only if the outbox still is as it expects. */
export type ZenOutboxOp =
  /** Queues an entry, replacing one under its id that no window tried yet or that was refused. */
  | {
      readonly op: "queue";
      readonly opId?: string;
      readonly claimReceipts?: ReadonlyArray<string>;
      readonly entry: ZenOutboxEntry;
      /** Notes another window queued after the entry it replaces go with that entry. */
      readonly dropOthersNotes?: boolean;
      /** Notes go after this command of the entry they follow, and with no other. */
      readonly afterCommand?: string;
      /** Commands this queueing replaced where it was made, gone too from a store that never held them. */
      readonly ends?: ReadonlyArray<string>;
    }
  | {
      readonly op: "drop";
      readonly id: string;
      readonly commandId: string;
      readonly notes: boolean;
    }
  /** Takes back an entry no window tried yet, with the notes after it. */
  | {
      readonly op: "take-back";
      readonly opId?: string;
      readonly claimReceipts?: ReadonlyArray<string>;
      readonly id: string;
      readonly commandId: string;
      /**
       * Carried only when a closing page hands it on: what the take-back removed there, so the
       * page that runs it gives back what it held even when no copy of the entry reached the store.
       */
      readonly held?: ReadonlyArray<ZenOutboxEntry>;
    }
  /** Claims an entry for one step of its send, unless another window holds it or it backs off. */
  | {
      readonly op: "claim";
      readonly id: string;
      readonly commandId: string;
      readonly by: string;
      readonly landed: ReadonlyArray<string>;
    }
  /** Gives a claim up after a step whose outcome nobody knows; every window waits until `retryAt`. */
  | {
      readonly op: "release";
      readonly id: string;
      readonly commandId: string;
      readonly by: string;
      readonly retryAt: string;
      readonly landed: ReadonlyArray<string>;
    }
  /** Ends an entry: removed, or kept with how it ended for the windows that show it. */
  | {
      readonly op: "settle";
      readonly opId?: string;
      readonly claimReceipts?: ReadonlyArray<string>;
      readonly id: string;
      readonly commandId: string;
      readonly by: string;
      readonly outcome: "ok" | "refused";
      readonly message: string | null;
      readonly notesSent: boolean;
      readonly drop: boolean;
      /** Carried only when a closing page hands a refusal settle on, so the next page moves its text. */
      readonly entry?: ZenOutboxEntry;
      /** Ends an entry that waited too long, only while no window tried it. */
      readonly expired?: true;
    };

export interface ZenOutboxOpResult {
  readonly took: boolean;
  /** Entries this op took out of the outbox, as they were. */
  readonly removed: ReadonlyArray<ZenOutboxEntry>;
  /** The queued entry left the outbox before: it went out or was taken back. */
  readonly gone?: true;
  /** Notes whose answer is no longer the one waiting, so they cannot follow it. */
  readonly orphaned?: true;
}

/**
 * When each command left the outbox or the store refused its queueing, so a late copy of the
 * queueing never stores it again.
 */
export type ZenOutboxGone = Readonly<Record<string, string>>;

/**
 * Results of one-shot store ops that committed, keyed by their op id, so a retry after a late
 * commit (or the page that adopts a closing page's op) replays the exact result once.
 */
export type ZenOutboxReceipts = Readonly<
  Record<string, { readonly at: string; readonly result: ZenOutboxOpResult }>
>;

const iso = (ms: number) => new Date(ms).toISOString();

/** Only an entry no window has tried to send can be taken back or replaced. */
export function canTakeBackZenOutbox(entry: ZenOutboxEntry): boolean {
  return entry.attemptedAt === undefined;
}

/** Waits on an entry it goes out after, which is still to be sent. */
export function zenOutboxWaits(entries: ZenOutboxEntries, entry: ZenOutboxEntry): boolean {
  if (entry.kind !== "message" || entry.after === undefined) return false;
  const after = entries[entry.after];
  if (after === undefined || after.settled?.outcome === "ok") return false;
  return (
    after.queuedBy === undefined ||
    entry.queuedBy === undefined ||
    after.queuedBy === entry.queuedBy
  );
}

/** The notes waiting to go out after an entry. */
function zenOutboxNotesAfter(entries: ZenOutboxEntries, id: string) {
  return Object.values(entries).filter(
    (entry): entry is Extract<ZenOutboxEntry, { kind: "message" }> =>
      entry.kind === "message" && entry.after === id,
  );
}

/** The steps an entry's send takes, in order; a send stops at the first that does not land. */
function zenOutboxSteps(entry: ZenOutboxEntry): ReadonlyArray<string> {
  switch (entry.kind) {
    case "answer":
      return ["respond"];
    case "message":
      return ["message"];
    case "snooze":
      return ["snooze"];
    case "read":
      return [
        // Notes go first, so notes that cannot go keep the item open with its pins.
        ...(entry.notes === undefined ? [] : ["notes"]),
        ...(entry.keep ? ["pin"] : []),
        ...(entry.readAt === null ? [] : ["visit"]),
        ...entry.openItems.map((item) => `close:${item.environmentId}:${item.itemId}`),
      ];
    case "reopen":
      return [
        ...(entry.unpin ? ["unpin"] : []),
        ...(entry.unsnooze ? ["unsnooze"] : []),
        ...(entry.unread ? ["unread"] : []),
        ...entry.openItems.map((item) => `reopen:${item.environmentId}:${item.itemId}`),
      ];
    case "refused":
      return [];
  }
}

/** The next step of an entry's send that has not landed, or null when all have. */
export function zenOutboxNextStep(entry: ZenOutboxEntry, landed: ReadonlyArray<string>) {
  return zenOutboxSteps(entry).find((step) => !landed.includes(step)) ?? null;
}

/** Until when another window's send of it holds it, or null when none does. */
export function zenOutboxHeldUntil(entry: ZenOutboxEntry, now: number, windowId: string) {
  if (entry.claim === undefined || entry.claim.by === windowId) return null;
  const until = Date.parse(entry.claim.until);
  return until > now ? until : null;
}

/** Until when every window waits to send it again after a send nobody knows the end of. */
export function zenOutboxBackoffUntil(entry: ZenOutboxEntry, now: number) {
  if (entry.retryAt === undefined) return null;
  const at = Date.parse(entry.retryAt);
  return at > now ? at : null;
}

/** Whether a refused entry stays visible on its item's card rather than only moving to the composer or toasting. */
export const zenOutboxShowsRefusal = (entry: ZenOutboxEntry) => {
  if (entry.kind === "reopen") return false;
  if (
    entry.kind === "message" &&
    entry.pins !== undefined &&
    entry.text === zenPinsMessage(entry.pins.pins)
  )
    return false;
  return true;
};

/**
 * A settled entry every window had time to read, which the outbox no longer keeps. A refusal stays
 * until the user moves past its item, except for ones with no card refusal (undos and pins-only notes).
 */
export const isZenOutboxSettledStale = (entry: ZenOutboxEntry, now: number) =>
  entry.settled !== undefined &&
  (entry.settled.outcome === "ok" || !zenOutboxShowsRefusal(entry)) &&
  Date.parse(entry.settled.at) + SETTLED_STALE_MS <= now;

/** Waited too long unsent: it no longer goes out on its own. An undo still goes, late or not. */
export const isZenOutboxExpired = (entry: ZenOutboxEntry, now: number) =>
  entry.settled === undefined &&
  entry.kind !== "reopen" &&
  canTakeBackZenOutbox(entry) &&
  Date.parse(entry.queuedAt) + ZEN_OUTBOX_EXPIRE_MS <= now;

/** One queued answer per request: answering again offline replaces it. */
export function zenOutboxAnswerId(environmentId: string, requestId: string) {
  return `answer:${environmentId}:${requestId}`;
}

function unite(left: ReadonlyArray<string> | undefined, right: ReadonlyArray<string>) {
  return [...new Set([...(left ?? []), ...right])];
}

/**
 * Applies changes to the outbox as one window finds it, each only where the outbox still is as the
 * change expects, so a window that has not heard another's change never undoes it. `now` is the
 * store's clock at the change.
 */
export function applyZenOutboxOps(
  start: ZenOutboxEntries,
  ops: ReadonlyArray<ZenOutboxOp>,
  now: number,
  startGone: ZenOutboxGone = {},
  startReceipts: ZenOutboxReceipts = {},
): {
  readonly entries: ZenOutboxEntries;
  readonly results: ReadonlyArray<ZenOutboxOpResult>;
  readonly gone: ZenOutboxGone;
  readonly receipts: ZenOutboxReceipts;
} {
  const entries: Record<string, ZenOutboxEntry> = { ...start };
  const gone: Record<string, string> = Object.fromEntries(
    Object.entries(startGone).filter(([, at]) => Date.parse(at) + GONE_MS > now),
  );
  const receipts: Record<string, { readonly at: string; readonly result: ZenOutboxOpResult }> =
    Object.fromEntries(
      Object.entries(startReceipts).filter(([, saved]) => Date.parse(saved.at) + GONE_MS > now),
    );
  const results: ZenOutboxOpResult[] = [];
  const record = (op: ZenOutboxOp, result: ZenOutboxOpResult) => {
    results.push(result);
    if ("opId" in op && op.opId !== undefined) receipts[op.opId] = { at: iso(now), result };
  };
  const remove = (ids: ReadonlyArray<string>) => {
    const removed = ids.flatMap((id) => (entries[id] === undefined ? [] : [entries[id]!]));
    for (const id of ids) delete entries[id];
    for (const entry of removed) {
      gone[entry.commandId] = iso(now);
      // A window that never read the refusal learns from this that its entry did not land.
      if (entry.settled?.outcome === "refused") gone[`refused:${entry.commandId}`] = iso(now);
    }
    return removed;
  };
  const notesOf = (parent: ZenOutboxEntry) =>
    zenOutboxNotesAfter(entries, parent.id)
      .filter(
        (note) =>
          note.settled === undefined &&
          canTakeBackZenOutbox(note) &&
          (parent.queuedBy === undefined ||
            note.queuedBy === undefined ||
            note.queuedBy === parent.queuedBy),
      )
      .map((note) => note.id);
  for (const op of ops) {
    if ("opId" in op && op.opId !== undefined) {
      const prior =
        "claimReceipts" in op
          ? op.claimReceipts?.findLast((id) => receipts[id] !== undefined)
          : undefined;
      if (prior !== undefined) {
        const kept = receipts[prior]!;
        for (const id of op.claimReceipts!) delete receipts[id];
        receipts[op.opId] = { at: iso(now), result: kept.result };
        results.push(kept.result);
        continue;
      }
      if (receipts[op.opId] !== undefined) {
        results.push(receipts[op.opId]!.result);
        continue;
      }
    }
    const current = entries[op.op === "queue" ? op.entry.id : op.id];
    const same =
      current !== undefined &&
      current.commandId === (op.op === "queue" ? op.entry.commandId : op.commandId);
    switch (op.op) {
      case "queue": {
        if (same) {
          record(op, { took: true, removed: [] });
          break;
        }
        if (gone[op.entry.commandId] !== undefined) {
          record(op, { took: false, removed: [], gone: true });
          break;
        }
        if (op.afterCommand !== undefined && op.entry.kind === "message" && op.entry.after) {
          const after = entries[op.entry.after];
          if (after?.commandId !== op.afterCommand || after.settled?.outcome === "refused") {
            gone[op.entry.commandId] = iso(now);
            record(op, { took: false, removed: [], orphaned: true });
            break;
          }
        }
        // A later answer replaces one no window tried, or one refused; of two given in the same
        // moment in two windows the one stored first stays, and the other window says so.
        const older =
          current !== undefined &&
          (current.queuedAt < op.entry.queuedAt || current.queuedBy === op.entry.queuedBy);
        if (
          current !== undefined &&
          !(older && (canTakeBackZenOutbox(current) || current.settled?.outcome === "refused"))
        ) {
          gone[op.entry.commandId] = iso(now);
          // Handed on untried and never stored, it never went: the page that gave it away reads it
          // as not counted. Its own page may have sent it from memory while the store refused it.
          if (op.claimReceipts !== undefined && op.entry.attemptedAt === undefined)
            gone[`refused:${op.entry.commandId}`] = iso(now);
          record(op, { took: false, removed: [] });
          break;
        }
        const others =
          current !== undefined &&
          op.dropOthersNotes === true &&
          current.queuedBy !== op.entry.queuedBy
            ? notesOf(current)
            : [];
        const removed = [...remove(current === undefined ? [] : [current.id]), ...remove(others)];
        // An answer replaced untried never went: a window that gave it reads it as not counted.
        if (current !== undefined && current.kind === "answer" && canTakeBackZenOutbox(current))
          gone[`refused:${current.commandId}`] ??= iso(now);
        entries[op.entry.id] = op.entry;
        for (const ended of op.ends ?? [])
          if (!Object.values(entries).some((entry) => entry.commandId === ended))
            gone[ended] ??= iso(now);
        record(op, { took: true, removed });
        break;
      }
      case "drop":
        results.push(
          same
            ? { took: true, removed: remove([op.id, ...(op.notes ? notesOf(current) : [])]) }
            : { took: false, removed: [] },
        );
        break;
      case "take-back":
        // Taken back before any copy of it reached the store, the entry stays out of it.
        if (!same && gone[op.commandId] === undefined) {
          gone[op.commandId] = iso(now);
          gone[`refused:${op.commandId}`] = iso(now);
          // Notes it took back with it, gone too, so a late copy of them is not moved again.
          for (const held of op.held ?? []) gone[held.commandId] ??= iso(now);
          record(op, { took: true, removed: [] });
          break;
        }
        record(
          op,
          same && canTakeBackZenOutbox(current) && current.settled === undefined
            ? { took: true, removed: remove([op.id, ...notesOf(current)]) }
            : { took: false, removed: [] },
        );
        break;
      case "claim": {
        const free =
          same &&
          current.settled === undefined &&
          !zenOutboxWaits(entries, current) &&
          zenOutboxHeldUntil(current, now, op.by) === null &&
          zenOutboxBackoffUntil(current, now) === null;
        if (!free) {
          results.push({ took: false, removed: [] });
          break;
        }
        entries[op.id] = {
          ...current,
          attemptedAt: current.attemptedAt ?? iso(now),
          claim: { by: op.by, until: iso(now + CLAIM_MS) },
          landed: unite(current.landed, op.landed),
        };
        results.push({ took: true, removed: [] });
        break;
      }
      case "release": {
        if (!same || current.settled !== undefined || current.claim?.by !== op.by) {
          results.push({ took: false, removed: [] });
          break;
        }
        const { claim: _claim, ...rest } = current;
        entries[op.id] = {
          ...rest,
          attempts: (current.attempts ?? 0) + 1,
          retryAt: op.retryAt,
          landed: unite(current.landed, op.landed),
        } as ZenOutboxEntry;
        results.push({ took: true, removed: [] });
        break;
      }
      case "settle": {
        // A closing page ended an entry that never reached the store, and its user moved past it:
        // the page that takes the hand-off still does what that end does, once.
        if (current === undefined && op.entry !== undefined && gone[op.commandId] === undefined) {
          gone[op.commandId] = iso(now);
          if (op.outcome === "refused") gone[`refused:${op.commandId}`] = iso(now);
          record(op, { took: true, removed: [] });
          break;
        }
        if (
          !same ||
          current.settled !== undefined ||
          (op.expired === true && !canTakeBackZenOutbox(current))
        ) {
          record(op, { took: false, removed: [] });
          break;
        }
        if (op.drop) {
          // Notes after an entry that was refused can never go: they leave with it.
          const notes = op.outcome === "refused" ? notesOf(current) : [];
          const removed = remove([op.id, ...notes]);
          if (op.outcome === "refused") gone[`refused:${op.commandId}`] = iso(now);
          record(op, { took: true, removed });
          break;
        }
        // The mark stays for the window that queued it; notes waiting on a refused entry go now.
        const droppedNotes = op.outcome === "refused" ? remove(notesOf(current)) : [];
        const { claim: _claim, ...rest } = current;
        entries[op.id] = {
          ...rest,
          settled: {
            outcome: op.outcome,
            at: iso(now),
            by: op.by,
            ...(op.message === null ? {} : { message: op.message }),
            ...(op.notesSent ? { notesSent: true as const } : {}),
            ...(op.expired === true ? { expired: true as const } : {}),
          },
        } as ZenOutboxEntry;
        record(op, { took: true, removed: droppedNotes });
        break;
      }
    }
  }
  return { entries, results, gone, receipts };
}

function entriesOf(value: unknown): Record<string, ZenOutboxEntry> {
  if (typeof value !== "object" || value === null) return {};
  const entries: Record<string, ZenOutboxEntry> = {};
  for (const [id, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry !== "object" || entry === null) continue;
    const stored = entry as ZenOutboxEntry & {
      readonly commandId?: string;
      readonly sendingAt?: string;
      readonly sendingBy?: string;
    };
    // A send in progress under the earlier format belongs to a window that is gone.
    const { sendingAt: _at, sendingBy: _by, ...rest } = stored;
    // Entries saved before they carried a command id get one from what never changes about
    // them, so every window derives the same id and a replay is still recognized.
    entries[id] = {
      ...rest,
      commandId: CommandId.make(stored.commandId ?? `zen-outbox:${stored.id}:${stored.queuedAt}`),
    } as ZenOutboxEntry;
  }
  return entries;
}

/** The outbox saved in this browser's storage by an earlier version, under either of its keys. */
export function readLegacyZenOutbox(
  raw: string | null,
  legacyRaw: string | null,
): ZenOutboxEntries {
  try {
    if (raw !== null) return entriesOf((JSON.parse(raw) as { entries?: unknown }).entries);
    if (legacyRaw !== null)
      return entriesOf((JSON.parse(legacyRaw) as { state?: { entries?: unknown } }).state?.entries);
  } catch {
    // A value that does not parse holds nothing this device can still send.
  }
  return {};
}

export const LEGACY_ZEN_OUTBOX_KEYS = ["t3code:zen-outbox:v2", "t3code:zen-outbox:v1"] as const;
