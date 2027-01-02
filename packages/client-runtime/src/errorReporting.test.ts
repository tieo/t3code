import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ErrorReport } from "@t3tools/shared/errorReporting";
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentConnectionPhase, EnvironmentPresentation } from "./connection/index.ts";
import {
  createClientErrorReporting,
  getThreadOpenLatencyStats,
  installClientErrorReporting,
  RECONNECT_STUCK_BOUND_MS,
  recordThreadOpenLatency,
  reportRpcExit,
  reportShownFailure,
  reportSlowThreadSync,
  THREAD_OPEN_MIN_SAMPLES,
  THREAD_OPEN_P50_BUDGET_MS,
  THREAD_OPEN_P95_BUDGET_MS,
} from "./errorReporting.ts";

interface Sent {
  readonly dsn: string;
  readonly report: ErrorReport;
}

function harness() {
  const sent: Sent[] = [];
  let now = 0;
  const timers: Array<{ at: number; run: () => void }> = [];
  const reporting = createClientErrorReporting({
    surface: "web",
    release: "t3code@1.0.0",
    createReporter: (dsn) => ({
      report: (report) => sent.push({ dsn, report }),
      flush: () => Promise.resolve(),
    }),
    now: () => now,
    setTimer: (run, ms) => {
      const timer = { at: now + ms, run };
      timers.push(timer);
      return () => {
        timers.splice(timers.indexOf(timer), 1);
      };
    },
  });
  return {
    sent,
    reporting,
    advance: (ms: number) => {
      now += ms;
      for (const timer of timers.splice(0)) {
        if (timer.at <= now) timer.run();
        else timers.push(timer);
      }
    },
  };
}

function presentation(input: {
  readonly label?: string;
  readonly phase: EnvironmentConnectionPhase;
  readonly dsn?: string;
  readonly alwaysOn?: boolean;
  readonly awaitingApproval?: true;
  readonly error?: string;
  readonly primary?: boolean;
}): EnvironmentPresentation {
  return {
    entry: {
      target: {
        _tag: input.primary === true ? "PrimaryConnectionTarget" : "SavedConnectionTarget",
        label: input.label ?? "desk",
      },
      enabled: true,
    },
    connection: {
      phase: input.phase,
      error: input.error ?? null,
      traceId: null,
      ...(input.awaitingApproval === undefined ? {} : { awaitingApproval: true }),
    },
    serverConfig: {
      environment: input.alwaysOn === undefined ? {} : { alwaysOn: input.alwaysOn },
      observability:
        input.dsn === undefined ? {} : { errorReporting: { dsn: input.dsn, sampleRate: 1 } },
    },
    refusedRouteIds: [],
  } as unknown as EnvironmentPresentation;
}

const DESK = "env-desk" as never;
const NAS = "env-nas" as never;

