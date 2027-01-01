// provider-specific: flag help examples name Claude values; the command itself is provider-neutral
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as References from "effect/References";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";
import * as RunningServer from "./runningServer.ts";
import {
  environmentFlag,
  jsonFlag,
  printJson,
  reportThreadErrors,
  ThreadServerNotRunningError,
  ThreadServerUnreachableError,
  ThreadUsageError,
  withThreadTools,
} from "./thread.ts";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderInstanceAddResult, ProviderSignIn } from "@t3tools/contracts/providerSignIn";
import { ProvidersReadout } from "@t3tools/contracts/providerReadout";
import { OrchestratorMcpEnvironmentLinksResult } from "@t3tools/contracts/orchestratorMcp";

// The server answers a watch read within 25 seconds and a linked one adds its round trip; slower
// is a server or link that stopped.
const READ_TIMEOUT = Duration.seconds(45);
// A CLI session has at least 12 hours left when handed out, so a watch signs in again well before.
const SESSION_REUSE = Duration.hours(1);
// Servers that predate `after` answer at once, so an unchanged answer waits out this much before the next read.
const UNCHANGED_READ_SPACING = Duration.seconds(20);
const retryDelay = (failures: number) => Duration.seconds(Math.min(60, 5 * 2 ** failures));
const ALL_ENVIRONMENTS = "all";

const watchFlag = Flag.Boolean("watch").pipe(
  Flag.withDescription(
    "Keep running: print the readout as one JSON line, then one each time an account, sign-in or limit changes. A line with `unreachable` says the server or linked environment stopped answering; the next line after it is a full readout again.",
  ),
  Flag.withDefault(false),
);

const formatWindow = (window: {
  readonly label: string;
  readonly usedPercent: number;
  readonly resetsAt?: string | undefined;
}) =>
  `${window.label} ${Math.round(window.usedPercent)}%${window.resetsAt ? ` until ${window.resetsAt}` : ""}`;

const printText = (readout: ProvidersReadout) =>
  Effect.forEach(readout.providers, (provider) => {
    const account =
      provider.auth.email ??
      (provider.auth.emailUnavailable ? `email unknown: ${provider.auth.emailUnavailable}` : "-");
    const limits = provider.usageLimits;
    const limitText =
      limits === null
        ? "limits not reported yet"
        : limits.windows.length > 0
          ? limits.windows.map(formatWindow).join(", ")
          : limits.unavailable
            ? `limits unknown: ${limits.unavailable.message ?? limits.unavailable.reason}`
            : limits.needsUsageAccess
              ? "limits need usage access in T3 Code settings"
              : "no limits";
    const reason = provider.message === undefined ? "" : `\n  ${provider.message}`;
    const recovery =
      provider.accessRecovery === undefined
        ? ""
        : [
            provider.accessRecovery.deniedAt
              ? `\n  ${provider.accessRecovery.kind === "verification" ? "account verification required" : "access denied"}, last seen ${provider.accessRecovery.deniedAt}`
              : "",
            provider.accessRecovery.unknownSince
              ? `\n  access unknown since ${provider.accessRecovery.unknownSince}: rechecks got no answer`
              : "",
            `\n  ${provider.accessRecovery.label}: ${provider.accessRecovery.url}`,
          ].join("");
    return Console.log(
      `${provider.instanceId}  ${provider.driver}  ${provider.status}  ${provider.auth.status}  ${account}${reason}${recovery}\n  ${limitText}`,
    );
  }).pipe(Effect.asVoid);

