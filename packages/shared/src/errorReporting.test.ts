import { describe, expect, it } from "@effect/vitest";

import {
  createErrorReporter,
  errorFingerprint,
  parseErrorReportingDsn,
  parseStack,
  scrubReportText,
  scrubReportUrl,
  trackStuckEpisodes,
  type ErrorReporterOptions,
} from "./errorReporting.ts";

interface Posted {
  readonly url: string;
  readonly header: Record<string, unknown>;
  readonly item: Record<string, unknown>;
  readonly event: Record<string, any>;
}

function harness(overrides: Partial<ErrorReporterOptions> = {}) {
  const posted: Posted[] = [];
  let now = 1_000_000;
  const options: ErrorReporterOptions = {
    dsn: "https://abc123@intake.example.test/17",
    sampleRate: 1,
    release: "t3code@1.2.3",
    platform: "node",
    tags: { surface: "server" },
    appRoots: ["/opt/t3code"],
    now: () => now,
    random: () => 0.5,
    fetch: async (url, init) => {
      const [header = "", item = "", event = ""] = String(init?.body).split("\n");
      posted.push({
        url: String(url),
        header: JSON.parse(header),
        item: JSON.parse(item),
        event: JSON.parse(event),
      });
      return new Response(null, { status: 200 });
    },
    ...overrides,
  };
  const reporter = createErrorReporter(options);
  return {
    posted,
    reporter,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("parseErrorReportingDsn", () => {
  it("reads the envelope endpoint and key of a DSN", () => {
    expect(parseErrorReportingDsn("https://abc123@intake.example.test/17")).toEqual({
      envelopeUrl:
        "https://intake.example.test/api/17/envelope/?sentry_key=abc123&sentry_version=7",
      projectId: "17",
    });
    expect(parseErrorReportingDsn("http://k@127.0.0.1:18018/sub/path/4")?.envelopeUrl).toBe(
      "http://127.0.0.1:18018/sub/path/api/4/envelope/?sentry_key=k&sentry_version=7",
    );
  });

  it("refuses what is no DSN", () => {
    expect(parseErrorReportingDsn("")).toBeNull();
    expect(parseErrorReportingDsn("https://intake.example.test/17")).toBeNull();
    expect(parseErrorReportingDsn("ftp://k@host/1")).toBeNull();
    expect(parseErrorReportingDsn("https://k@host/")).toBeNull();
  });
});

describe("scrubReportUrl", () => {
  it("drops fragment and credentials and redacts every query value", () => {
    expect(scrubReportUrl("https://user:pw@desk.local:3773/pair?token=s3cr3t&x=1#key=abc")).toBe(
      "https://desk.local:3773/pair?token=[redacted]&x=[redacted]",
    );
  });
});

describe("scrubReportText", () => {
  it("scrubs URLs, paths, tokens and caps the length", () => {
    const text = scrubReportText(
      "fetch https://h.test/a?ticket=abc#frag failed reading /var/secret.txt with ghp_abcdefghijklmnop",
    );
    expect(text).toBe("fetch https://h.test/a?[redacted] failed reading [redacted]");
    expect(scrubReportText("x".repeat(1000)).length).toBe(300);
  });
});

describe("parseStack", () => {
  it("reads V8 frames oldest first, relative to the app root", () => {
    const frames = parseStack(
      [
        "Error: boom",
        "    at inner (/opt/t3code/apps/server/src/a.ts:10:5)",
        "    at /opt/t3code/node_modules/effect/dist/b.js:20:7",
        "    at async outer (file:///opt/t3code/apps/server/src/c.ts:30:9)",
      ].join("\n"),
      ["/opt/t3code"],
    );
    expect(frames).toEqual([
      { function: "outer", filename: "apps/server/src/c.ts", lineno: 30, colno: 9, in_app: true },
      {
        function: "?",
        filename: "node_modules/effect/dist/b.js",
        lineno: 20,
        colno: 7,
        in_app: false,
      },
      { function: "inner", filename: "apps/server/src/a.ts", lineno: 10, colno: 5, in_app: true },
    ]);
  });

  it("reads JSC frames and keeps only the path of a bundle URL", () => {
    expect(parseStack("render@https://app.test/assets/index-abc.js?v=1:3:44", [])).toEqual([
      { function: "render", filename: "/assets/index-abc.js", lineno: 3, colno: 44, in_app: true },
    ]);
  });

  it("never sends an absolute path outside the app roots", () => {
    const [frame] = parseStack("    at f (/opt/other/x.ts:1:1)", ["/opt/t3code"]);
    expect(frame?.filename).toBe("x.ts");
  });
});

describe("errorFingerprint", () => {
  it("is the same for messages that differ only in ids, numbers and paths", () => {
    const a = errorFingerprint(
      "rpc",
      "Error",
      "thread 4f1c2a9e-1111-4222-8333-444455556666 timed out after 30s",
    );
    const b = errorFingerprint(
      "rpc",
      "Error",
      "thread 0c0c2a9e-2222-4222-8333-777755556666 timed out after 45s",
    );
    expect(a).toBe(b);
    expect(errorFingerprint("rpc", "Error", "other")).not.toBe(a);
    expect(errorFingerprint("send", "Error", "thread x timed out")).not.toBe(
      errorFingerprint("rpc", "Error", "thread x timed out"),
    );
  });
});

describe("createErrorReporter", () => {
  it("posts one Sentry envelope with the scrubbed exception and fingerprint", async () => {
    const { posted, reporter } = harness();
    const error = new Error("open /opt/t3code/x.txt failed");
    error.stack = `Error: open failed\n    at f (/opt/t3code/apps/server/src/f.ts:1:2)`;
    reporter.report({ kind: "defect", error, tags: { provider: "codex" } });
    await reporter.flush();
    expect(posted).toHaveLength(1);
    const [post] = posted;
    expect(post?.url).toBe(
      "https://intake.example.test/api/17/envelope/?sentry_key=abc123&sentry_version=7",
    );
    expect(post?.item).toEqual({ type: "event" });
    expect(post?.event.level).toBe("error");
    expect(post?.event.release).toBe("t3code@1.2.3");
    expect(post?.event.tags).toEqual({ surface: "server", kind: "defect", provider: "codex" });
    expect(post?.event.exception.values[0].type).toBe("Error");
    expect(post?.event.exception.values[0].value).toBe("open [redacted]");
    expect(post?.event.exception.values[0].stacktrace.frames[0].filename).toBe(
      "apps/server/src/f.ts",
    );
    expect(post?.event.fingerprint).toHaveLength(1);
    expect(JSON.stringify(post)).not.toContain("/opt/t3code");
  });

  it("keeps a typical server stack readable when it arrives inside the message", async () => {
    const { posted, reporter } = harness();
    reporter.report({
      kind: "logged",
      message: "Provider instance failed",
      error: [
        "ProviderDriverError: Provider driver 'codex' failed for '/opt/t3code/work'",
        "    at probeSkills (/opt/t3code/apps/server/src/provider/codexSkills.ts:12:3)",
        "    at Array.map (<anonymous>)",
        "    at CodexAppServerHelper.withClient (/opt/t3code/apps/server/src/provider/helper.ts:40:9)",
        "    at /opt/t3code/node_modules/effect/dist/Effect.js:7:1",
      ].join("\n"),
    });
    await reporter.flush();
    const exception = posted[0]?.event.exception?.values[0];
    expect(exception.type).toBe("ProviderDriverError");
    expect(exception.value).toBe("Provider driver 'codex' failed for '[redacted]'");
    expect(
      exception.stacktrace.frames.map(
        (frame: { function: string; filename: string; lineno: number }) =>
          `${frame.function} ${frame.filename}:${frame.lineno}`,
      ),
    ).toEqual([
      "? node_modules/effect/dist/Effect.js:7",
      "CodexAppServerHelper.withClient apps/server/src/provider/helper.ts:40",
      "probeSkills apps/server/src/provider/codexSkills.ts:12",
    ]);
  });

  it("keeps generated thread IDs only in the access monitor's thread tag", async () => {
    const { posted, reporter } = harness();
    const id = "b36f72de-c8a3-4f54-8d61-e92cf740053b";
    const ids = [
      id,
      `mcp:${id}`,
      `mcp:launch:${"0123456789abcdef".repeat(4)}`,
      `thread:mcp:${id}:${id}:0`,
      `thread:delegated-task:command%3Amcp%3A${id}%3Adelegate-task%3A${id}`,
    ];
    for (const thread of [...ids, `mcp:launch:${id}/private`]) {
      reporter.report({
        kind: "thread-runtime-mode",
        state: true,
        message: "Restricted",
        tags: { thread, other: id },
      });
    }
    reporter.report({ kind: "logged", message: "Other", tags: { thread: id } });
    await reporter.flush();
    expect(posted.map(({ event }) => event.tags.thread)).toEqual([
      ...ids,
      "mcp:launch:[redacted]/private",
      "[redacted]",
    ]);
    expect(posted[0]?.event.tags.other).toBe("[redacted]");
  });

  it("scrubs sensitive values out of tags as well as messages", async () => {
    const { posted, reporter } = harness({ sensitive: ["testuser-home"] });
    reporter.report({
      kind: "logged",
      message: "preview snapshot failed",
      tags: {
        operation: "snapshot",
        errorTag: "PreviewAutomationTimeoutError",
        cwd: "testuser-home/work",
      },
    });
    await reporter.flush();
    expect(posted[0]?.event.tags).toEqual({
      surface: "server",
      kind: "logged",
      operation: "snapshot",
      errorTag: "PreviewAutomationTimeoutError",
      cwd: "[redacted]",
    });
    expect(JSON.stringify(posted)).not.toContain("testuser-home");
  });

  it("names an Effect tagged error by its tag", async () => {
    const { posted, reporter } = harness();
    reporter.report({ kind: "rpc", error: { _tag: "ProviderSessionError", message: "gone" } });
    await reporter.flush();
    expect(posted[0]?.event.exception.values[0].type).toBe("ProviderSessionError");
  });

  it("describes a tagged error without a message by its cause, or else its fields", async () => {
    const { posted, reporter } = harness();
    const locked = Object.assign(new Error(), {
      _tag: "RunFinalizationRefreshError",
      cwd: "/opt/t3code/work",
      cause: Object.assign(new Error("Git index is locked"), { _tag: "GitCommandError" }),
    });
    reporter.report({ kind: "logged", error: locked });
    reporter.report({ kind: "logged", error: { _tag: "ExchangeRefused", status: 401 } });
    await reporter.flush();
    expect(posted.map((post) => post.event.exception.values[0].value)).toEqual([
      "GitCommandError: Git index is locked",
      "status: 401",
    ]);
  });

  it("adds the cause to the value and groups by the error's own message", async () => {
    const { posted, reporter } = harness();
    for (const reason of ["delivery gone", "lock held"]) {
      reporter.report({
        kind: "logged",
        error: Object.assign(new Error("Failed to dispatch message.dispatch"), {
          _tag: "OrchestratorDispatchError",
          cause: new Error(reason),
        }),
      });
    }
    await reporter.flush();
    expect(posted.map((post) => post.event.exception.values[0].value)).toEqual([
      "Failed to dispatch message.dispatch\nCaused by Error: delivery gone",
    ]);
  });

  it("sends a fingerprint once per repeat window and counts the repeats into the next", async () => {
    const { posted, reporter, advance } = harness();
    for (let index = 0; index < 5; index++) {
      reporter.report({ kind: "rpc", error: new Error(`call ${index} failed`) });
    }
    await reporter.flush();
    expect(posted).toHaveLength(1);
    advance(24 * 60 * 60 * 1000 + 1);
    reporter.report({ kind: "rpc", error: new Error("call 9 failed") });
    await reporter.flush();
    expect(posted).toHaveLength(2);
    expect(posted[1]?.event.extra).toEqual({ repeated: 4 });
  });

  it("caps the rate and counts what it dropped into the next event", async () => {
    const { posted, reporter, advance } = harness();
    for (let index = 0; index < 15; index++) {
      reporter.report({ kind: "rpc", error: new Error(`distinct failure ${"x".repeat(index)}`) });
    }
    await reporter.flush();
    expect(posted).toHaveLength(10);
    advance(60_001);
    reporter.report({ kind: "rpc", error: new Error("another") });
    await reporter.flush();
    expect(posted[10]?.event.extra).toEqual({ dropped: 5 });
  });

  it("samples errors but never state changes", async () => {
    const { posted, reporter } = harness({ sampleRate: 0.1, random: () => 0.5 });
    reporter.report({ kind: "rpc", error: new Error("sampled out") });
    reporter.report({
      kind: "reconnect-stuck",
      level: "warning",
      message: "desk reconnecting for 5 min",
      state: true,
    });
    await reporter.flush();
    expect(posted.map((post) => post.event.tags.kind)).toEqual(["reconnect-stuck"]);
    expect(posted[0]?.event.message).toEqual({ formatted: "desk reconnecting for 5 min" });
  });

  it("tells of failing posts once when they start and once with the count when they stop", async () => {
    const failures: Array<{ readonly cause: unknown; readonly failed: number }> = [];
    let online = false;
    const { reporter } = harness({
      fetch: async () => {
        if (!online) throw new Error("offline");
        return new Response(null, { status: 200 });
      },
      onSendFailure: (failure) => failures.push(failure),
    });
    for (let index = 0; index < 3; index++) {
      reporter.report({ kind: "rpc", error: new Error(`failure ${"x".repeat(index)}`) });
      await reporter.flush();
    }
    online = true;
    reporter.report({ kind: "rpc", error: new Error("after") });
    await reporter.flush();
    expect(failures.map((failure) => failure.failed)).toEqual([1, 3]);
    expect(String(failures[0]?.cause)).toContain("offline");
  });
});

describe("trackStuckEpisodes", () => {
  it("reports stuck once past the bound and recovered once after it", () => {
    const events: string[] = [];
    const episodes = trackStuckEpisodes({
      boundMs: 300,
      onStuck: (ms) => events.push(`stuck ${ms}`),
      onRecovered: (ms) => events.push(`recovered ${ms}`),
    });
    episodes.failing(0);
    episodes.failing(100);
    episodes.failing(350);
    episodes.failing(900);
    episodes.recovered(1000);
    episodes.failing(2000);
    episodes.recovered(2100);
    expect(events).toEqual(["stuck 350", "recovered 1000"]);
  });

  it("forgets an episode on reset", () => {
    const events: string[] = [];
    const episodes = trackStuckEpisodes({
      boundMs: 300,
      onStuck: () => events.push("stuck"),
      onRecovered: () => events.push("recovered"),
    });
    episodes.failing(0);
    episodes.reset();
    episodes.failing(200);
    episodes.failing(400);
    expect(events).toEqual([]);
  });
});
