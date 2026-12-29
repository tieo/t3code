// oxlint-disable effecttsgo/global-fetch, effecttsgo/global-timers, effecttsgo/global-console -- Reports from error handlers and atom subscriptions, outside an Effect runtime.
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import {
  createErrorReporter,
  trackStuckEpisodes,
  type ErrorReport,
  type ErrorReporter,
  type StuckEpisodes,
} from "@t3tools/shared/errorReporting";

import type { EnvironmentPresentation } from "./connection/index.ts";
import { isRpcClientError } from "./rpc/client.ts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

/**
 * Client error reporting. Clients carry no intake address: each server that has one hands its
 * DSN out in its configuration, and the client keeps the last one it saw per environment, so an
 * environment that stopped answering is still reported through its own intake.
 */

/** How long an environment may keep reconnecting before it is reported. */
export const RECONNECT_STUCK_BOUND_MS = 5 * 60 * 1000;

export type ClientSurface = "web" | "desktop" | "mobile" | "mobile-nitro";

export interface ClientErrorReportingOptions {
  readonly surface: ClientSurface;
  readonly release: string;
  readonly tags?: Readonly<Record<string, string>>;
  readonly createReporter?: (
    dsn: string,
    sampleRate: number,
    environment: string | undefined,
  ) => ErrorReporter;
  readonly now?: () => number;
  /** Returns a cancel function. */
  readonly setTimer?: (run: () => void, ms: number) => () => void;
}

export interface ClientErrorReporting {
  readonly enabled: () => boolean;
  readonly setActive: (active: boolean) => void;
  /**
   * Reports through `environmentId`'s own intake, or without one through the intake of the
   * environment that serves this app. Never through another environment's: that can be someone
   * else's server.
   */
  readonly report: (report: ErrorReport, environmentId?: EnvironmentId) => void;
  /** Feeds the current environments; call on every change of their presentations. */
  readonly observe: (presentations: ReadonlyMap<EnvironmentId, EnvironmentPresentation>) => void;
}

interface Watched {
  readonly episodes: StuckEpisodes;
  label: string;
  error: string | null;
  /** Reported blocked since it last connected. */
  blockedReported: boolean;
  reconnecting: boolean;
  reported: boolean;
  cancelTimer: (() => void) | null;
}

const minutes = (ms: number) => Math.round(ms / 60_000);