export const withLocalProviderServer = Effect.fn("cli.providers.localServer")(function* <A, E, R>(
  flags: { readonly baseDir: Option.Option<string> },
  read: (origin: string) => Effect.Effect<A, E, R>,
) {
  const logLevel = yield* GlobalFlag.LogLevel;
  const config = yield* resolveCliAuthConfig(flags, logLevel, { quietLogs: true });
  const minimumLogLevel = "Error" as const;
  return yield* Effect.gen(function* () {
    const runtimeState = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath);
    if (Option.isNone(runtimeState)) {
      return yield* new ThreadServerNotRunningError({ baseDir: config.baseDir });
    }
    return yield* read(runtimeState.value.origin);
  }).pipe(
    Effect.provideService(References.MinimumLogLevel, minimumLogLevel),
    Effect.provide(
      EnvironmentAuth.layerRuntime.pipe(
        Layer.provide(ServerConfig.layer(config)),
        Layer.provide(Layer.succeed(References.MinimumLogLevel, minimumLogLevel)),
      ),
    ),
  );
});

/** A read the linked environment could not answer; the watch keeps its session and reads again. */
class LinkDown extends Data.TaggedClass("LinkDown")<{ readonly detail: string }> {}

/**
 * The lines of one watched readout: the first readout, then each changed revision. An outage prints
 * one `unreachable` line, however long it lasts, and the first readout after it prints in full.
 */
const makeWatcher = (environmentId: string | undefined) => {
  const tag = environmentId === undefined ? {} : { environmentId };
  let seen: string | undefined;
  let failures = 0;
  return {
    get seen() {
      return seen;
    },
    get failures() {
      return failures;
    },
    /** Prints the readout if it changed; answers whether it did. */
    read: (readout: ProvidersReadout) => {
      failures = 0;
      if (readout.revision === seen) return Effect.succeed(false);
      seen = readout.revision;
      return Effect.as(printJson({ ...tag, ...readout }), true);
    },
    lost: (detail: string) => {
      seen = undefined;
      failures += 1;
      return failures === 1 ? printJson({ ...tag, unreachable: detail }) : Effect.void;
    },
  };
};
type Watcher = ReturnType<typeof makeWatcher>;

/** Reads one readout until a read fails with `E`, which ends the session it reads through. */
const watchReadout = <E, R>(
  watcher: Watcher,
  read: (after: string | undefined) => Effect.Effect<ProvidersReadout | LinkDown, E, R>,
) =>
  Effect.forever(
    Effect.gen(function* () {
      const started = yield* Clock.currentTimeMillis;
      const answer = Option.getOrElse(
        yield* read(watcher.seen).pipe(Effect.timeoutOption(READ_TIMEOUT)),
        () =>
          new LinkDown({ detail: `No answer within ${Duration.toSeconds(READ_TIMEOUT)} seconds.` }),
      );
      if (answer instanceof LinkDown) {
        yield* watcher.lost(answer.detail);
        return yield* Effect.sleep(retryDelay(watcher.failures - 1));
      }
      if (yield* watcher.read(answer)) return;
      const waited = (yield* Clock.currentTimeMillis) - started;
      const spacing = Duration.toMillis(UNCHANGED_READ_SPACING);
      if (waited < spacing) yield* Effect.sleep(Duration.millis(spacing - waited));
    }),
  );

const isSessionDrop = Schema.is(
  Schema.Union([ThreadServerUnreachableError, ThreadServerNotRunningError]),
);

/** Holds a watch over sessions: a session that drops prints `unreachable` and a new one starts. */
const keepWatching = <E, R>(
  watchers: () => ReadonlyArray<Watcher>,
  session: (
    connected: Effect.Effect<void>,
  ) => Effect.Effect<void, E | ThreadServerUnreachableError | ThreadServerNotRunningError, R>,
) => {
  let failures = 0;
  const connected = Effect.sync(() => {
    failures = 0;
  });
  const dropped = (error: ThreadServerUnreachableError | ThreadServerNotRunningError) =>
    Effect.forEach(watchers(), (watcher) => watcher.lost(error.message), { discard: true }).pipe(
      Effect.andThen(
        Effect.suspend(() => {
          failures += 1;
          return Effect.sleep(retryDelay(failures - 1));
        }),
      ),
    );
  return Effect.forever(session(connected).pipe(Effect.catchIf(isSessionDrop, dropped)));
};

