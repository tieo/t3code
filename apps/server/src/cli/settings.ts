import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import {
  instanceUpdate,
  readablePath,
  ServerSettingsChangeError,
  SETTABLE_KEYS,
  settablePath,
  settingsChange,
  valueOf,
} from "../serverSettingsChange.ts";
import { projectLocationFlags } from "./config.ts";
import { withLocalProviderServer } from "./providers.ts";
import * as RunningServer from "./runningServer.ts";
import {
  jsonFlag,
  printJson,
  reportThreadErrors,
  ThreadServerUnreachableError,
  ThreadUsageError,
} from "./thread.ts";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import { AuthOrchestrationReadScope, AuthProvidersManageScope } from "@t3tools/contracts/auth";
import { requiredScopesForServerSettingsUpdate } from "@t3tools/contracts/settings";

const REQUEST_TIMEOUT = Duration.seconds(30);

const decodeJsonValue = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const isUsageError = Schema.is(ThreadUsageError);

const usage = (detail: string, cause?: unknown) =>
  new ThreadUsageError({ detail, ...(cause === undefined ? {} : { cause }) });

const HINTS = {
  setting: "`t3 settings get` lists the settable keys.",
  instance: "`t3 providers` lists them.",
} as const;
const asUsage = (error: ServerSettingsChangeError) =>
  usage(
    error.missing === undefined ? error.detail : `${error.detail} ${HINTS[error.missing]}`,
    error,
  );

/** What `t3 settings set <key> <json>` asks for. */
export const settingsChangeRequest = Effect.fn("cli.settings.changeRequest")(function* (
  key: string,
  raw: string,
) {
  yield* settablePath(key).pipe(Effect.mapError(asUsage));
  const value = yield* Effect.try({
    try: () => decodeJsonValue(raw),
    catch: () => usage(`The value for ${key} is not JSON: ${raw}`),
  });
  return yield* settingsChange(key, value).pipe(Effect.mapError(asUsage));
});

// An error the server answered with (a missing scope, a refused value), not one in reaching it.
const isServerRefusal = (cause: unknown): cause is { readonly message: string } =>
  Predicate.hasProperty(cause, "_tag") &&
  Predicate.isString(cause._tag) &&
  cause._tag.startsWith("Environment");

const withServer = <A, E, R>(
  flags: { readonly baseDir: Option.Option<string> },
  scopes: Parameters<typeof RunningServer.serverClient>[1],
  use: (client: RunningServer.ServerClient) => Effect.Effect<A, E, R>,
) =>
  withLocalProviderServer(flags, (origin) =>
    RunningServer.serverClient(origin, scopes).pipe(
      Effect.flatMap((client) => use(client).pipe(Effect.timeout(REQUEST_TIMEOUT))),
      Effect.mapError((cause) =>
        isUsageError(cause)
          ? cause
          : isServerRefusal(cause)
            ? usage(`The server refused: ${cause.message}`, cause)
            : new ThreadServerUnreachableError({ origin, cause }),
      ),
    ),
  );

const printValue = (json: boolean, key: string, value: unknown) =>
  json ? printJson({ key, value }) : printJson(value);

const settingsGetCommand = Command.make("get", {
  ...projectLocationFlags,
  key: Argument.String("key").pipe(
    Argument.withDescription("A setting, or a field inside one: agendaAssistant.packPath."),
    Argument.optional,
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Print a server setting's value as JSON (null when unset), or with no key list the keys `t3 settings set` takes.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      if (Option.isNone(flags.key)) {
        return yield* flags.json ? printJson(SETTABLE_KEYS) : Console.log(SETTABLE_KEYS.join("\n"));
      }
      const key = flags.key.value;
      const path = yield* readablePath(key).pipe(Effect.mapError(asUsage));
      const settings = yield* withServer(flags, [AuthOrchestrationReadScope], (client) =>
        client.settings.read({ headers: {} }),
      );
      return yield* printValue(flags.json, key, valueOf(settings, path));
    }).pipe(reportThreadErrors),
  ),
);

const settingsSetCommand = Command.make("set", {
  ...projectLocationFlags,
  key: Argument.String("key").pipe(
    Argument.withDescription(
      "A setting, a field inside one (agendaAssistant.packPath), or a field of a provider instance (providerInstances.<id>.seatGroup).",
    ),
  ),
  value: Argument.String("json-value").pipe(
    Argument.withDescription('The new value as JSON: 300000, true, "text", or null to clear.'),
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Change one server setting through the running server, as the Settings screen does.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const request = yield* settingsChangeRequest(flags.key, flags.value);
      const settings =
        request.kind === "patch"
          ? yield* withServer(
              flags,
              requiredScopesForServerSettingsUpdate(request.update),
              (client) => client.settings.update({ headers: {}, payload: request.update }),
            )
          : yield* withServer(
              flags,
              // Reads the instance as saved, then saves it whole.
              [AuthOrchestrationReadScope, AuthProvidersManageScope],
              (client) =>
                client.settings.read({ headers: {} }).pipe(
                  Effect.flatMap((current) =>
                    instanceUpdate(current, request).pipe(Effect.mapError(asUsage)),
                  ),
                  Effect.flatMap((update) =>
                    client.settings.update({ headers: {}, payload: update }),
                  ),
                ),
            );
      const path = yield* readablePath(flags.key).pipe(Effect.mapError(asUsage));
      return yield* printValue(flags.json, flags.key, valueOf(settings, path));
    }).pipe(reportThreadErrors),
  ),
);

export const settingsCommand = Command.make("settings").pipe(
  Command.withDescription("Read and change the running server's settings."),
  Command.withSubcommands([settingsGetCommand, settingsSetCommand]),
);
