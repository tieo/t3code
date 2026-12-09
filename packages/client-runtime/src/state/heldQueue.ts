// @effect-diagnostics globalDate:off -- presentation helpers read wall clock when callers omit nowMs.
import type { EnvironmentId, OrchestrationV2QueueHoldReason, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";
import { mFallback, msg, part, plural, type M } from "gt-i18n";

import { scopedThreadKey, scopeThreadRef } from "../environment/scoped.ts";
import type { HeldQueueSummary } from "./models.ts";
import type { QueuedThreadRun } from "./threadWorkflows.ts";

export type HeldQueueTone = "warning" | "error" | "info";

export type HeldQueueReasonIcon =
  | "rotate-ccw"
  | "circle-stop"
  | "triangle-alert"
  | "gauge"
  | "inbox"
  | "loader";

export type HeldQueuePrimaryKind = "send" | "switchModel" | "sending";

export interface HeldQueuePresentation {
  readonly tone: HeldQueueTone;
  readonly icon: HeldQueueReasonIcon;
  readonly count: number;
  readonly isMulti: boolean;
  readonly isSending: boolean;
  readonly waitAge: string | null;
  readonly reasonLabel: string;
  readonly reasonShort: string;
  readonly primaryKind: HeldQueuePrimaryKind;
  readonly primaryLabel: string;
  readonly showSecondarySend: boolean;
  readonly sidebarBadge: string;
  readonly sidebarMeta: string;
  readonly phoneBadge: string;
  readonly unsentCountLabel: string;
}

const HELD_PREVIEW_MAX_CHARS = 160;

export function splitQueuedRuns<T extends Pick<QueuedThreadRun, "run">>(
  queuedRuns: ReadonlyArray<T>,
): {
  readonly heldRuns: ReadonlyArray<T>;
  readonly unheldQueuedRuns: ReadonlyArray<T>;
} {
  const heldRuns: Array<T> = [];
  const unheldQueuedRuns: Array<T> = [];
  for (const entry of queuedRuns) {
    if (entry.run.queueHeld === true) {
      heldRuns.push(entry);
    } else {
      unheldQueuedRuns.push(entry);
    }
  }
  return { heldRuns, unheldQueuedRuns };
}

function normalizeHeldPreview(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const singleLine = raw.replace(/\s+/g, " ").trim();
  if (singleLine.length === 0) return null;
  return singleLine.length > HELD_PREVIEW_MAX_CHARS
    ? `${singleLine.slice(0, HELD_PREVIEW_MAX_CHARS - 1).trimEnd()}…`
    : singleLine;
}

export function deriveHeldQueueSummaryFromRuns(input: {
  readonly heldRuns: ReadonlyArray<Pick<QueuedThreadRun, "run" | "text">>;
  readonly usageLimitResetAt?: string | null | undefined;
}): HeldQueueSummary | null {
  if (input.heldRuns.length === 0) return null;
  let earliestHeldAt: string | null = null;
  let earliestMs = Number.POSITIVE_INFINITY;
  let reason: OrchestrationV2QueueHoldReason | null = null;
  let firstPreview: string | null = null;
  let retryAt: string | null = null;
  let retries = true;
  for (const entry of input.heldRuns) {
    // The retry fires only while every held message waits on the failure.
    if (entry.run.queueHoldReason !== "failure" || entry.run.queueRetryAt === undefined) {
      retries = false;
    } else if (retryAt === null) {
      retryAt = DateTime.formatIso(entry.run.queueRetryAt);
    }
    const heldAt = entry.run.queueHeldAt ?? entry.run.requestedAt;
    const ms = DateTime.toEpochMillis(heldAt);
    if (ms < earliestMs) {
      earliestMs = ms;
      earliestHeldAt = DateTime.formatIso(heldAt);
    }
    if (reason === null && entry.run.queueHoldReason !== undefined) {
      reason = entry.run.queueHoldReason;
    }
    if (firstPreview === null) {
      firstPreview = normalizeHeldPreview(entry.text);
    }
  }
  return {
    count: input.heldRuns.length,
    earliestHeldAt,
    reason,
    firstPreview,
    usageLimitResetAt: reason === "usageLimit" ? (input.usageLimitResetAt ?? null) : null,
    retryAt: retries ? retryAt : null,
  };
}

export function resolveHeldQueueTone(
  reason: OrchestrationV2QueueHoldReason | null | undefined,
  isSending: boolean,
): HeldQueueTone {
  if (isSending) return "info";
  if (reason === "failure") return "error";
  return "warning";
}

function resolveHeldQueueIcon(
  reason: OrchestrationV2QueueHoldReason | null | undefined,
  isSending: boolean,
): HeldQueueReasonIcon {
  if (isSending) return "loader";
  switch (reason) {
    case "restart":
      return "rotate-ccw";
    case "stop":
      return "circle-stop";
    case "failure":
      return "triangle-alert";
    case "usageLimit":
      return "gauge";
    default:
      return "inbox";
  }
}

export function formatHeldWaitAge(
  earliestHeldAt: string | null | undefined,
  nowMs: number = Date.now(),
  resolve: M = mFallback,
): string | null {
  if (!earliestHeldAt) return null;
  const timestamp = Date.parse(earliestHeldAt);
  if (Number.isNaN(timestamp)) return null;
  const deltaSeconds = Math.max(0, Math.floor((nowMs - timestamp) / 1000));
  if (deltaSeconds < 60) {
    return resolve(msg({ context: "compact elapsed time, under one minute" })`<1m`);
  }
  const deltaMinutes = Math.floor(deltaSeconds / 60);
  if (deltaMinutes < 60) {
    return resolve(
      msg({ context: "compact elapsed minutes" })`${{ count: String(deltaMinutes) }}m`,
    );
  }
  const deltaHours = Math.floor(deltaMinutes / 60);
  if (deltaHours < 24) {
    return resolve(msg({ context: "compact elapsed hours" })`${{ count: String(deltaHours) }}h`);
  }
  const deltaDays = Math.floor(deltaHours / 24);
  return resolve(msg({ context: "compact elapsed days" })`${{ count: String(deltaDays) }}d`);
}

function defaultFormatClock(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${hours}:${minutes}`;
}

/**
 * A limited thread's status, with the time its limit resets when that is known and still ahead
 * (see `limitResetAhead`): the time it can continue, and with auto-resume armed the time it does.
 */
export function limitedThreadStatusLabel(input: {
  readonly resetAheadAt: string | null | undefined;
  readonly formatClock?: ((iso: string) => string) | undefined;
  readonly resolve?: M | undefined;
}): string {
  const resolve = input.resolve ?? mFallback;
  const clock = input.resetAheadAt
    ? (input.formatClock ?? defaultFormatClock)(input.resetAheadAt)
    : "";
  return clock
    ? resolve(
        msg({
          context: "thread status: usage limited until the time its limit resets",
        })`Limited · ${{ time: clock }}`,
      )
    : resolve(msg({ context: "thread status: usage limited" })`Limited`);
}

/** Whether a limited thread's reset is still ahead; a row subscribes to this, not the clock. */
export function limitResetAhead(resetAt: string | null | undefined, nowMs: number): boolean {
  return resetAt ? Date.parse(resetAt) > nowMs : false;
}

export function resolveHeldQueuePresentation(input: {
  readonly summary: HeldQueueSummary;
  readonly isSending?: boolean | undefined;
  readonly nowMs?: number | undefined;
  readonly formatClock?: ((iso: string) => string) | undefined;
  readonly resolve?: M | undefined;
}): HeldQueuePresentation {
  const resolve = input.resolve ?? mFallback;
  const formatClock = input.formatClock ?? defaultFormatClock;
  const isSending = input.isSending === true;
  const { summary } = input;
  const count = summary.count;
  const isMulti = count > 1;
  const tone = resolveHeldQueueTone(summary.reason, isSending);
  const icon = resolveHeldQueueIcon(summary.reason, isSending);
  const waitAge = isSending
    ? null
    : formatHeldWaitAge(summary.earliestHeldAt, input.nowMs, resolve);
  const unsentCountLabel = resolve(
    msg({ context: "count of unsent held messages in outbox" })`${{ count: String(count) }} unsent`,
  );

  if (isSending) {
    return {
      tone,
      icon,
      count,
      isMulti,
      isSending: true,
      waitAge: null,
      reasonLabel: resolve(
        msg({ context: "outbox queue state: releasing held messages" })`Sending`,
      ),
      reasonShort: resolve(
        msg({ context: "outbox queue state: releasing held messages" })`Sending`,
      ),
      primaryKind: "sending",
      primaryLabel: resolve(msg({ context: "outbox primary button while sending" })`Sending…`),
      showSecondarySend: false,
      sidebarBadge: resolve(msg({ context: "sidebar status: releasing held messages" })`Sending`),
      sidebarMeta: resolve(
        msg({
          context: "sidebar meta: number of outgoing held messages",
        })`${{ count: String(count) }} outgoing`,
      ),
      phoneBadge: resolve(msg({ context: "mobile outbox badge while sending" })`Sending…`),
      unsentCountLabel,
    };
  }

  const joinAge = (label: string) => (waitAge ? `${label} · ${waitAge}` : label);
  const sendPrimaryLabel = isMulti
    ? resolve(msg({ context: "verb, send all held outbox messages" })`Send all`)
    : resolve(msg({ context: "verb, send single held outbox message" })`Send`);
  const heldCountBadge = resolve(
    msg`${plural(
      { count },
      {
        one: part`${{ count }} held`,
        other: part`${{ count }} held`,
      },
    )}`,
  );

  switch (summary.reason) {
    case "restart": {
      const restartedClock = summary.earliestHeldAt ? formatClock(summary.earliestHeldAt) : "";
      const restartedLabel = restartedClock
        ? resolve(
            msg({
              context: "outbox hold reason: server restarted at time",
            })`Restarted ${{ time: restartedClock }}`,
          )
        : resolve(msg({ context: "outbox hold reason: server restarted" })`Restarted`);
      const restartedShort = resolve(
        msg({ context: "sidebar metadata: server restarted" })`Restarted`,
      );
      return {
        tone,
        icon,
        count,
        isMulti,
        isSending: false,
        waitAge,
        reasonLabel: restartedLabel,
        reasonShort: restartedShort,
        primaryKind: "send",
        primaryLabel: sendPrimaryLabel,
        showSecondarySend: false,
        sidebarBadge: heldCountBadge,
        sidebarMeta: joinAge(restartedShort),
        phoneBadge: joinAge(restartedLabel),
        unsentCountLabel,
      };
    }
    case "stop": {
      const stopped = resolve(msg({ context: "outbox hold reason: user stopped turn" })`Stopped`);
      return {
        tone,
        icon,
        count,
        isMulti,
        isSending: false,
        waitAge,
        reasonLabel: stopped,
        reasonShort: stopped,
        primaryKind: "send",
        primaryLabel: sendPrimaryLabel,
        showSecondarySend: false,
        sidebarBadge: heldCountBadge,
        sidebarMeta: joinAge(stopped),
        phoneBadge: joinAge(stopped),
        unsentCountLabel,
      };
    }
    case "failure": {
      const failedLong = resolve(
        msg({ context: "outbox hold reason: provider failed" })`Provider failed`,
      );
      const failedShort = resolve(msg({ context: "short label for provider failure" })`Failed`);
      return {
        tone,
        icon,
        count,
        isMulti,
        isSending: false,
        waitAge,
        reasonLabel: failedLong,
        reasonShort: failedShort,
        primaryKind: "send",
        primaryLabel: sendPrimaryLabel,
        showSecondarySend: false,
        sidebarBadge: resolve(
          msg({
            context: "sidebar status: provider failed with held count",
          })`Failed · ${{ count: String(count) }}`,
        ),
        sidebarMeta: joinAge(failedLong),
        phoneBadge: joinAge(failedLong),
        unsentCountLabel,
      };
    }
    case "usageLimit": {
      const resetClock = summary.usageLimitResetAt ? formatClock(summary.usageLimitResetAt) : "";
      const reasonLabel = resetClock
        ? resolve(
            msg({
              context: "outbox hold reason: usage limit resets at time",
            })`Limit · ${{ time: resetClock }}`,
          )
        : resolve(msg({ context: "outbox hold reason: usage limit reached" })`Limit`);
      const reasonShort = resetClock
        ? resolve(
            msg({
              context: "compact outbox hold reason: usage limit resets at time",
            })`Limit ${{ time: resetClock }}`,
          )
        : resolve(msg({ context: "outbox hold reason: usage limit reached" })`Limit`);
      const resetsLabel = resetClock
        ? resolve(
            msg({
              context: "sidebar metadata: usage limit resets at time",
            })`Resets ${{ time: resetClock }}`,
          )
        : resolve(msg({ context: "outbox hold reason: usage limit reached" })`Limit`);
      return {
        tone,
        icon,
        count,
        isMulti,
        isSending: false,
        waitAge,
        reasonLabel,
        reasonShort,
        primaryKind: "switchModel",
        primaryLabel: resolve(
          msg({ context: "verb, switch model when usage limited" })`Switch model`,
        ),
        showSecondarySend: true,
        sidebarBadge: resolve(
          msg({
            context: "sidebar status: usage limit with held count",
          })`Limit · ${{ count: String(count) }}`,
        ),
        sidebarMeta: joinAge(resetsLabel),
        phoneBadge: joinAge(reasonShort),
        unsentCountLabel,
      };
    }
    default: {
      const heldPlain = resolve(
        msg({ context: "outbox hold reason: unknown or legacy hold" })`Held`,
      );
      return {
        tone,
        icon,
        count,
        isMulti,
        isSending: false,
        waitAge,
        reasonLabel: heldPlain,
        reasonShort: heldPlain,
        primaryKind: "send",
        primaryLabel: sendPrimaryLabel,
        showSecondarySend: false,
        sidebarBadge: heldCountBadge,
        sidebarMeta: joinAge(heldPlain),
        phoneBadge: joinAge(heldPlain),
        unsentCountLabel,
      };
    }
  }
}

export function resolveOutboxShelfTone<T extends { readonly heldQueue?: HeldQueueSummary | null }>(
  threads: ReadonlyArray<T>,
  sendingKeys?: ReadonlySet<string>,
  keyOf?: (thread: T) => string,
): HeldQueueTone {
  let hasNonSending = false;
  for (const thread of threads) {
    const key = keyOf ? keyOf(thread) : undefined;
    const isSending = key !== undefined && sendingKeys?.has(key) === true;
    if (!isSending) hasNonSending = true;
    if (!isSending && thread.heldQueue?.reason === "failure") {
      return "error";
    }
  }
  return hasNonSending ? "warning" : "info";
}

/**
 * Shared client-side optimistic pending state while a thread's held queue is being released.
 * Keeps the Outbox tray, desktop sidebar, and mobile thread lists synchronized in the blue
 * "Sending" state until the server clears the hold or the RPC fails.
 */
export const heldQueueSendingThreadKeysAtom = Atom.make<ReadonlySet<string>>(
  new Set<string>(),
).pipe(Atom.keepAlive, Atom.withLabel("held-queue-sending-thread-keys"));

export function heldQueueThreadKey(environmentId: EnvironmentId, threadId: ThreadId): string {
  return scopedThreadKey(scopeThreadRef(environmentId, threadId));
}