describe("createClientErrorReporting", () => {
  it("does nothing until a server hands out a DSN", () => {
    const { sent, reporting } = harness();
    reporting.report({ kind: "unhandled", error: new Error("x") });
    expect(sent).toEqual([]);
    expect(reporting.enabled()).toBe(false);
  });

  it("reports an environment's failure only through that environment's own DSN", () => {
    const { sent, reporting } = harness();
    reporting.observe(
      new Map([
        [DESK, presentation({ phase: "connected", dsn: "https://a@i.test/1" })],
        [NAS, presentation({ label: "nas", phase: "connected" })],
      ]),
    );
    reporting.report({ kind: "rpc", error: new Error("x") }, NAS);
    reporting.report({ kind: "rpc", error: new Error("y") }, DESK);
    expect(sent.map((entry) => entry.dsn)).toEqual(["https://a@i.test/1"]);
  });

  it("reports a page's own errors only through the environment that serves the page", () => {
    const { sent, reporting } = harness();
    reporting.observe(
      new Map([
        [NAS, presentation({ label: "nas", phase: "connected", dsn: "https://b@i.test/1" })],
      ]),
    );
    reporting.report({ kind: "unhandled", error: new Error("no primary") });
    reporting.observe(
      new Map([
        [DESK, presentation({ phase: "connected", dsn: "https://a@i.test/1", primary: true })],
        [NAS, presentation({ label: "nas", phase: "connected", dsn: "https://b@i.test/1" })],
      ]),
    );
    reporting.report({ kind: "unhandled", error: new Error("primary") });
    expect(sent.map((entry) => entry.dsn)).toEqual(["https://a@i.test/1"]);
  });

  it("excludes background time from reconnects and resumes without another presentation", () => {
    const { sent, reporting, advance } = harness();
    const failing = new Map([
      [DESK, presentation({ phase: "reconnecting", dsn: "https://a@i.test/1" })],
    ]);
    const connected = new Map([
      [DESK, presentation({ phase: "connected", dsn: "https://a@i.test/1" })],
    ]);
    reporting.observe(failing);
    reporting.setActive(false);
    reporting.observe(failing);
    advance(12 * 60_000);
    reporting.setActive(true);
    advance(1_600);
    reporting.observe(connected);
    expect(sent).toEqual([]);

    reporting.setActive(false);
    reporting.observe(failing);
    advance(12 * 60_000);
    reporting.setActive(true);
    advance(RECONNECT_STUCK_BOUND_MS);
    expect(sent).toHaveLength(1);
    reporting.setActive(false);
    advance(12 * 60_000);
    reporting.setActive(true);
    reporting.observe(connected);
    expect(sent).toHaveLength(2);
    expect(sent[0]?.report.fingerprint).toEqual(["web", DESK]);
    expect(sent[1]?.report.fingerprint).toEqual(sent[0]?.report.fingerprint);
    expect(sent[1]?.report.kind).toEqual(sent[0]?.report.kind);
  });

  it("reports a reconnect stuck past the bound once, and its recovery once", () => {
    const { sent, reporting, advance } = harness();
    reporting.observe(
      new Map([[DESK, presentation({ phase: "connected", dsn: "https://a@i.test/1" })]]),
    );
    reporting.observe(
      new Map([
        [
          DESK,
          presentation({
            phase: "reconnecting",
            dsn: "https://a@i.test/1",
            error: "socket closed",
          }),
        ],
      ]),
    );
    advance(RECONNECT_STUCK_BOUND_MS - 1);
    expect(sent).toEqual([]);
    advance(1);
    // Retries publish new presentations; none of them reports again.
    reporting.observe(
      new Map([[DESK, presentation({ phase: "reconnecting", dsn: "https://a@i.test/1" })]]),
    );
    advance(RECONNECT_STUCK_BOUND_MS * 3);
    reporting.observe(
      new Map([[DESK, presentation({ phase: "connected", dsn: "https://a@i.test/1" })]]),
    );
    expect(
      sent.map((entry) => [entry.report.kind, entry.report.level, entry.report.message]),
    ).toEqual([
      ["reconnect", "warning", "desk reconnecting for 5 min: socket closed"],
      ["reconnect", "info", "desk connected again after 20 min"],
    ]);
    expect(sent[0]?.report.tags).toEqual({ environment: "desk" });
  });

  it("leaves out machines that are often offline, device approval and blocked hosts", () => {
    const { sent, reporting, advance } = harness();
    reporting.observe(
      new Map([
        [DESK, presentation({ phase: "reconnecting", dsn: "https://a@i.test/1", alwaysOn: false })],
        [
          NAS,
          presentation({
            label: "nas",
            phase: "reconnecting",
            dsn: "https://a@i.test/1",
            awaitingApproval: true,
          }),
        ],
      ]),
    );
    advance(RECONNECT_STUCK_BOUND_MS * 2);
    expect(sent).toEqual([]);
  });

  it("reports a host that blocks the connection once per time it starts blocking", () => {
    const { sent, reporting } = harness();
    const blocked = new Map([
      [DESK, presentation({ phase: "error", dsn: "https://a@i.test/1", error: "version too old" })],
    ]);
    reporting.observe(blocked);
    reporting.observe(new Map(blocked));
    reporting.observe(
      new Map([[DESK, presentation({ phase: "connected", dsn: "https://a@i.test/1" })]]),
    );
    reporting.observe(blocked);
    expect(sent.map((entry) => entry.report.kind)).toEqual([
      "connection-blocked",
      "connection-blocked",
    ]);
  });

  it("reports a host that refuses on every retry once until it connects", () => {
    const { sent, reporting } = harness();
    for (let attempt = 0; attempt < 20; attempt++) {
      reporting.observe(
        new Map([[DESK, presentation({ phase: "reconnecting", dsn: "https://a@i.test/1" })]]),
      );
      reporting.observe(
        new Map([[DESK, presentation({ phase: "error", dsn: "https://a@i.test/1" })]]),
      );
    }
    expect(sent.map((entry) => entry.report.kind)).toEqual(["connection-blocked"]);
  });

  it("stops the episode when the device itself goes offline", () => {
    const { sent, reporting, advance } = harness();
    reporting.observe(
      new Map([[DESK, presentation({ phase: "reconnecting", dsn: "https://a@i.test/1" })]]),
    );
    advance(RECONNECT_STUCK_BOUND_MS / 2);
    reporting.observe(
      new Map([[DESK, presentation({ phase: "offline", dsn: "https://a@i.test/1" })]]),
    );
    advance(RECONNECT_STUCK_BOUND_MS);
    expect(sent).toEqual([]);
  });
});

