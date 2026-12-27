// oxlint-disable effecttsgo/global-timers, effecttsgo/global-date -- Plain promise code called from error handlers on servers and clients, outside an Effect runtime.
import { scrubFeedback } from "./telemetryScrub.ts";

/**
 * Reports unexpected failures to a Sentry-protocol intake (Sentry, GlitchTip) as envelopes.
 * One small sender instead of a Sentry SDK: the SDKs patch fetch, XHR and console globally,
 * which puts work on every request even when nothing fails.
 */

export interface ErrorReportingDsn {
  readonly envelopeUrl: string;
  readonly projectId: string;
}

/** `https://<key>@<host>[/<path>]/<project>`, or null for anything else. */
export function parseErrorReportingDsn(dsn: string): ErrorReportingDsn | null {
  let url: URL;
  try {
    url = new URL(dsn.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username === "") return null;
  const segments = url.pathname.split("/").filter((segment) => segment !== "");
  const projectId = segments.pop();
  if (projectId === undefined) return null;
  const prefix = segments.length === 0 ? "" : `/${segments.join("/")}`;
  const key = encodeURIComponent(decodeURIComponent(url.username));
  return {
    envelopeUrl: `${url.protocol}//${url.host}${prefix}/api/${projectId}/envelope/?sentry_key=${key}&sentry_version=7`,
    projectId,
  };
}

const REDACTED = "[redacted]";
// Only generated IDs identify the thread to the access monitor. Custom request
// keys can contain private text and still go through the ordinary tag scrubber.
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const GENERATED_THREAD_ID = new RegExp(
  `^(?:(?:mcp:)?${UUID}|mcp:launch:[0-9a-f]{64}|thread:mcp:${UUID}:${UUID}:[0-9]+|thread:delegated-task:command%3Amcp%3A${UUID}%3Adelegate-task%3A${UUID})$`,
);
const MESSAGE_MAX_CHARS = 300;
const URL_PATTERN = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>]+/giu;

/** Keeps origin and path; drops credentials and fragment, and redacts every query value. */
export function scrubReportUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return REDACTED;
  }
  const query = Array.from(url.searchParams.keys(), (name) => `${name}=${REDACTED}`).join("&");
  const origin = url.host === "" ? `${url.protocol}//` : `${url.protocol}//${url.host}`;
  return `${origin}${url.pathname}${query === "" ? "" : `?${query}`}`;
}

/** Scrubs URLs, then secrets, emails and absolute paths, and caps the text. */
export function scrubReportText(text: string, sensitive: ReadonlyArray<string> = []): string {
  const withUrls = text.replaceAll(URL_PATTERN, (url) =>
    url.startsWith("file:") ? url : scrubReportUrl(url),
  );
  return scrubFeedback(withUrls, sensitive, MESSAGE_MAX_CHARS);
}

export interface StackFrame {
  readonly function: string;
  readonly filename: string;
  readonly lineno: number;
  readonly colno: number;
  readonly in_app: boolean;
}

const MAX_FRAMES = 30;
// V8 and Hermes: `at fn (location)` or `at location`.
const V8_FRAME = /^\s*at (?:(?:async )?(.+?) \((.+)\)|(?:async )?(.+))$/u;
// JSC and SpiderMonkey: `fn@location`.
const AT_FRAME = /^(.*?)@(.+)$/u;
const LOCATION = /^(.*?):(\d+)(?::(\d+))?$/u;

function frameFilename(location: string, appRoots: ReadonlyArray<string>): string {
  let path = location;
  if (/^https?:\/\//u.test(path)) {
    try {
      return new URL(path).pathname;
    } catch {
      return REDACTED;
    }
  }
  if (path.startsWith("file://")) path = decodeURIComponent(path.slice("file://".length));
  for (const root of appRoots) {
    const prefix = root.endsWith("/") ? root : `${root}/`;
    if (path.startsWith(prefix)) return path.slice(prefix.length);
  }
  const modules = path.lastIndexOf("node_modules/");
  if (modules !== -1) return path.slice(modules);
  // An absolute path outside the app can name the user; keep only the file.
  if (path.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(path) || path.startsWith("~")) {
    return path.split(/[\\/]/u).pop() ?? REDACTED;
  }
  return path;
}