export function createClientErrorReporting(
  options: ClientErrorReportingOptions,
): ClientErrorReporting {
  const now = options.now ?? Date.now;
  const setTimer =
    options.setTimer ??
    ((run: () => void, ms: number) => {
      const timer = setTimeout(run, ms);
      return () => clearTimeout(timer);
    });
  const createReporter =
    options.createReporter ??
    ((dsn: string, sampleRate: number, environment: string | undefined) =>
      createErrorReporter({
        dsn,
        sampleRate,
        ...(environment === undefined ? {} : { environment }),
        release: options.release,
        platform: "javascript",
        tags: { surface: options.surface, ...options.tags },
        appRoots: [],
        fetch: (url, init) => fetch(url, init),
        onSendFailure: ({ cause, failed }) =>
          console.debug(
            failed === 1
              ? "[error-reporting] reports could not be sent"
              : `[error-reporting] ${failed} reports could not be sent`,
            cause ?? "",
          ),
      }));
  const reporters = new Map<string, ErrorReporter>();
  const dsnByEnvironment = new Map<EnvironmentId, string>();
  const watched = new Map<EnvironmentId, Watched>();
  let primaryEnvironmentId: EnvironmentId | undefined;

  const reporterFor = (environmentId: EnvironmentId | undefined): ErrorReporter | undefined => {
    const owner = environmentId ?? primaryEnvironmentId;
    const dsn = owner === undefined ? undefined : dsnByEnvironment.get(owner);
    return dsn === undefined ? undefined : reporters.get(dsn);
  };

  const report: ClientErrorReporting["report"] = (input, environmentId) => {
    reporterFor(environmentId)?.report(input);
  };

  const watch = (environmentId: EnvironmentId, label: string): Watched => {
    const existing = watched.get(environmentId);
    if (existing !== undefined) return existing;
    const created: Watched = {
      label,
      error: null,
      blockedReported: false,
      reconnecting: false,
      reported: false,
      cancelTimer: null,
      episodes: trackStuckEpisodes({
        boundMs: RECONNECT_STUCK_BOUND_MS,
        onStuck: (ms) => {
          created.reported = true;
          report(
            {
              kind: "reconnect",
              fingerprint: [options.surface, environmentId],
              level: "warning",
              state: true,
              // oxlint-disable-next-line t3code/no-untranslated-copy -- goes to the error intake, never shown
              message: `${created.label} reconnecting for ${minutes(ms)} min${created.error === null ? "" : `: ${created.error}`}`,
              tags: { environment: created.label },
            },
            environmentId,
          );
        },
        onRecovered: (ms) =>
          report(
            {
              kind: "reconnect",
              fingerprint: [options.surface, environmentId],
              level: "info",
              state: true,
              // oxlint-disable-next-line t3code/no-untranslated-copy -- goes to the error intake, never shown
              message: `${created.label} connected again after ${minutes(ms)} min`,
              tags: { environment: created.label },
            },
            environmentId,
          ),
      }),
    };
    watched.set(environmentId, created);
    return created;
  };

  const stopTimer = (entry: Watched) => {
    entry.cancelTimer?.();
    entry.cancelTimer = null;
  };

  let active = true;
  const checkReconnect = (entry: Watched, at: number) => {
    if (!active || entry.reported || entry.cancelTimer !== null) return;
    entry.episodes.failing(at);
    entry.cancelTimer = setTimer(() => {
      entry.cancelTimer = null;
      entry.episodes.failing(now());
    }, RECONNECT_STUCK_BOUND_MS);
  };

  const setActive = (next: boolean) => {
    if (active === next) return;
    active = next;
    for (const entry of watched.values()) {
      if (!entry.reconnecting) continue;
      if (active) checkReconnect(entry, now());
      else {
        stopTimer(entry);
        // A reported outage still needs its recovery event when the app returns.
        if (!entry.reported) entry.episodes.reset();
      }
    }
  };

  const observe: ClientErrorReporting["observe"] = (presentations) => {
    primaryEnvironmentId = undefined;
    for (const [environmentId, presentation] of presentations) {
      if (presentation.entry.target._tag === "PrimaryConnectionTarget") {
        primaryEnvironmentId = environmentId;
      }
      const config = presentation.serverConfig?.observability.errorReporting;
      if (config !== undefined && dsnByEnvironment.get(environmentId) !== config.dsn) {
        dsnByEnvironment.set(environmentId, config.dsn);
        if (!reporters.has(config.dsn)) {
          reporters.set(
            config.dsn,
            createReporter(config.dsn, config.sampleRate, config.environment),
          );
        }
      }
    }
    for (const [environmentId, entry] of watched) {
      if (!presentations.has(environmentId)) {
        stopTimer(entry);
        watched.delete(environmentId);
      }
    }
    if (reporters.size === 0) return;

    const at = now();
    for (const [environmentId, presentation] of presentations) {
      const { connection } = presentation;
      const entry = watch(environmentId, presentation.entry.target.label);
      entry.label = presentation.entry.target.label;
      if (connection.error !== null) entry.error = connection.error;

      // Once per time it stops connecting: a host that refuses on every retry reports once.
      if (connection.phase === "error" && !entry.blockedReported) {
        entry.blockedReported = true;
        report(
          {
            kind: "connection-blocked",
            level: "warning",
            state: true,
            // oxlint-disable-next-line t3code/no-untranslated-copy -- goes to the error intake, never shown
            message: `${entry.label} refused the connection${connection.error === null ? "" : `: ${connection.error}`}`,
            tags: { environment: entry.label },
          },
          environmentId,
        );
      }

      // A machine that is often offline is expected not to answer; a device waiting for the
      // host's approval is waiting on a person.
      const failing =
        presentation.entry.enabled &&
        (connection.phase === "connecting" || connection.phase === "reconnecting") &&
        connection.awaitingApproval !== true &&
        presentation.serverConfig?.environment.alwaysOn !== false;
      entry.reconnecting = failing;
      if (failing) {
        checkReconnect(entry, at);
      } else {
        entry.reported = false;
        stopTimer(entry);
        if (connection.phase === "connected") entry.episodes.recovered(at);
        else entry.episodes.reset();
        if (connection.phase === "connected") {
          entry.error = null;
          entry.blockedReported = false;
        }
      }
    }
  };

  return {
    enabled: () => reporters.size > 0,
    report,
    setActive,
    observe,
  };
}

let installed: ClientErrorReporting | null = null;

/** Makes `reportClientError` reach this instance. One per app. */
export function installClientErrorReporting(reporting: ClientErrorReporting): void {
  installed = reporting;
}

/** Cheap when reporting is off: one null check. */
export function reportClientError(report: ErrorReport, environmentId?: EnvironmentId): void {
  installed?.report(report, environmentId);
}

/**
 * Reports a failure the app shows the user (error toast, error banner, alert). The title and
 * detail group it, with ids and numbers normalized; rich (non-text) content is left out.
 */
