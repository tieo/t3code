import {
  AuthOrchestrationReadScope,
  ProviderDriverKind,
  ProviderInstanceAddResult,
  ProviderInstanceId,
  ProviderSignIn,
  ProvidersReadout,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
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
import { Command, Flag, GlobalFlag } from "effect/cli";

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

// The server answers a watch read within 25 seconds; anything slower is a server that stopped.
const READ_TIMEOUT = Duration.seconds(45);
// A CLI session has at least 12 hours left when handed out, so a watch signs in again well before.
const SESSION_REUSE = Duration.hours(1);

const watchFlag = Flag.Boolean("watch").pipe(
  Flag.withDescription(
    "Keep running and print one JSON line each time an account, sign-in or limit changes.",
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
    return Console.log(
      `${provider.instanceId}  ${provider.driver}  ${provider.status}  ${provider.auth.status}  ${account}\n  ${limitText}`,
    );
  }).pipe(Effect.asVoid);

const withLocalProviderServer = Effect.fn("cli.providers.localServer")(function* <A, E, R>(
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

const runProviders = Effect.fn("cli.providers")(function* (flags: {
  readonly baseDir: Option.Option<string>;
  readonly environment: Option.Option<string>;
  readonly json: boolean;
  readonly watch: boolean;
}) {
  if (Option.isSome(flags.environment)) {
    if (flags.watch) {
      return yield* new ThreadUsageError({
        detail: "--watch reads this machine only. Leave out --environment, or --watch.",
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
  return yield* withLocalProviderServer(
    flags,
    Effect.fnUntraced(function* (origin) {
      const unreachable = (cause: unknown) => new ThreadServerUnreachableError({ origin, cause });
      const readWith = (client: RunningServer.ServerClient) => (after: string | undefined) =>
        client.providers
          .readout({ headers: {}, query: after === undefined ? {} : { after } })
          .pipe(Effect.timeout(READ_TIMEOUT), Effect.mapError(unreachable));

      if (!flags.watch) {
        const readout = yield* RunningServer.serverClient(origin, [
          AuthOrchestrationReadScope,
        ]).pipe(
          Effect.mapError(unreachable),
          Effect.flatMap((client) => readWith(client)(undefined)),
        );
        return yield* flags.json ? printJson(readout) : printText(readout);
      }

      let seen: string | undefined;
      // Each pass holds one session; it reads until the session nears its end, then signs in again.
      const pass = Effect.gen(function* () {
        const client = yield* RunningServer.serverClient(origin, [AuthOrchestrationReadScope]).pipe(
          Effect.mapError(unreachable),
        );
        const read = readWith(client);
        const until = (yield* Clock.currentTimeMillis) + Duration.toMillis(SESSION_REUSE);
        while ((yield* Clock.currentTimeMillis) < until) {
          const readout = yield* read(seen);
          if (readout.revision !== seen) {
            seen = readout.revision;
            yield* printJson(readout);
          }
        }
      });
      return yield* Effect.forever(pass);
    }),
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
  environment: environmentFlag,
  json: jsonFlag,
  watch: watchFlag,
}).pipe(
  Command.withDescription(
    "Each provider instance's signed-in account, home and usage limits, read from the running server.",
  ),
  Command.withHandler((flags) => runProviders(flags).pipe(reportThreadErrors)),
  Command.withSubcommands([addCommand, signInCommand, catalogCommand]),
);