/** Watches linked environments through this server's peer link, one session for all of them. */
const watchEnvironments = Effect.fn("cli.providers.watchEnvironments")(function* (
  flags: { readonly baseDir: Option.Option<string> },
  target: string,
) {
  const watchers = new Map<string, Watcher>();
  const watcherFor = (environmentId: string) => {
    const known = watchers.get(environmentId);
    if (known !== undefined) return known;
    const created = makeWatcher(environmentId);
    watchers.set(environmentId, created);
    return created;
  };
  if (target !== ALL_ENVIRONMENTS) watcherFor(target);
  // Before the first listing of `all`, an outage has no environment to name.
  const unlisted = makeWatcher(undefined);
  return yield* keepWatching(
    () => (watchers.size === 0 ? [unlisted] : [...watchers.values()]),
    (connected) =>
      withThreadTools(
        { baseDir: flags.baseDir, json: true, clientLabel: "t3 providers cli" },
        Effect.fn("cli.providers.watchSession")(function* (tools) {
          const environmentIds =
            target === ALL_ENVIRONMENTS
              ? (yield* tools.call(
                  "t3_environment_links",
                  {},
                  OrchestratorMcpEnvironmentLinksResult,
                )).links
                  .filter((link) => link.via !== "linker")
                  .map((link) => link.environmentId)
              : [target];
          yield* connected;
          yield* Effect.forEach(
            environmentIds,
            (environmentId) =>
              watchReadout(watcherFor(environmentId), (after) =>
                tools
                  .call(
                    "t3_providers_read",
                    { environmentId, ...(after === undefined ? {} : { after }) },
                    ProvidersReadout,
                  )
                  .pipe(
                    Effect.catchTags({
                      ThreadToolFailedError: (error) =>
                        Effect.succeed(new LinkDown({ detail: error.detail })),
                    }),
                  ),
              ),
            { concurrency: "unbounded", discard: true },
          );
        }),
      ),
  );
});

const runProviders = Effect.fn("cli.providers")(function* (flags: {
  readonly baseDir: Option.Option<string>;
  readonly environment: Option.Option<string>;
  readonly json: boolean;
  readonly watch: boolean;
}) {
  if (Option.isSome(flags.environment)) {
    if (flags.watch) return yield* watchEnvironments(flags, flags.environment.value);
    if (flags.environment.value === ALL_ENVIRONMENTS) {
      return yield* new ThreadUsageError({
        detail: "--environment all reads every linked environment with --watch only.",
      });
    }
    return yield* withThreadTools(
      { ...flags, clientLabel: "t3 providers cli" },
      Effect.fn("cli.providers.linked")(function* (tools) {
        const readout = yield* tools.call("t3_providers_read", {}, ProvidersReadout);
        yield* flags.json ? printJson(readout) : printText(readout);
      }),
    );
  }
  if (!flags.watch) {
    return yield* withLocalProviderServer(
      flags,
      Effect.fnUntraced(function* (origin) {
        const unreachable = (cause: unknown) => new ThreadServerUnreachableError({ origin, cause });
        const readout = yield* RunningServer.serverClient(origin, [
          AuthOrchestrationReadScope,
        ]).pipe(
          Effect.flatMap((client) => client.providers.readout({ headers: {}, query: {} })),
          Effect.timeout(READ_TIMEOUT),
          Effect.mapError(unreachable),
        );
        return yield* flags.json ? printJson(readout) : printText(readout);
      }),
    );
  }
  const watcher = makeWatcher(undefined);
  // Each session reads until it nears its end, then signs in again; the server's address is read
  // again each time, so a restart on another port is followed.
  return yield* keepWatching(
    () => [watcher],
    (connected) =>
      withLocalProviderServer(
        flags,
        Effect.fnUntraced(function* (origin) {
          const unreachable = (cause: unknown) =>
            new ThreadServerUnreachableError({ origin, cause });
          const client = yield* RunningServer.serverClient(origin, [
            AuthOrchestrationReadScope,
          ]).pipe(Effect.mapError(unreachable));
          yield* connected;
          yield* watchReadout(watcher, (after) =>
            client.providers
              .readout({ headers: {}, query: after === undefined ? {} : { after } })
              .pipe(Effect.mapError(unreachable)),
          ).pipe(Effect.timeoutOption(SESSION_REUSE));
        }),
      ),
  );
});

