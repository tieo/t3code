import * as NodeURL from "node:url";

import * as SharedErrorReporting from "@t3tools/shared/errorReporting";
import type { ErrorReport } from "@t3tools/shared/errorReporting";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { hashTelemetryId } from "@t3tools/shared/telemetryId";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as LogLevel from "effect/LogLevel";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import { isLiveStreamBufferCause } from "../orchestration-v2/LiveStreamBudget.ts";

/** Sends unexpected failures to the operator's Sentry-protocol intake, when one is configured. */
export class ErrorReporting extends Context.Service<
  ErrorReporting,
  {
    readonly enabled: boolean;
    /** Synchronous, never fails, and does nothing when reporting is off. */
    readonly report: (report: ErrorReport) => void;
    readonly flush: () => Promise<void>;
  }
>()("t3/observability/ErrorReporting") {}

export const disabled: ErrorReporting["Service"] = ErrorReporting.of({
  enabled: false,
  ...SharedErrorReporting.disabledErrorReporter,
});

// Stack paths are sent relative to the checkout or install that holds apps/server.
function appRoot(): string | undefined {
  const file = NodeURL.fileURLToPath(import.meta.url);
  const at = file.lastIndexOf("/apps/server/");
  return at === -1 ? undefined : file.slice(0, at);
}

const make = Effect.fn("ErrorReporting.make")(function* () {
  const config = yield* ServerConfig.ServerConfig;
  // Read once by the config; agent processes this server starts must not inherit them.
  SharedErrorReporting.removeErrorReportingEnv(yield* HostProcess.Environment);
  const settings = config.errorReporting;
  if (settings === undefined || settings.dsn === "") return disabled;
  const hostname = yield* HostProcess.Hostname;
  const home = yield* HostProcess.HomeDirectory;
  const username = yield* HostProcess.Username;
  const platform = yield* HostProcess.Platform;
  const root = appRoot();
  const http = yield* HttpClient.HttpClient;
  const context = yield* Effect.context<never>();
  const reporter = SharedErrorReporting.createErrorReporter({
    dsn: settings.dsn,
    sampleRate: settings.sampleRate,
    release: `t3code@${packageJson.version}`,
    platform: "node",
    environment: settings.environment,
    serverName: hostname,
    tags: { surface: "server", os: platform },
    appRoots: root === undefined ? [] : [root],
    sensitive: [home, ...(username === null ? [] : [username])],
    fetch: (url, init) =>
      Effect.runPromiseWith(context)(
        http
          .execute(
            HttpClientRequest.post(url).pipe(
              HttpClientRequest.bodyText(String(init.body), "application/x-sentry-envelope"),
            ),
          )
          .pipe(
            Effect.map((response) => new Response(null, { status: response.status })),
            Effect.timeout("5 seconds"),
          ),
      ),
    // Debug only: the reporter's own failures are never reported, which would loop.
    onSendFailure: ({ cause, failed }) =>
      Effect.runForkWith(context)(
        failed === 1
          ? Effect.logDebug("Error reports could not be sent", { cause: String(cause) })
          : Effect.logDebug(`${failed} error reports could not be sent`),
      ),
  });
  return ErrorReporting.of({ enabled: true, ...reporter });
});

export const layer = Layer.effect(ErrorReporting, make());

/**
 * The reporting layer for compositions whose inputs are provided explicitly and must not gain
 * requirements: builds the real reporter when the ambient context carries its config and HTTP
 * client, and stays disabled otherwise.
 */
export const layerOptional = Layer.effect(
  ErrorReporting,
  Effect.gen(function* () {
    const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    const http = yield* Effect.serviceOption(HttpClient.HttpClient);
    if (Option.isNone(config) || Option.isNone(http)) return disabled;
    return yield* make().pipe(
      Effect.provideService(ServerConfig.ServerConfig, config.value),
      Effect.provideService(HttpClient.HttpClient, http.value),
    );
  }),
);

const isCause = (value: unknown): value is Cause.Cause<unknown> => Cause.isCause(value);

function firstCause(message: unknown, cause: Cause.Cause<unknown>): Cause.Cause<unknown> {
  if (cause.reasons.length > 0) return cause;
  const parts = Array.isArray(message) ? message : [message];
  for (const part of parts) {
    if (isCause(part)) return part;
    if (typeof part === "object" && part !== null && "cause" in part) {
      const nested = (part as { readonly cause: unknown }).cause;
      if (isCause(nested)) return nested;
      if (nested !== undefined) return Cause.fail(nested);
    }
  }
  return cause;
}

// Shutdown and cancelled requests interrupt fibers; a pretty-printed cause keeps only its text.
function isInterruption(cause: Cause.Cause<unknown>): boolean {
  if (cause.reasons.length > 0 && Cause.hasInterruptsOnly(cause)) return true;
  return cause.reasons.some((reason) => {
    const value = Cause.isFailReason(reason)
      ? reason.error
      : Cause.isDieReason(reason)
        ? reason.defect
        : undefined;
    if (typeof value === "string") return value.startsWith("InterruptError:");
    return (
      typeof value === "object" &&
      value !== null &&
      (value as { readonly name?: unknown }).name === "InterruptError"
    );
  });
}

/**
 * A baseline capture timing out is the designed fallback: the turn starts without a baseline.
 * The error's message names the run ordinal and scope, so forwarding it would mint one intake
 * issue per thread; the log line's own message is stable and groups every occurrence together.
 */
