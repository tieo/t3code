// provider-specific: the probe command defaults to Claude Haiku because it measures Claude CLI startup latency
import * as NodeOS from "node:os";

import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import { EXIT_USAGE_LIMIT, PROBE_DESCRIPTION, PROBE_EXIT_CODES } from "./probeDescription.ts";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcClientError from "effect/rpc/RpcClientError";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { CommandId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import {
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
} from "@t3tools/contracts/environment";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WsRpcGroup } from "@t3tools/contracts/rpc";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";

/**
 * `t3 probe` proves a running server serves clients end to end, the way the web and mobile
 * clients reach it: HTTP and a ticketed WebSocket under a bearer session, a thread whose turn
 * runs on a real provider, and the thread's removal. Deploy checks run it after every deploy
 * and roll back on any exit but 0 and `EXIT_USAGE_LIMIT`.
 */
export const ProbeStep = Schema.Literals([
  "connect",
  "auth",
  "create",
  "turn start",
  "reply",
  "cleanup",
]);
export type ProbeStep = typeof ProbeStep.Type;

const PROBE_SCOPES = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope] as const;
const PROBE_PROJECT_TITLE = "T3 Code probe";
const PROBE_THREAD_TITLE = "T3 Code probe";
// The title the probe gives its thread: its name and the time it started.
const PROBE_THREAD_NAME = /^T3 Code probe \d{4}-\d{2}-\d{2}T/;
const PROBE_REPLY = "T3 PROBE OK";
const PROBE_PROMPT = `This is an automated health check. Do not use any tools. Reply with exactly: ${PROBE_REPLY}`;
/** A leftover younger than this may belong to a probe still running beside this one. */
const LEFTOVER_AGE = Duration.minutes(15);

/**
 * Slowest of three probes on Claude Haiku against a home server: connect 0.15 s, auth 0.05 s,
 * create 0.9 s, turn start 1.1 s, reply 7.5 s, cleanup 0.2 s. Each bound is at least eight times
 * that, room for a server that just restarted, so only one that stopped answering hits it.
 */
const STEP_TIMEOUTS: Record<ProbeStep, Duration.Duration> = {
  connect: Duration.seconds(10),
  auth: Duration.seconds(10),
  create: Duration.seconds(15),
  "turn start": Duration.seconds(30),
  reply: Duration.seconds(60),
  cleanup: Duration.seconds(15),
};

// Allow for scheduler delays under load while keeping a finite deadline at every step.
export const probeTimeoutScale = (loadPerCore: number): number =>
  Math.min(4, Math.max(1, loadPerCore));

export const scaledTimeouts = (loadPerCore: number): Record<ProbeStep, Duration.Duration> => {
  const scale = probeTimeoutScale(loadPerCore);
  return {
    connect: Duration.times(STEP_TIMEOUTS.connect, scale),
    auth: Duration.times(STEP_TIMEOUTS.auth, scale),
    create: Duration.times(STEP_TIMEOUTS.create, scale),
    "turn start": Duration.times(STEP_TIMEOUTS["turn start"], scale),
    reply: Duration.times(STEP_TIMEOUTS.reply, scale),
    cleanup: Duration.times(STEP_TIMEOUTS.cleanup, scale),
  };
};

const loadPerCore = (): number => (NodeOS.loadavg()[0] ?? 0) / Math.max(1, NodeOS.cpus().length);

export class ProbeFailure extends Schema.TaggedError<ProbeFailure>()("ProbeFailure", {
  step: ProbeStep,
  detail: Schema.String,
  usageLimit: Schema.optionalKey(Schema.Boolean),
}) {
  override get message(): string {
    return `${this.step}: ${this.detail}`;
  }
}

const oneLine = (text: string) => text.replaceAll(/\s+/g, " ").trim().slice(0, 300);

/** The cause of a failed call in one line, without the stack. */
const describeCause = (cause: unknown): string => {
  if (Predicate.hasProperty(cause, "_tag") && Predicate.isString(cause._tag)) {
    const message =
      Predicate.hasProperty(cause, "message") && Predicate.isString(cause.message)
        ? cause.message
        : "";
    const inner = Predicate.hasProperty(cause, "reason")
      ? describeCause(cause.reason)
      : Predicate.hasProperty(cause, "cause") && cause.cause !== undefined
        ? describeCause(cause.cause)
        : "";
    return oneLine(
      [cause._tag, message, inner].filter((part) => part !== "" && part !== cause._tag).length === 0
        ? cause._tag
        : `${cause._tag}: ${[message, inner].filter((part) => part !== "").join(" / ")}`,
    );
  }
  if (cause instanceof Error) return oneLine(`${cause.name}: ${cause.message}`);
  return oneLine(String(cause));
};