const catalogCommand = Command.make("catalog", {
  ...projectLocationFlags,
  cwd: Flag.String("cwd").pipe(
    Flag.withDescription("Read the cached composer catalog for this workspace directory."),
    Flag.optional,
  ),
  refreshPending: Flag.Boolean("refresh-pending").pipe(
    Flag.withDescription("Refresh pending or stale skill and command discovery for --cwd."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription("Print the cached provider skill and slash command catalogs as JSON."),
  Command.withHandler((flags) =>
    withLocalProviderServer(
      flags,
      Effect.fn("cli.providers.catalog")(function* (origin) {
        const path = yield* Path.Path;
        const cwd = Option.map(flags.cwd, (value) => path.resolve(value));
        if (flags.refreshPending && Option.isNone(cwd)) {
          return yield* new ThreadUsageError({ detail: "--refresh-pending requires --cwd." });
        }
        const result = yield* RunningServer.serverClient(origin, [AuthOrchestrationReadScope]).pipe(
          Effect.flatMap((client) =>
            flags.refreshPending && Option.isSome(cwd)
              ? client.providers.refreshCatalog({ headers: {}, payload: { cwd: cwd.value } })
              : client.providers.catalog({
                  headers: {},
                  query: Option.match(cwd, { onNone: () => ({}), onSome: (cwd) => ({ cwd }) }),
                }),
          ),
          Effect.timeout(READ_TIMEOUT),
          Effect.mapError((cause) => new ThreadServerUnreachableError({ origin, cause })),
        );
        yield* printJson(result);
      }),
    ).pipe(reportThreadErrors),
  ),
);

const instanceFlag = Flag.String("instance").pipe(
  Flag.withSchema(ProviderInstanceId),
  Flag.withDescription("Provider instance id, such as seat-alex."),
);
const authFlag = Flag.String("auth").pipe(
  Flag.withDescription("The authId that `sign-in start` printed."),
);

/** Runs one provider tool call here or, with --environment, on that linked environment. */
const callProviderTool = <S extends Schema.Decoder<unknown>>(
  flags: {
    readonly baseDir: Option.Option<string>;
    readonly environment: Option.Option<string>;
    readonly json: boolean;
  },
  tool: string,
  args: Readonly<Record<string, unknown>>,
  schema: S,
) =>
  withThreadTools({ ...flags, clientLabel: "t3 providers cli" }, (tools) =>
    tools.call(tool, args, schema),
  );

const printSignIn = (result: ProviderSignIn, json: boolean) =>
  json
    ? printJson(result)
    : Console.log(
        [
          `${result.state}  ${result.instanceId}  auth ${result.authId}`,
          ...(result.url === null ? [] : [`open ${result.url}`]),
          ...(result.userCode === null ? [] : [`code ${result.userCode}`]),
          ...(result.accountEmail === null ? [] : [`account ${result.accountEmail}`]),
          ...(result.message === null ? [] : [result.message]),
        ].join("\n"),
      );

const NOT_SIGNED_IN: ReadonlySet<ProviderSignIn["state"]> = new Set([
  "failed",
  "expired",
  "signed_in_as_other_account",
  "signed_in_account_unknown",
]);

/** A sign-in that ended without the expected account; the result is printed, the exit code says so. */
class ProviderSignInEndedError extends Schema.TaggedError<ProviderSignInEndedError>()(
  "ProviderSignInEndedError",
  { state: Schema.String, detail: Schema.String },
) {
  override readonly [Runtime.errorReported] = false;
  override readonly [Runtime.errorExitCode] = 3;
  override get message(): string {
    return this.detail;
  }
}

const reportSignIn = (result: ProviderSignIn, json: boolean) =>
  printSignIn(result, json).pipe(
    Effect.andThen(
      NOT_SIGNED_IN.has(result.state)
        ? Effect.fail(
            new ProviderSignInEndedError({
              state: result.state,
              detail: result.message ?? `The sign-in ended: ${result.state}.`,
            }),
          ).pipe(Effect.tapError((error) => Console.error(error.message)))
        : Effect.void,
    ),
  );

const addCommand = Command.make("add", {
  ...projectLocationFlags,
  environment: environmentFlag,
  driver: Flag.String("driver").pipe(
    Flag.withSchema(ProviderDriverKind),
    Flag.withDescription("Driver kind, such as claudeAgent or codex."),
  ),
  instance: instanceFlag,
  home: Flag.String("home").pipe(
    Flag.withDescription(
      "Absolute home directory of the instance's own sign-in, kept as given and created if missing.",
    ),
    Flag.optional,
  ),
  displayName: Flag.String("display-name").pipe(Flag.optional),
  seatGroup: Flag.String("seat-group").pipe(Flag.optional),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Add a provider instance with its own home. It stays disabled until `sign-in` signs it in.",
  ),
  Command.withHandler((flags) =>
    callProviderTool(
      flags,
      "t3_provider_add",
      {
        driver: flags.driver,
        instanceId: flags.instance,
        ...Option.match(flags.home, { onNone: () => ({}), onSome: (home) => ({ home }) }),
        ...Option.match(flags.displayName, {
          onNone: () => ({}),
          onSome: (displayName) => ({ displayName }),
        }),
        ...Option.match(flags.seatGroup, {
          onNone: () => ({}),
          onSome: (seatGroup) => ({ seatGroup }),
        }),
      },
      ProviderInstanceAddResult,
    ).pipe(
      Effect.flatMap((added) =>
        flags.json
          ? printJson(added)
          : Console.log(
              `${added.created ? "Added" : "Already there:"} ${added.instanceId} (${added.driver})${added.homePath === null ? "" : ` at ${added.homePath}`}.`,
            ),
      ),
      reportThreadErrors,
    ),
  ),
);

const signInStartCommand = Command.make("start", {
  ...projectLocationFlags,
  environment: environmentFlag,
  instance: instanceFlag,
  method: Flag.String("method").pipe(
    Flag.withDescription("The provider's sign-in method, such as claudeai or console."),
    Flag.optional,
  ),
  expectEmail: Flag.String("expect-email").pipe(
    Flag.withDescription(
      "The account this instance is for. Another account leaves it disabled; that account already signed in enables it at once.",
    ),
    Flag.optional,
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription("Start signing an instance in and print the page to open."),
  Command.withHandler((flags) =>
    callProviderTool(
      flags,
      "t3_provider_sign_in",
      {
        action: "start",
        instanceId: flags.instance,
        ...Option.match(flags.method, { onNone: () => ({}), onSome: (methodId) => ({ methodId }) }),
        ...Option.match(flags.expectEmail, {
          onNone: () => ({}),
          onSome: (expectEmail) => ({ expectEmail }),
        }),
      },
      ProviderSignIn,
    ).pipe(
      Effect.flatMap((result) => reportSignIn(result, flags.json)),
      reportThreadErrors,
    ),
  ),
);

// Read from stdin or a file, never argv, where any user on the machine could read it.
const readCode = Effect.fn("cli.providers.readCode")(function* (codeFile: Option.Option<string>) {
  const text = Option.isSome(codeFile)
    ? yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fileSystem) => fileSystem.readFileString(codeFile.value)),
        Effect.mapError(
          (cause) =>
            new ThreadUsageError({
              detail: `Could not read --code-file ${codeFile.value}.`,
              cause,
            }),
        ),
      )
    : yield* Stdio.Stdio.pipe(
        Effect.flatMap((stdio) => stdio.stdin.pipe(Stream.decodeText(), Stream.mkString)),
      );
  if (text.trim().length === 0) {
    return yield* new ThreadUsageError({
      detail: "No code given. Pipe it on stdin, or pass --code-file.",
    });
  }
  return text.trim();
});

const signInRespondCommand = Command.make("respond", {
  ...projectLocationFlags,
  environment: environmentFlag,
  auth: authFlag,
  codeFile: Flag.String("code-file").pipe(
    Flag.withDescription("File holding the code. Without it the code is read from stdin."),
    Flag.optional,
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Pass the code (or the redirect URL) the sign-in page showed, read from stdin or --code-file.",
  ),
  Command.withHandler((flags) =>
    readCode(flags.codeFile).pipe(
      Effect.flatMap((code) =>
        callProviderTool(
          flags,
          "t3_provider_sign_in",
          { action: "respond", authId: flags.auth, code },
          ProviderSignIn,
        ),
      ),
      Effect.flatMap((result) => reportSignIn(result, flags.json)),
      reportThreadErrors,
    ),
  ),
);

const signInLookupCommand = (action: "status" | "cancel", description: string) =>
  Command.make(action, {
    ...projectLocationFlags,
    environment: environmentFlag,
    auth: authFlag,
    json: jsonFlag,
  }).pipe(
    Command.withDescription(description),
    Command.withHandler((flags) =>
      callProviderTool(
        flags,
        "t3_provider_sign_in",
        { action, authId: flags.auth },
        ProviderSignIn,
      ).pipe(
        Effect.flatMap((result) =>
          action === "cancel" ? printSignIn(result, flags.json) : reportSignIn(result, flags.json),
        ),
        reportThreadErrors,
      ),
    ),
  );

const signInVerifyExistingCommand = Command.make("verify-existing", {
  ...projectLocationFlags,
  environment: environmentFlag,
  instance: instanceFlag,
  expectEmail: Flag.String("expect-email"),
  json: jsonFlag,
}).pipe(
  Command.withDescription("Verify the expected existing account and enable the instance."),
  Command.withHandler((flags) =>
    callProviderTool(
      flags,
      "t3_provider_sign_in",
      { action: "verify-existing", instanceId: flags.instance, expectEmail: flags.expectEmail },
      ProviderSignIn,
    ).pipe(
      Effect.flatMap((result) => reportSignIn(result, flags.json)),
      reportThreadErrors,
    ),
  ),
);

const signInCommand = Command.make("sign-in").pipe(
  Command.withDescription(
    "Sign a provider instance in from anywhere: start prints the page, respond passes its code.",
  ),
  Command.withSubcommands([
    signInStartCommand,
    signInVerifyExistingCommand,
    signInRespondCommand,
    signInLookupCommand("status", "Where a sign-in stands."),
    signInLookupCommand("cancel", "Stop a sign-in that has not finished."),
  ]),
);

export const providersCommand = Command.make("providers", {
  ...projectLocationFlags,
  environment: Flag.String("environment").pipe(
    Flag.withDescription(
      "Id of a linked environment to read, reached over this server's peer link, or `all` with --watch for every one. Omit for this machine.",
    ),
    Flag.optional,
  ),
  json: jsonFlag,
  watch: watchFlag,
}).pipe(
  Command.withDescription(
    "Each provider instance's signed-in account, home and usage limits, read from the running server.",
  ),
  Command.withHandler((flags) => runProviders(flags).pipe(reportThreadErrors)),
  Command.withSubcommands([addCommand, signInCommand, catalogCommand]),
);