/** Frames oldest first, as Sentry expects, without any absolute path outside the app roots. */
export function parseStack(stack: string, appRoots: ReadonlyArray<string>): StackFrame[] {
  const frames: StackFrame[] = [];
  for (const line of stack.split("\n")) {
    if (frames.length === MAX_FRAMES) break;
    let name: string | undefined;
    let location: string | undefined;
    const v8 = V8_FRAME.exec(line);
    if (v8 !== null) {
      name = v8[1];
      location = v8[2] ?? v8[3];
    } else if (!/^\s/u.test(line)) {
      const at = AT_FRAME.exec(line.trim());
      if (at === null) continue;
      name = at[1];
      location = at[2];
    }
    if (location === undefined) continue;
    // Hermes writes `address at file:line:col`.
    const address = location.lastIndexOf(" at ");
    if (address !== -1) location = location.slice(address + " at ".length);
    const parts = LOCATION.exec(location);
    if (parts === null) continue;
    const filename = frameFilename(parts[1] ?? "", appRoots);
    frames.push({
      function: name === undefined || name === "" ? "?" : name,
      filename,
      lineno: Number(parts[2]),
      colno: Number(parts[3] ?? 0),
      in_app: !filename.includes("node_modules/"),
    });
  }
  return frames.reverse();
}