const isProbeFailure = Schema.is(ProbeFailure);

const fail = (step: ProbeStep, detail: string, usageLimit = false) =>
  new ProbeFailure({ step, detail, ...(usageLimit ? { usageLimit } : {}) });

/** Runs one step with its bound; any error or a missed bound fails the probe at that step. */
const runStep = Effect.fn("probe.step")(function* <A, E, R>(
  step: ProbeStep,
  effect: Effect.Effect<A, E, R>,
) {
  const startedAt = yield* Clock.currentTimeMillis;
  const bound = scaledTimeouts(loadPerCore())[step];
  const value = yield* effect.pipe(
    Effect.mapError((cause) => (isProbeFailure(cause) ? cause : fail(step, describeCause(cause)))),
    Effect.timeoutOrElse({
      duration: bound,
      orElse: () => Effect.fail(fail(step, `no answer within ${Duration.format(bound)}`)),
    }),
  );
  const endedAt = yield* Clock.currentTimeMillis;
  return { value, ms: endedAt - startedAt };
});

const report = (step: ProbeStep, ms: number, note = "") =>
  Console.log(
    `${step.padEnd(10)} ok ${String(ms).padStart(6)} ms${note === "" ? "" : `  ${note}`}`,
  );

const uuid = SecureRandom.SecureRandom.pipe(Effect.flatMap((random) => random.uuidV4()));

/** What a thread's projection says about the probe's turn so far. */
type TurnState =
  | { readonly _tag: "pending" }
  | { readonly _tag: "started" }
  | { readonly _tag: "replied"; readonly text: string }
  | { readonly _tag: "failed"; readonly step: ProbeStep; readonly detail: string }
  | { readonly _tag: "usageLimit"; readonly step: ProbeStep; readonly detail: string };

const readTurnState = (projection: OrchestrationV2ThreadProjection): TurnState => {
  const run = projection.runs.toSorted((a, b) => a.ordinal - b.ordinal)[0];
  const started = run !== undefined && run.startedAt !== null;
  const step: ProbeStep = started ? "reply" : "turn start";
  const failures = projection.turnItems.flatMap((item) =>
    item.type === "error" && (run === undefined || item.runId === run.id) ? [item.failure] : [],
  );
  const limit = failures.find((failure) => failure.class === "usage_limit");
  if (limit !== undefined || run?.queueHoldReason === "usageLimit") {
    const resetAt = limit?.resetAt ?? null;
    return {
      _tag: "usageLimit",
      step,
      detail: oneLine(
        `the provider is at its usage limit${resetAt === null ? "" : ` until ${resetAt}`}: ${limit?.message ?? "the run waits for the limit to reset"}`,
      ),
    };
  }
  const request = projection.runtimeRequests.find((entry) => entry.status === "pending");
  if (request !== undefined) {
    return { _tag: "failed", step, detail: "the agent asked for an approval instead of replying" };
  }
  if (run === undefined) return { _tag: "pending" };
  switch (run.status) {
    case "completed": {
      const text = projection.messages
        .filter((message) => message.role === "assistant" && message.runId === run.id)
        .map((message) => message.text)
        .join("\n")
        .trim();
      return text === ""
        ? { _tag: "failed", step: "reply", detail: "the turn completed with no assistant text" }
        : { _tag: "replied", text };
    }
    case "failed":
    case "cancelled":
    case "interrupted":
    case "rolled_back": {
      const last = failures.at(-1);
      return {
        _tag: "failed",
        step,
        detail: oneLine(
          last === undefined ? `the run ended ${run.status}` : `${last.class}: ${last.message}`,
        ),
      };
    }
    default:
      return started ? { _tag: "started" } : { _tag: "pending" };
  }
};