function isCheckpointBaselineTimeout(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const tagged = error as { readonly _tag?: unknown; readonly cause?: unknown };
  if (tagged._tag !== "CheckpointBaselineCaptureError") return false;
  const cause = tagged.cause;
  return (
    typeof cause === "object" &&
    cause !== null &&
    (cause as { readonly _tag?: unknown })._tag === "TimeoutError"
  );
}

function logText(message: unknown): string | undefined {
  const parts = Array.isArray(message) ? message : [message];
  const text = parts.find((part): part is string => typeof part === "string");
  return text;
}

const MAX_LOG_TAGS = 20;

/**
 * Fields logged beside the message (`Effect.logWarning(msg, { operation, errorTag })` and
 * `Effect.annotateLogs`) arrive as plain-object message parts or annotations. Forward their
 * primitive values as tags, so an intake event keeps the context the log line carried
 * instead of only its first sentence; the reporter scrubs tag values before sending.
 */
function logTags(message: unknown, annotations: unknown): Record<string, string> | undefined {
  const sources: Array<Record<string, unknown>> = [];
  if (typeof annotations === "object" && annotations !== null) {
    sources.push(annotations as Record<string, unknown>);
  }
  for (const part of Array.isArray(message) ? message : [message]) {
    if (typeof part !== "object" || part === null || Cause.isCause(part)) continue;
    const prototype: unknown = Object.getPrototypeOf(part);
    if (prototype !== Object.prototype && prototype !== null) continue;
    sources.push(part as Record<string, unknown>);
  }
  const tags: Record<string, string> = {};
  for (const source of sources) {
    for (const [key, value] of Object.entries(source)) {
      if (key === "cause" || Object.keys(tags).length >= MAX_LOG_TAGS) continue;
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
        tags[key] = String(value);
      }
    }
    if (Object.keys(tags).length >= MAX_LOG_TAGS) break;
  }
  return Object.keys(tags).length === 0 ? undefined : tags;
}

function annotationCause(annotations: unknown): Cause.Cause<unknown> | undefined {
  if (typeof annotations !== "object" || annotations === null || !("cause" in annotations)) {
    return undefined;
  }
  const nested = (annotations as { readonly cause: unknown }).cause;
  return isCause(nested) ? nested : Cause.fail(nested);
}

/** Reports every log at `minLevel` or above, a defect as `defect`. */
export const logger = (
  reporting: ErrorReporting["Service"],
  minLevel: LogLevel.LogLevel,
): Logger.Logger<unknown, void> =>
  Logger.make((options) => {
    if (!LogLevel.isGreaterThanOrEqualTo(options.logLevel, minLevel)) return;
    const annotations: unknown = (options as { readonly annotations?: unknown }).annotations;
    const fromMessage = firstCause(options.message, options.cause);
    const cause =
      fromMessage.reasons.length > 0 ? fromMessage : (annotationCause(annotations) ?? fromMessage);
    if (isInterruption(cause)) return;
    // A full live buffer is expected backpressure; its owner resubscribes from its last sequence.
    if (isLiveStreamBufferCause(cause)) return;
    const defect = cause.reasons.find(Cause.isDieReason);
    const failure = cause.reasons.find(Cause.isFailReason);
    const error = defect?.defect ?? failure?.error;
    const message = logText(options.message);
    const tags = logTags(options.message, annotations);
    reporting.report({
      kind: defect !== undefined ? "defect" : "logged",
      level:
        options.logLevel === "Fatal" ? "fatal" : options.logLevel === "Error" ? "error" : "warning",
      ...(error === undefined || isCheckpointBaselineTimeout(error) ? {} : { error }),
      ...(message === undefined ? {} : { message }),
      ...(tags === undefined ? {} : { tags }),
    });
  });

/** How long a linked environment may stay unreachable before it is reported. */
const PEER_UNREACHABLE_BOUND_MS = 5 * 60 * 1000;

/**
 * Turns failed attempts to reach linked environments into one report when one has stayed
 * unreachable past the bound, and one when it answers again.
 */
export const makePeerReachability = Effect.fn("ErrorReporting.makePeerReachability")(function* () {
  const reporting = Option.getOrElse(yield* Effect.serviceOption(ErrorReporting), () => disabled);
  const episodes = new Map<string, SharedErrorReporting.StuckEpisodes>();
  const minutes = (ms: number) => Math.round(ms / 60_000);
  // The peer's name is its owner's; this server's intake gets a stable hash of its id instead.
  const episodesFor = (environmentId: string) => {
    const peer = hashTelemetryId(environmentId).slice(0, 12);
    const existing = episodes.get(environmentId);
    if (existing !== undefined) return existing;
    const created = SharedErrorReporting.trackStuckEpisodes({
      boundMs: PEER_UNREACHABLE_BOUND_MS,
      onStuck: (ms) =>
        reporting.report({
          kind: "peer-unreachable",
          level: "warning",
          state: true,
          message: `Linked environment ${peer} unreachable for ${minutes(ms)} min`,
          fingerprint: ["peer-unreachable", peer],
          tags: { peer },
        }),
      onRecovered: (ms) =>
        reporting.report({
          kind: "peer-recovered",
          level: "info",
          state: true,
          message: `Linked environment ${peer} reachable again after ${minutes(ms)} min`,
          fingerprint: ["peer-recovered", peer],
          tags: { peer },
        }),
    });
    episodes.set(environmentId, created);
    return created;
  };
  return {
    failed: (environmentId: string) =>
      Clock.currentTimeMillis.pipe(Effect.map((at) => episodesFor(environmentId).failing(at))),
    reached: (environmentId: string) =>
      Clock.currentTimeMillis.pipe(Effect.map((at) => episodes.get(environmentId)?.recovered(at))),
  };
});