export function reportShownFailure(
  where: "toast" | "alert" | "banner",
  title: unknown,
  detail?: unknown,
  environmentId?: EnvironmentId,
): void {
  if (installed === null) return;
  const message = [title, detail]
    .filter((part): part is string => typeof part === "string" && part.trim() !== "")
    .join(": ");
  if (message === "") return;
  installed.report({ kind: `shown-${where}`, message }, environmentId);
}

/** A thread sync waiting this long without its answer is reported. */
export const SLOW_THREAD_SYNC_REPORT_AFTER_MS = 15_000;
const SLOW_THREAD_SYNC_REPEAT_MS = 24 * 60 * 60 * 1000;
const slowThreadSyncReports = new Map<string, number>();

/**
 * Tells where a session sees it that a thread's sync stays slow. Once per thread per day while
 * this app runs; carries the sync step and whether the host acknowledged the request, never
 * anything of the thread's content.
 */
export function reportSlowThreadSync(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
  readonly at: number;
  readonly step: string;
  readonly acknowledged: boolean;
}): void {
  if (installed === null || !installed.enabled()) return;
  const key = `${input.environmentId}\u0000${input.threadId}`;
  const last = slowThreadSyncReports.get(key);
  if (last !== undefined && input.at - last < SLOW_THREAD_SYNC_REPEAT_MS) return;
  for (const [other, reportedAt] of slowThreadSyncReports) {
    if (input.at - reportedAt >= SLOW_THREAD_SYNC_REPEAT_MS) slowThreadSyncReports.delete(other);
  }
  slowThreadSyncReports.set(key, input.at);
  installed.report(
    {
      kind: "thread-sync-slow",
      level: "warning",
      state: true,
      // oxlint-disable-next-line t3code/no-untranslated-copy -- goes to the error intake, never shown
      message: `thread sync waiting ${SLOW_THREAD_SYNC_REPORT_AFTER_MS / 1000} s`,
      tags: { thread: input.threadId, step: input.step, acknowledged: String(input.acknowledged) },
      fingerprint: ["thread-sync-slow", String(input.acknowledged)],
    },
    input.environmentId,
  );
}

const missingAttentionCardBodyReports = new Set<string>();

/**
 * Reports once per card key when an open attention card has no resolved message body after its
 * thread projection loaded, so blank-card regressions reach GlitchTip with structural metadata.
 */
export function reportMissingAttentionCardBody(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
  readonly cardKey: string;
  readonly cardKind: string;
  readonly hasUnansweredMessageId: boolean;
  readonly hasSourceRunId: boolean;
  readonly messageCount: number;
  readonly visibleItemCount: number;
}): void {
  if (installed === null || !installed.enabled()) return;
  if (missingAttentionCardBodyReports.has(input.cardKey)) return;
  missingAttentionCardBodyReports.add(input.cardKey);
  installed.report(
    {
      kind: "cards-missing-body",
      level: "error",
      state: true,
      // oxlint-disable-next-line t3code/no-untranslated-copy -- goes to the error intake, never shown
      message: `attention card (${input.cardKind}) rendered without resolved body after projection load`,
      tags: {
        thread: input.threadId,
        cardKind: input.cardKind,
        hasUnansweredMessageId: String(input.hasUnansweredMessageId),
        hasSourceRunId: String(input.hasSourceRunId),
        messageCount: String(input.messageCount),
        visibleItemCount: String(input.visibleItemCount),
      },
      fingerprint: ["cards-missing-body", input.cardKind],
    },
    input.environmentId,
  );
}

const isNotConnected = (error: unknown) =>
  typeof error === "object" &&
  error !== null &&
  (error as { readonly _tag?: unknown })._tag === "EnvironmentRpcUnavailableError";

/**
 * Reports an RPC that ended in a defect or a protocol failure. A query's declared domain
 * errors are answers; a command's (`declared`) are failures its user is shown. And an environment that is not connected is the reconnect report's to tell.
 */
export function reportRpcExit(
  method: string,
  environmentId: EnvironmentId,
  exit: Exit.Exit<unknown, unknown>,
  options?: { readonly declared?: boolean },
): void {
  if (installed === null || Exit.isSuccess(exit)) return;
  for (const reason of exit.cause.reasons) {
    const error = Cause.isDieReason(reason)
      ? reason.defect
      : Cause.isFailReason(reason) &&
          (isRpcClientError(reason.error) ||
            (options?.declared === true && !isNotConnected(reason.error)))
        ? reason.error
        : undefined;
    if (error === undefined) continue;
    installed.report({ kind: "rpc", error, tags: { rpc: method } }, environmentId);
    return;
  }
}