const probeProgram = Effect.fn("probe.run")(function* (input: {
  readonly origin: string;
  readonly token: string;
  readonly provider: string;
  readonly model: string;
  readonly workspace: string;
}) {
  const origin = input.origin.replace(/\/+$/, "");
  const probeStartedAt = yield* Clock.currentTimeMillis;
  const http = yield* HttpApiClient.make(EnvironmentHttpApi, {
    baseUrl: origin,
    transformClient: HttpClient.mapRequest(HttpClientRequest.bearerToken(input.token)),
  });

  const connect = yield* runStep(
    "connect",
    Effect.gen(function* () {
      const descriptor = yield* http.metadata.descriptor();
      const serverProtocol = descriptor.orchestrationProtocolVersion ?? 1;
      if (serverProtocol !== ORCHESTRATION_PROTOCOL_VERSION) {
        return yield* fail(
          "connect",
          `server ${descriptor.serverVersion} speaks orchestration protocol ${serverProtocol}, this client ${ORCHESTRATION_PROTOCOL_VERSION}`,
        );
      }
      return descriptor;
    }),
  );
  yield* report("connect", connect.ms, `server ${connect.value.serverVersion}`);

  const auth = yield* runStep(
    "auth",
    Effect.gen(function* () {
      const session = yield* http.auth.session({ headers: {} });
      if (!session.authenticated) {
        return yield* fail("auth", "the server does not accept the probe token");
      }
      const missing = PROBE_SCOPES.filter((scope) => !(session.scopes ?? []).includes(scope));
      if (missing.length > 0) {
        return yield* fail("auth", `the probe token lacks ${missing.join(", ")}`);
      }
      const { ticket } = yield* http.auth.webSocketTicket({ headers: {} });
      return ticket;
    }),
  );
  yield* report("auth", auth.ms);

  const socketUrl = new URL(`${origin.replace(/^http/, "ws")}/ws`);
  socketUrl.searchParams.set(
    ORCHESTRATION_PROTOCOL_QUERY_PARAM,
    String(ORCHESTRATION_PROTOCOL_VERSION),
  );
  socketUrl.searchParams.set("wsTicket", Redacted.value(auth.value));
  // Built into this scope: `Effect.provide` would close the socket once `make` returns.
  const protocol = yield* Layer.build(
    RpcClient.layerProtocolSocket().pipe(
      Layer.provide(Socket.layerWebSocket(socketUrl.toString())),
      Layer.provide(RpcSerialization.layerJson),
      Layer.provide(NodeSocket.layerWebSocketConstructor),
    ),
  );
  const rpc = yield* RpcClient.make(WsRpcGroup).pipe(Effect.provideContext(protocol));
  const now = yield* DateTime.now;
  const socket = yield* runStep(
    "connect",
    rpc["orchestration.getOlderSettledThreads"]({
      before: { settledAt: DateTime.formatIso(now) },
      limit: 0,
    }).pipe(Effect.mapError((cause) => fail("connect", `WebSocket: ${describeCause(cause)}`))),
  );
  yield* report("connect", socket.ms, "WebSocket");

  const threadId = ThreadId.make(yield* uuid);
  const deleteThread = uuid.pipe(
    Effect.flatMap((id) =>
      rpc["orchestration.dispatchCommand"]({
        type: "thread.delete",
        commandId: CommandId.make(id),
        threadId,
      }),
    ),
  );

  yield* Effect.gen(function* () {
    const created = yield* runStep(
      "create",
      Effect.gen(function* () {
        const projectId = yield* ensureProbeProject(http, input.workspace);
        const swept = yield* sweepLeftovers(http, rpc, projectId).pipe(
          Effect.catch((cause) =>
            Console.log(
              `create     leftover probe threads not removed: ${describeCause(cause)}`,
            ).pipe(Effect.as(0)),
          ),
        );
        const launched = yield* rpc["orchestration.launchThread"]({
          commandId: CommandId.make(yield* uuid),
          // Not a person's message: server-created threads are not user prompts.
          creationSource: "server",
          threadId,
          projectId,
          title: `${PROBE_THREAD_TITLE} ${DateTime.formatIso(yield* DateTime.now)}`,
          generateTitle: false,
          modelSelection: {
            instanceId: ProviderInstanceId.make(input.provider),
            model: input.model,
          },
          // The prompt needs no tool; anything that would ask stops the probe instead of acting.
          runtimeMode: "approval-required",
          interactionMode: "default",
          workspaceStrategy: { type: "root" },
          initialMessage: { text: PROBE_PROMPT, attachments: [] },
        });
        return { projection: launched.projection, swept };
      }),
    );
    yield* report(
      "create",
      created.ms,
      created.value.swept === 0 ? "" : `removed ${created.value.swept} leftover probe threads`,
    );

    const turn = Effect.gen(function* () {
      const started = yield* Deferred.make<void, ProbeFailure>();
      const finished = yield* Deferred.make<string, ProbeFailure>();
      const apply = Effect.fn("probe.applyProjection")(function* (
        projection: OrchestrationV2ThreadProjection,
      ) {
        const state = readTurnState(projection);
        switch (state._tag) {
          case "pending":
            return;
          case "started":
            yield* Deferred.succeed(started, undefined);
            return;
          case "replied":
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.succeed(finished, state.text);
            return;
          case "failed":
          case "usageLimit": {
            const failure = fail(state.step, state.detail, state._tag === "usageLimit");
            yield* Deferred.fail(started, failure);
            yield* Deferred.fail(finished, failure);
            return;
          }
        }
      });
      yield* apply(created.value.projection);
      yield* rpc["orchestration.subscribeThread"]({ threadId }).pipe(
        Stream.mapEffect((item) =>
          item.kind === "snapshot"
            ? Effect.succeedSome(item.projection)
            : item.kind === "event"
              ? rpc["orchestration.getThreadProjection"]({ threadId }).pipe(Effect.asSome)
              : Effect.succeedNone,
        ),
        Stream.runForEach((projection) =>
          Option.isSome(projection) ? apply(projection.value) : Effect.void,
        ),
        Effect.matchEffect({
          onFailure: (cause) => {
            const failure = fail("reply", `the thread stream failed: ${describeCause(cause)}`);
            return Deferred.fail(started, failure).pipe(
              Effect.andThen(Deferred.fail(finished, failure)),
            );
          },
          onSuccess: () => {
            const failure = fail("reply", "the server ended the thread stream before the reply");
            return Deferred.fail(started, failure).pipe(
              Effect.andThen(Deferred.fail(finished, failure)),
            );
          },
        }),
        Effect.forkScoped,
      );
      const turnStart = yield* runStep("turn start", Deferred.await(started));
      yield* report("turn start", turnStart.ms);
      const reply = yield* runStep("reply", Deferred.await(finished));
      const text = oneLine(reply.value);
      yield* report(
        "reply",
        reply.ms,
        text === PROBE_REPLY ? `"${text}"` : `"${text.slice(0, 80)}" (not the asked text)`,
      );
    }).pipe(Effect.scoped);

    const turnExit = yield* Effect.exit(turn);
    // Runs even when the turn failed, so the thread does not stay in the user's views.
    const cleanupExit = yield* Effect.exit(runStep("cleanup", deleteThread));
    if (Exit.isSuccess(cleanupExit)) yield* report("cleanup", cleanupExit.value.ms);
    if (Exit.isFailure(turnExit)) {
      if (Exit.isFailure(cleanupExit)) {
        yield* Console.log(
          `cleanup    failed: ${describeCause(cleanupExit.cause)}; the next probe removes the thread`,
        );
      }
      return yield* turnExit;
    }
    if (Exit.isFailure(cleanupExit)) return yield* cleanupExit;
  }).pipe(deleteOnInterrupt(deleteThread));
  const endedAt = yield* Clock.currentTimeMillis;
  yield* Console.log(`probe ok in ${((endedAt - probeStartedAt) / 1000).toFixed(1)} s`);
});