// Ids, numbers, quoted values and paths differ between occurrences of one failure.
function normalizeForFingerprint(message: string): string {
  return message
    .replaceAll(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/giu, "<id>")
    .replaceAll(/\b[0-9a-f]{8,}\b/giu, "<hex>")
    .replaceAll(/(["'`]).*?\1/gu, "<str>")
    .replaceAll(/\d+/gu, "<n>")
    .replaceAll(/\s+/gu, " ")
    .trim()
    .slice(0, 200);
}

function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function errorFingerprint(
  kind: string,
  type: string,
  message: string,
  topFrame?: StackFrame,
): string {
  const frame = topFrame === undefined ? "" : `${topFrame.filename}:${topFrame.function}`;
  return `${kind}:${fnv1a(`${kind}\n${type}\n${normalizeForFingerprint(message)}\n${frame}`)}`;
}

export type ErrorReportLevel = "fatal" | "error" | "warning" | "info";

export interface ErrorReport {
  /** What failed, as a closed word: `defect`, `rpc`, `send`, `reconnect-stuck`, ... */
  readonly kind: string;
  readonly level?: ErrorReportLevel;
  readonly error?: unknown;
  readonly message?: string;
  readonly tags?: Readonly<Record<string, string>>;
  /** Groups by these parts instead of the error's type and message. */
  readonly fingerprint?: ReadonlyArray<string>;
  /** A change of state (stuck, recovered): never sampled out, never deduplicated. */
  readonly state?: boolean;
}

export interface ErrorReporterOptions {
  readonly dsn: string;
  readonly sampleRate: number;
  readonly release: string;
  readonly platform: "node" | "javascript";
  readonly environment?: string;
  readonly serverName?: string;
  readonly tags: Readonly<Record<string, string>>;
  /** Stack paths under these roots are sent relative to them; other absolute paths lose their directory. */
  readonly appRoots: ReadonlyArray<string>;
  /** Values private to this process (home directory, user name) redacted wherever they appear. */
  readonly sensitive?: ReadonlyArray<string>;
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
  readonly now?: () => number;
  readonly random?: () => number;
  /**
   * Called when posts start failing (`failed` 1, with the cause) and once they succeed again
   * (`failed` the run's total), never once per post.
   */
  readonly onSendFailure?: (failure: { readonly cause: unknown; readonly failed: number }) => void;
}

export interface ErrorReporter {
  readonly report: (report: ErrorReport) => void;
  /** Resolves once every post started so far has settled. */
  readonly flush: () => Promise<void>;
}

export const disabledErrorReporter: ErrorReporter = {
  report: () => {},
  flush: () => Promise.resolve(),
};

const REPEAT_WINDOW_MS = 24 * 60 * 60 * 1000;
const PER_MINUTE = 10;
const PER_HOUR = 100;
const MAX_FINGERPRINTS = 500;
const SEND_TIMEOUT_MS = 5000;

interface Described {
  readonly type: string;
  readonly message: string;
  readonly stack: string | undefined;
}

// A pretty-printed cause carries its stack inside the message.
const EMBEDDED_STACK = /\n\s+at /u;
const NAMED_MESSAGE = /^([A-Za-z_$][\w$]*): ([\s\S]*)$/u;

function describe(error: unknown): Described {
  const described = describeRaw(error);
  const raw =
    described.message === "" ? { ...described, message: emptyMessageDetail(error) } : described;
  const at = raw.message.search(EMBEDDED_STACK);
  if (at === -1) return raw;
  const head = raw.message.slice(0, at);
  const named = raw.type === "Error" ? NAMED_MESSAGE.exec(head) : null;
  return {
    type: named?.[1] ?? raw.type,
    message: named?.[2] ?? head,
    stack: raw.stack ?? raw.message.slice(at + 1),
  };
}

const MAX_CAUSE_DEPTH = 4;
const DETAIL_KEYS = new Set(["_tag", "name", "message", "stack", "cause"]);

// The first cause with a message, as `Type: message`, or undefined when no cause has one.
function causeDetail(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth++) {
    if (typeof current !== "object" || current === null) return undefined;
    const cause = (current as { readonly cause?: unknown }).cause;
    if (cause === undefined || cause === null) return undefined;
    const described = describe(cause);
    if (described.message !== "") return `${described.type}: ${described.message}`;
    current = cause;
  }
  return undefined;
}

// A tagged error declares fields, not a message; without them its report says nothing.
function emptyMessageDetail(error: unknown): string {
  const cause = causeDetail(error);
  if (cause !== undefined) return cause;
  if (typeof error !== "object" || error === null) return "";
  return Object.entries(error)
    .filter(
      ([key, value]) =>
        !DETAIL_KEYS.has(key) &&
        (typeof value === "string" || typeof value === "number" || typeof value === "boolean"),
    )
    .map(([key, value]) => `${key}: ${String(value)}`)
    .join(", ");
}

function describeRaw(error: unknown): Described {
  if (error instanceof Error) {
    const tag = (error as { readonly _tag?: unknown })._tag;
    return {
      type: typeof tag === "string" ? tag : error.name,
      message: error.message,
      stack: error.stack,
    };
  }
  if (typeof error === "object" && error !== null) {
    const record = error as Record<string, unknown>;
    const type =
      typeof record["_tag"] === "string"
        ? record["_tag"]
        : typeof record["name"] === "string"
          ? record["name"]
          : "Error";
    const message = typeof record["message"] === "string" ? record["message"] : "";
    const stack = typeof record["stack"] === "string" ? record["stack"] : undefined;
    return { type, message, stack };
  }
  return {
    type: "Error",
    message: typeof error === "string" ? error : String(error),
    stack: undefined,
  };
}

function eventId(random: () => number): string {
  let id = "";
  for (let index = 0; index < 32; index++) id += Math.floor(random() * 16).toString(16);
  return id;
}

export function createErrorReporter(options: ErrorReporterOptions): ErrorReporter {
  const dsn = parseErrorReportingDsn(options.dsn);
  if (dsn === null) return disabledErrorReporter;
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const sensitive = options.sensitive ?? [];
  const seen = new Map<string, { sentAt: number; repeated: number }>();
  const sentAt: number[] = [];
  let dropped = 0;
  const pending = new Set<Promise<void>>();

  const allowedByRate = (at: number) => {
    while (sentAt.length > 0 && (sentAt[0] ?? 0) <= at - 60 * 60 * 1000) sentAt.shift();
    const lastMinute = sentAt.filter((time) => time > at - 60 * 1000).length;
    return lastMinute < PER_MINUTE && sentAt.length < PER_HOUR;
  };

  let failedInRow = 0;
  const sendFailed = (cause: unknown) => {
    failedInRow++;
    if (failedInRow === 1) options.onSendFailure?.({ cause, failed: 1 });
  };
  const sendSucceeded = () => {
    if (failedInRow > 1) options.onSendFailure?.({ cause: undefined, failed: failedInRow });
    failedInRow = 0;
  };

  const post = (body: string) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
    const sent = options
      .fetch(dsn.envelopeUrl, {
        method: "POST",
        body,
        headers: { "content-type": "application/x-sentry-envelope" },
        keepalive: true,
        signal: controller.signal,
      })
      .then((response) => {
        if (response.ok) sendSucceeded();
        else sendFailed(new Error(`intake answered ${response.status}`));
      })
      .catch(sendFailed)
      .finally(() => {
        clearTimeout(timer);
        pending.delete(sent);
      });
    pending.add(sent);
  };

  const report = (input: ErrorReport) => {
    const at = now();
    const described = input.error === undefined ? undefined : describe(input.error);
    // Kept out of the fingerprint, so one failure with varying causes stays one issue.
    const cause =
      described === undefined || describeRaw(input.error).message === ""
        ? undefined
        : causeDetail(input.error);
    const frames =
      described?.stack === undefined ? [] : parseStack(described.stack, options.appRoots);
    const topFrame = [...frames].reverse().find((frame) => frame.in_app);
    const rawMessage = [input.message, described?.message].filter(Boolean).join("\n");
    const fingerprint =
      input.fingerprint === undefined
        ? errorFingerprint(input.kind, described?.type ?? "message", rawMessage, topFrame)
        : `${input.kind}:${fnv1a(input.fingerprint.join("\n"))}`;

    const extra: Record<string, number> = {};
    if (input.state !== true) {
      const previous = seen.get(fingerprint);
      if (previous !== undefined && at - previous.sentAt < REPEAT_WINDOW_MS) {
        previous.repeated++;
        return;
      }
      if (previous !== undefined && previous.repeated > 0) extra["repeated"] = previous.repeated;
      if (random() >= options.sampleRate) return;
    }
    if (!allowedByRate(at)) {
      dropped++;
      return;
    }
    if (dropped > 0) extra["dropped"] = dropped;
    dropped = 0;
    sentAt.push(at);
    if (input.state !== true) {
      seen.delete(fingerprint);
      seen.set(fingerprint, { sentAt: at, repeated: 0 });
      if (seen.size > MAX_FINGERPRINTS) seen.delete(seen.keys().next().value ?? "");
    }

    const id = eventId(random);
    const event = {
      event_id: id,
      timestamp: at / 1000,
      platform: options.platform,
      level: input.level ?? "error",
      logger: input.kind,
      release: options.release,
      ...(options.environment === undefined ? {} : { environment: options.environment }),
      ...(options.serverName === undefined ? {} : { server_name: options.serverName }),
      tags: Object.fromEntries(
        Object.entries({ ...options.tags, kind: input.kind, ...input.tags }).map(([key, value]) => [
          key,
          input.kind === "thread-runtime-mode" &&
          key === "thread" &&
          GENERATED_THREAD_ID.test(value) &&
          !sensitive.some((part) => part.length > 0 && value.includes(part))
            ? value
            : scrubReportText(value, sensitive),
        ]),
      ),
      fingerprint: [fingerprint],
      ...(input.message === undefined
        ? {}
        : { message: { formatted: scrubReportText(input.message, sensitive) } }),
      ...(described === undefined
        ? {}
        : {
            exception: {
              values: [
                {
                  type: described.type,
                  value: scrubReportText(
                    cause === undefined || described.message.includes(cause)
                      ? described.message
                      : `${described.message}\nCaused by ${cause}`,
                    sensitive,
                  ),
                  ...(frames.length === 0 ? {} : { stacktrace: { frames } }),
                },
              ],
            },
          }),
      ...(Object.keys(extra).length === 0 ? {} : { extra }),
    };
    const header = { event_id: id, sent_at: new Date(at).toISOString() };
    post(
      `${JSON.stringify(header)}\n${JSON.stringify({ type: "event" })}\n${JSON.stringify(event)}`,
    );
  };

  return {
    report: (input) => {
      try {
        report(input);
      } catch (cause) {
        sendFailed(cause);
      }
    },
    flush: async () => {
      while (pending.size > 0) await Promise.all(pending);
    },
  };
}

export interface StuckEpisodes {
  /** A failed attempt, or a check while still failing. Reports once the bound has passed. */
  readonly failing: (at: number) => void;
  /** Ends the episode; reports recovery only for an episode that was reported stuck. */
  readonly recovered: (at: number) => void;
  /** Ends the episode without a report, as when the attempt is no longer wanted. */
  readonly reset: () => void;
}

/**
 * Turns a run of failed attempts into two state changes: stuck once it has lasted `boundMs`,
 * recovered when it ends after that. Retries in between report nothing.
 */
export function trackStuckEpisodes(input: {
  readonly boundMs: number;
  readonly onStuck: (failingForMs: number) => void;
  readonly onRecovered: (failedForMs: number) => void;
}): StuckEpisodes {
  let since: number | null = null;
  let reported = false;
  return {
    failing: (at) => {
      since ??= at;
      if (!reported && at - since >= input.boundMs) {
        reported = true;
        input.onStuck(at - since);
      }
    },
    recovered: (at) => {
      if (reported && since !== null) input.onRecovered(at - since);
      since = null;
      reported = false;
    },
    reset: () => {
      since = null;
      reported = false;
    },
  };
}

const ERROR_REPORTING_ENV_PREFIX = "T3CODE_ERROR_REPORTING_";

/**
 * The server's own intake settings. Agent processes must not inherit them, or a dev server an
 * agent starts would report into the operator's production project.
 */
export function withoutErrorReportingEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const names = Object.keys(env).filter((name) =>
    name.toUpperCase().startsWith(ERROR_REPORTING_ENV_PREFIX),
  );
  if (names.length === 0) return env;
  const next = { ...env };
  for (const name of names) delete next[name];
  return next;
}

/** Removes them from this process's own environment, once read, so no child can inherit them. */
export function removeErrorReportingEnv(env: NodeJS.ProcessEnv): void {
  for (const name of Object.keys(env)) {
    if (name.toUpperCase().startsWith(ERROR_REPORTING_ENV_PREFIX)) delete env[name];
  }
}