describe("reportRpcExit", () => {
  it("reports defects and protocol failures, not declared errors", () => {
    const { sent, reporting } = harness();
    reporting.observe(
      new Map([[DESK, presentation({ phase: "connected", dsn: "https://a@i.test/1" })]]),
    );
    installClientErrorReporting(reporting);
    reportRpcExit("thread.send", DESK, Exit.fail({ _tag: "ThreadNotFoundError" }));
    reportRpcExit("thread.send", DESK, Exit.succeed(1));
    reportRpcExit("thread.send", DESK, Exit.failCause(Cause.die(new TypeError("boom"))));
    expect(sent.map((entry) => [entry.report.kind, entry.report.tags])).toEqual([
      ["rpc", { rpc: "thread.send" }],
    ]);
  });
});

describe("reportSlowThreadSync", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const slow = (at: number, threadId = "thread-1") =>
    reportSlowThreadSync({
      environmentId: DESK,
      threadId,
      at,
      step: "accepted",
      acknowledged: true,
    });

  it("reports a thread once a day with its step and no content", () => {
    const { sent, reporting } = harness();
    reporting.observe(
      new Map([[DESK, presentation({ phase: "connected", dsn: "https://a@i.test/1" })]]),
    );
    installClientErrorReporting(reporting);
    const start = 10 * DAY;
    slow(start);
    slow(start + DAY - 1);
    slow(start + 1, "thread-2");
    slow(start + DAY);
    expect(sent.map((entry) => entry.report.tags)).toEqual([
      { thread: "thread-1", step: "accepted", acknowledged: "true" },
      { thread: "thread-2", step: "accepted", acknowledged: "true" },
      { thread: "thread-1", step: "accepted", acknowledged: "true" },
    ]);
    expect(sent[0]?.report).toMatchObject({ kind: "thread-sync-slow", state: true });
  });

  it("keeps its daily allowance while no server hands out an intake", () => {
    const { sent, reporting } = harness();
    installClientErrorReporting(reporting);
    slow(20 * DAY);
    reporting.observe(
      new Map([[DESK, presentation({ phase: "connected", dsn: "https://a@i.test/1" })]]),
    );
    slow(20 * DAY + 1);
    expect(sent).toHaveLength(1);
  });
});

describe("failures the user is shown", () => {
  it("reports a shown failure and a command's declared error, not a query's", () => {
    const { sent, reporting } = harness();
    installClientErrorReporting(reporting);
    const environmentId = EnvironmentId.make("env-1");
    reporting.observe(
      new Map([[environmentId, presentation({ phase: "connected", dsn: "dsn", primary: true })]]),
    );
    const declared = Exit.fail({ _tag: "ServerSettingsError" });

    reportRpcExit("server.getSettings", environmentId, declared);
    expect(sent).toEqual([]);
    reportRpcExit("server.updateSettings", environmentId, declared, { declared: true });
    reportShownFailure("toast", "Could not start thread", "the provider refused");
    expect(sent.map(({ report }) => report.kind)).toEqual(["rpc", "shown-toast"]);
  });
});