type ProbeHttpClient = HttpApiClient.ForApi<typeof EnvironmentHttpApi>;
type ProbeRpcClient = RpcClient.FromGroup<typeof WsRpcGroup, RpcClientError.RpcClientError>;

/** The probe's own project, archived so it stays out of the sidebar; created when missing. */
const ensureProbeProject = Effect.fn("probe.ensureProject")(function* (
  http: ProbeHttpClient,
  workspace: string,
) {
  const find = http.projects
    .snapshot({ headers: {} })
    .pipe(
      Effect.map(({ projects }) =>
        Option.fromNullishOr(
          projects.find(
            (project) => project.title === PROBE_PROJECT_TITLE && project.deletedAt === null,
          ),
        ),
      ),
    );
  let project = yield* find;
  if (Option.isNone(project)) {
    const created = yield* http.projects
      .mutate({
        headers: {},
        payload: {
          type: "project.create",
          commandId: CommandId.make(yield* uuid),
          projectId: ProjectId.make(yield* uuid),
          title: PROBE_PROJECT_TITLE,
          workspaceRoot: workspace,
          createWorkspaceRootIfMissing: true,
        },
      })
      .pipe(Effect.exit);
    // Read back either way: a probe running beside this one may have created it first.
    project = yield* find;
    if (Option.isNone(project)) {
      if (Exit.isFailure(created)) return yield* Effect.failCause(created.cause);
      return yield* fail("create", "the created probe project is not in the project list");
    }
  }
  if (project.value.archivedAt === null || project.value.archivedAt === undefined) {
    yield* http.projects.mutate({
      headers: {},
      payload: {
        type: "project.update",
        commandId: CommandId.make(yield* uuid),
        projectId: project.value.id,
        archived: true,
      },
    });
  }
  return project.value.id;
});

