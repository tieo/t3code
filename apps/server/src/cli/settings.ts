import {
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  ClientServerSettingsPatch,
  ProviderInstanceConfig,
  ProviderInstanceId,
  requiredScopesForServerSettingsUpdate,
  ServerSettings,
  type ServerSettingsUpdate,
} from "@t3tools/contracts";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { Argument, Command } from "effect/cli";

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

const REQUEST_TIMEOUT = Duration.seconds(30);
const PROVIDER_INSTANCES = "providerInstances";

/** Every top-level key `t3 settings set` takes: the fields of the patch Settings sends. */
export const SETTABLE_KEYS = Object.keys(ClientServerSettingsPatch.fields).toSorted();
const SETTABLE: ReadonlySet<string> = new Set(SETTABLE_KEYS);
const READABLE: ReadonlySet<string> = new Set(Object.keys(ServerSettings.fields));

const encodeSettings = Schema.encodeSync(ServerSettings);
// An unknown nested key fails instead of being dropped, so a typo never reads as saved.
const strict = { onExcessProperty: "error" } as const;
const decodePatch = Schema.decodeUnknownSync(ClientServerSettingsPatch, strict);
const decodeInstance = Schema.decodeUnknownSync(ProviderInstanceConfig, strict);
const decodeJsonValue = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const isUsageError = Schema.is(ThreadUsageError);

const usage = (detail: string, cause?: unknown) =>
  new ThreadUsageError({ detail, ...(cause === undefined ? {} : { cause }) });
const causeText = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

const splitKey = (key: string) => {
  const path = key.split(".");
  return path.some((segment) => segment.length === 0)
    ? Effect.fail(usage(`Invalid setting ${key}: a key names fields separated by dots.`))
    : Effect.succeed(path);
};

/**
 * `value` written at `path` inside `target`. A patch sends null as given, where it clears or means
 * a default; an instance is saved whole, so there null removes the field.
 */
const withValueAt = (
  target: unknown,
  path: ReadonlyArray<string>,
  value: unknown,
  nullRemoves: boolean,
): unknown => {
  const [head, ...rest] = path;
  if (head === undefined) return value;
  const record = Predicate.isObject(target) ? { ...(target as Record<string, unknown>) } : {};
  if (nullRemoves && value === null && rest.length === 0) delete record[head];
  else record[head] = withValueAt(record[head], rest, value, nullRemoves);
  return record;
};

const valueAt = (target: unknown, path: ReadonlyArray<string>): unknown =>
  path.reduce<unknown>(
    (current, segment) =>
      Predicate.isObject(current) ? (current as Record<string, unknown>)[segment] : undefined,
    target,
  ) ?? null;

/** A setting's value as JSON, at a dotted path; null when it is not set. */
export const valueOf = (settings: ServerSettings, path: ReadonlyArray<string>) =>
  valueAt(encodeSettings(settings), path);

/**
 * What `t3 settings set <key> <json>` asks for. A key under `providerInstances.<id>.` edits that
 * instance, which the server saves whole, so it needs the instance as it stands.
 */
export type SettingsChangeRequest =
  | { readonly kind: "patch"; readonly update: ServerSettingsUpdate }
  | {
      readonly kind: "instance";
      readonly instanceId: ProviderInstanceId;
      readonly path: ReadonlyArray<string>;
      readonly value: unknown;
    };

export const settingsChangeRequest = Effect.fn("cli.settings.changeRequest")(function* (
  key: string,
  raw: string,
) {
  const path = yield* splitKey(key);
  const [head, ...rest] = path;
  if (head === undefined || !SETTABLE.has(head)) {
    return yield* usage(`Unknown setting ${key}. \`t3 settings get\` lists the settable keys.`);
  }
  const value = yield* Effect.try({
    try: () => decodeJsonValue(raw),
    catch: () => usage(`The value for ${key} is not JSON: ${raw}`),
  });
  if (head === PROVIDER_INSTANCES && rest.length > 0) {
    const [instanceId, ...field] = rest;
    if (instanceId === undefined || field.length === 0) {
      return yield* usage(`Name a field of the instance: ${PROVIDER_INSTANCES}.<id>.<field>.`);
    }
    if (field[0] === "driver") {
      return yield* usage("An instance's driver cannot change; add another instance instead.");
    }
    return {
      kind: "instance" as const,
      instanceId: ProviderInstanceId.make(instanceId),
      path: field,
      value,
    };
  }
  if (head === "deviceHosts") {
    return yield* usage("Device hosts are set in Settings, which checks each host first.");
  }
  const patch = yield* Effect.try({
    try: () => decodePatch(withValueAt({}, path, value, false)),
    catch: (cause) => usage(`Invalid value for ${key}: ${causeText(cause)}`, cause),
  });
  return { kind: "patch" as const, update: { patch } };
});

/** The upsert that changes one field of an existing instance and keeps the rest as saved. */
export const instanceUpdate = Effect.fn("cli.settings.instanceUpdate")(function* (
  settings: ServerSettings,
  request: Extract<SettingsChangeRequest, { readonly kind: "instance" }>,
) {
  const key = [PROVIDER_INSTANCES, request.instanceId, ...request.path].join(".");
  const current = valueAt(encodeSettings(settings), [PROVIDER_INSTANCES, request.instanceId]);
  if (current === null) {
    return yield* usage(`No provider instance ${request.instanceId}. \`t3 providers\` lists them.`);
  }
  const instance = yield* Effect.try({
    try: () => decodeInstance(withValueAt(current, request.path, request.value, true)),
    catch: (cause) => usage(`Invalid value for ${key}: ${causeText(cause)}`, cause),
  });
  return {
    patch: {},
    providerInstanceMutation: {
      operation: "upsert" as const,
      instanceId: request.instanceId,
      instance,
    },
  } satisfies ServerSettingsUpdate;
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
      const path = yield* splitKey(key);
      if (!READABLE.has(path[0] ?? "")) {
        return yield* usage(`Unknown setting ${key}. \`t3 settings get\` lists the settable keys.`);
      }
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
                  Effect.flatMap((current) => instanceUpdate(current, request)),
                  Effect.flatMap((update) =>
                    client.settings.update({ headers: {}, payload: update }),
                  ),
                ),
            );
      const path = yield* splitKey(flags.key);
      return yield* printValue(flags.json, flags.key, valueOf(settings, path));
    }).pipe(reportThreadErrors),
  ),
);

export const settingsCommand = Command.make("settings").pipe(
  Command.withDescription("Read and change the running server's settings."),
  Command.withSubcommands([settingsGetCommand, settingsSetCommand]),
);