describe("recordThreadOpenLatency", () => {
  it("tracks per-host p50/p95, alerts once per budget breach under 160 chars, and recovers with hysteresis", () => {
    const { sent, reporting, advance } = harness();
    const OTHER = EnvironmentId.make("env-other");
    reporting.observe(
      new Map([
        [DESK, presentation({ phase: "connected", dsn: "https://a@i.test/1", label: "host-a" })],
        [OTHER, presentation({ phase: "connected", dsn: "https://b@i.test/2", label: "host-b" })],
      ]),
    );
    installClientErrorReporting(reporting);

    // Below minimum sample count: no alert even if slow.
    for (let i = 0; i < THREAD_OPEN_MIN_SAMPLES - 1; i++) {
      recordThreadOpenLatency({ environmentId: DESK, durationMs: THREAD_OPEN_P95_BUDGET_MS + 500 });
    }
    expect(sent).toEqual([]);

    // 5th slow sample crosses the p95/p50 budget: fires once.
    recordThreadOpenLatency({ environmentId: DESK, durationMs: THREAD_OPEN_P95_BUDGET_MS + 500 });
    expect(sent).toHaveLength(1);
    const alert = sent[0]!.report;
    expect(alert.kind).toBe("thread-open-slow");
    expect(alert.level).toBe("warning");
    expect(alert.state).toBe(true);
    expect(alert.tags).toEqual({ environment: "host-a" });
    expect(alert.message).toBeDefined();
    expect(alert.message!.length).toBeLessThanOrEqual(160);
    expect(alert.message).toContain("host-a");
    expect(alert.message).toContain("p50");
    expect(alert.message).toContain("p95");

    // Additional slow opens stay silent (once per state change).
    recordThreadOpenLatency({ environmentId: DESK, durationMs: THREAD_OPEN_P50_BUDGET_MS + 200 });
    expect(sent).toHaveLength(1);

    // Another host's fast opens stay isolated and quiet.
    for (let i = 0; i < THREAD_OPEN_MIN_SAMPLES; i++) {
      recordThreadOpenLatency({ environmentId: OTHER, durationMs: 120 });
    }
    expect(getThreadOpenLatencyStats(OTHER)).toMatchObject({
      count: THREAD_OPEN_MIN_SAMPLES,
      p50Ms: 120,
      p95Ms: 120,
      slow: false,
    });
    expect(sent).toHaveLength(1);

    // After the 15-min window expires, fast opens clear the slow state and emit one recovery event.
    advance(16 * 60 * 1000);
    for (let i = 0; i < THREAD_OPEN_MIN_SAMPLES; i++) {
      recordThreadOpenLatency({ environmentId: DESK, durationMs: 200 });
    }
    expect(sent).toHaveLength(2);
    expect(sent[1]!.report).toMatchObject({
      kind: "thread-open-slow",
      level: "info",
      state: true,
    });
    expect(getThreadOpenLatencyStats(DESK)).toMatchObject({
      p50Ms: 200,
      p95Ms: 200,
      slow: false,
    });
  });

  it("reports mobile app-level errors through a sole unambiguous DSN and buffers early startup errors", () => {
    const sent: Sent[] = [];
    const reporting = createClientErrorReporting({
      surface: "mobile",
      release: "t3code@2.6.3",
      createReporter: (dsn) => ({
        report: (report) => sent.push({ dsn, report }),
        flush: () => Promise.resolve(),
      }),
    });

    // Reported before any server connects (e.g. root startup/render crash): buffered.
    reporting.report({ kind: "root-render-error", error: new Error("early crash") });
    expect(sent).toEqual([]);

    // Two paired machines share the same owner DSN: sole unambiguous intake flushes the buffer.
    reporting.observe(
      new Map([
        [DESK, presentation({ label: "desk", phase: "connected", dsn: "https://a@i.test/1" })],
        [NAS, presentation({ label: "nas", phase: "connected", dsn: "https://a@i.test/1" })],
      ]),
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      dsn: "https://a@i.test/1",
      report: { kind: "root-render-error" },
    });

    // Subsequent app-level reports go straight to that sole DSN.
    reporting.report({ kind: "unhandled", error: new Error("later crash") });
    expect(sent).toHaveLength(2);
    expect(sent[1]!.dsn).toBe("https://a@i.test/1");
  });

  it("does not guess a mobile intake when multiple distinct server DSNs are present", () => {
    const sent: Sent[] = [];
    const reporting = createClientErrorReporting({
      surface: "mobile-nitro",
      release: "t3code@2.6.3",
      createReporter: (dsn) => ({
        report: (report) => sent.push({ dsn, report }),
        flush: () => Promise.resolve(),
      }),
    });

    reporting.report({ kind: "root-startup-error", error: new Error("early") });
    reporting.observe(
      new Map([
        [DESK, presentation({ label: "desk", phase: "connected", dsn: "https://a@i.test/1" })],
        [NAS, presentation({ label: "nas", phase: "connected", dsn: "https://b@i.test/2" })],
      ]),
    );
    reporting.report({ kind: "unhandled", error: new Error("ambiguous") });
    expect(sent).toEqual([]);
  });
});