/**
 * Deletes the probe's thread when the probe itself is stopped. A deploy guard asks several
 * providers at once and ends the slower ones, so their thread has no cleanup step to reach.
 */
export const deleteOnInterrupt =
  <E2, R2>(remove: Effect.Effect<unknown, E2, R2>) =>
  <A, E, R>(probe: Effect.Effect<A, E, R>) =>
    Effect.onInterrupt(probe, () =>
      // The launch may still be committing, so a delete that finds no thread is asked again.
      remove.pipe(
        Effect.retry({ times: 3, schedule: Schedule.spaced("1 second") }),
        Effect.timeout(STEP_TIMEOUTS.cleanup),
        Effect.ignore,
      ),
    );

// A slow server can still be creating threads long after a probe gave up, so one sweep stays bounded.
const SWEEP_LIMIT = 20;

/** Deletes probe threads an earlier probe could not, leaving any a running probe may own. */
export const sweepLeftovers = Effect.fn("probe.sweepLeftovers")(function* (
  http: ProbeHttpClient,
  rpc: ProbeRpcClient,
  projectId: ProjectId,
) {
  // The shell lists threads with their titles. Thread search matches what was said, not titles.
  const snapshot = yield* http.orchestration.shellSnapshot({
    headers: { [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT },
    query: { omitOlderSettled: "true", omitIdleSubagents: "true" },
  });
  if (!("threads" in snapshot)) return 0;
  const cutoff = DateTime.subtractDuration(yield* DateTime.now, LEFTOVER_AGE);
  const leftovers = snapshot.threads
    .filter(
      (thread) =>
        thread.projectId === projectId &&
        thread.creationSource === "server" &&
        PROBE_THREAD_NAME.test(thread.title) &&
        DateTime.isLessThan(thread.createdAt, cutoff),
    )
    .slice(0, SWEEP_LIMIT);
  for (const thread of leftovers) {
    yield* rpc["orchestration.dispatchCommand"]({
      type: "thread.delete",
      commandId: CommandId.make(yield* uuid),
      threadId: thread.id,
    });
  }
  return leftovers.length;
});

const readToken = Effect.fn("probe.readToken")(function* (tokenFile: Option.Option<string>) {
  if (Option.isSome(tokenFile)) {
    const fs = yield* FileSystem.FileSystem;
    return (yield* fs.readFileString(tokenFile.value)).trim();
  }
  return (yield* Config.Redacted("T3CODE_PROBE_TOKEN").pipe(Config.option)).pipe(
    Option.map((token) => Redacted.value(token).trim()),
    Option.getOrElse(() => ""),
  );
});

export const probeCommand = Command.make("probe", {
  origin: Flag.String("origin").pipe(
    Flag.withDescription("The server to probe, as clients reach it, e.g. http://127.0.0.1:3773."),
  ),
  tokenFile: Flag.String("token-file").pipe(
    Flag.withDescription(
      "File holding the probe's bearer token. Without it the token comes from T3CODE_PROBE_TOKEN.",
    ),
    Flag.optional,
  ),
  provider: Flag.String("provider").pipe(
    Flag.withDescription("Provider instance that runs the probe's turn."),
    Flag.withDefault("claudeAgent"),
  ),
  model: Flag.String("model").pipe(
    Flag.withDescription("Model of the probe's turn."),
    Flag.withDefault("claude-haiku-5-5"),
  ),
  workspace: Flag.String("workspace").pipe(
    Flag.withDescription(
      "Folder of the probe's project on the server's host, created when missing.",
    ),
    Flag.withDefault("~/.cache/t3code-probe"),
  ),
}).pipe(
  Command.withDescription(PROBE_DESCRIPTION),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const token = yield* readToken(flags.tokenFile).pipe(
        Effect.mapError((cause) =>
          fail("auth", `cannot read the probe token: ${describeCause(cause)}`),
        ),
      );
      if (token === "") {
        return yield* fail("auth", "no probe token: pass --token-file or set T3CODE_PROBE_TOKEN");
      }
      yield* probeProgram({ ...flags, token });
    }).pipe(
      Effect.scoped,
      Effect.catchTags({
        ProbeFailure: (failure) =>
          Console.error(`probe failed at ${failure.step}: ${failure.detail}`).pipe(
            Effect.andThen(
              Effect.sync(() => {
                process.exitCode = failure.usageLimit
                  ? EXIT_USAGE_LIMIT
                  : PROBE_EXIT_CODES[failure.step];
              }),
            ),
          ),
      }),
    ),
  ),
);
