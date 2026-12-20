import {
  ClientServerSettingsPatch,
  ProviderInstanceConfig,
  ProviderInstanceId,
  ServerSettings,
  type ServerSettingsUpdate,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import type { ServerSettingsService } from "./serverSettings.ts";

/**
 * One server setting changed by its dotted key, as `t3 settings set` and the
 * `setting` field of `t3_environment_preferences_update` take it. Both end in `ServerSettingsService`'s
 * own writes, the ones Settings uses.
 */

const PROVIDER_INSTANCES = "providerInstances";

/** Every top-level key a change takes: the fields of the patch Settings sends. */
export const SETTABLE_KEYS = Object.keys(ClientServerSettingsPatch.fields).toSorted();
const SETTABLE: ReadonlySet<string> = new Set(SETTABLE_KEYS);
const READABLE: ReadonlySet<string> = new Set(Object.keys(ServerSettings.fields));

const encodeSettings = Schema.encodeSync(ServerSettings);
// An unknown nested key fails instead of being dropped, so a typo never reads as saved.
const strict = { onExcessProperty: "error" } as const;
const decodePatch = Schema.decodeUnknownSync(ClientServerSettingsPatch, strict);
const decodeInstance = Schema.decodeUnknownSync(ProviderInstanceConfig, strict);

export class ServerSettingsChangeError extends Schema.TaggedError<ServerSettingsChangeError>()(
  "ServerSettingsChangeError",
  {
    detail: Schema.String,
    /** What a caller can list to find the right key or instance. */
    missing: Schema.optional(Schema.Literals(["setting", "instance"])),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

const refused = (detail: string, extra?: Partial<Omit<ServerSettingsChangeError, "detail">>) =>
  new ServerSettingsChangeError({ detail, ...extra });
const causeText = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

const splitKey = (key: string): Effect.Effect<Array<string>, ServerSettingsChangeError> => {
  const path = key.split(".");
  return path.some((segment) => segment.length === 0)
    ? Effect.fail(refused(`Invalid setting ${key}: a key names fields separated by dots.`))
    : Effect.succeed(path);
};

/** The dotted key as a path, when it names a setting this server has. */
export const readablePath = (key: string) =>
  splitKey(key).pipe(
    Effect.filterOrFail(
      (path) => READABLE.has(path[0] ?? ""),
      () => refused(`Unknown setting ${key}.`, { missing: "setting" }),
    ),
  );

/** The dotted key as a path, when it names a setting a change may write. */
export const settablePath = (key: string) =>
  splitKey(key).pipe(
    Effect.filterOrFail(
      (path) => SETTABLE.has(path[0] ?? ""),
      () => refused(`Unknown setting ${key}.`, { missing: "setting" }),
    ),
  );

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
  // Encoded settings are JSON, so every value inside them is too.
  valueAt(encodeSettings(settings), path) as Schema.Json;

/**
 * What a change of `key` to `value` asks for. A key under `providerInstances.<id>.` edits that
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

export const settingsChange = Effect.fn("serverSettingsChange.request")(function* (
  key: string,
  value: unknown,
) {
  const path = yield* settablePath(key);
  const [head, ...rest] = path;
  // A top-level patch replaces all instances and disconnects omitted providers.
  if (head === PROVIDER_INSTANCES) {
    const [instanceId, ...field] = rest;
    if (instanceId === undefined || field.length === 0) {
      return yield* refused(`Name a field of the instance: ${PROVIDER_INSTANCES}.<id>.<field>.`);
    }
    if (field[0] === "driver") {
      return yield* refused("An instance's driver cannot change; add another instance instead.");
    }
    return {
      kind: "instance" as const,
      instanceId: ProviderInstanceId.make(instanceId),
      path: field,
      value,
    } satisfies SettingsChangeRequest;
  }
  if (head === "deviceHosts") {
    return yield* refused("Device hosts are set in Settings, which checks each host first.");
  }
  const patch = yield* Effect.try({
    try: () => decodePatch(withValueAt({}, path, value, false)),
    catch: (cause) => refused(`Invalid value for ${key}: ${causeText(cause)}`, { cause }),
  });
  return { kind: "patch" as const, update: { patch } } satisfies SettingsChangeRequest;
});

/** The upsert that changes one field of an existing instance and keeps the rest as saved. */
export const instanceUpdate = Effect.fn("serverSettingsChange.instanceUpdate")(function* (
  settings: ServerSettings,
  request: Extract<SettingsChangeRequest, { readonly kind: "instance" }>,
) {
  const key = [PROVIDER_INSTANCES, request.instanceId, ...request.path].join(".");
  const current = valueAt(encodeSettings(settings), [PROVIDER_INSTANCES, request.instanceId]);
  if (current === null) {
    return yield* refused(`No provider instance ${request.instanceId}.`, { missing: "instance" });
  }
  const instance = yield* Effect.try({
    try: () => decodeInstance(withValueAt(current, request.path, request.value, true)),
    catch: (cause) => refused(`Invalid value for ${key}: ${causeText(cause)}`, { cause }),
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

/** Changes `key` to `value` through this server's settings and gives the settings as saved. */
export const applySettingsChange = Effect.fn("serverSettingsChange.apply")(function* (
  settings: Pick<
    ServerSettingsService["Service"],
    "getSettings" | "updateSettings" | "updateProviderInstance"
  >,
  key: string,
  value: unknown,
) {
  const request = yield* settingsChange(key, value);
  if (request.kind === "patch") return yield* settings.updateSettings(request.update.patch);
  const update = yield* instanceUpdate(yield* settings.getSettings, request);
  return yield* settings.updateProviderInstance(update.providerInstanceMutation);
});
