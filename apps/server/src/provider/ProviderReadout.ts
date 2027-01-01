// oxlint-disable-next-line effecttsgo/node-builtin-import -- A synchronous digest inside the pure readout mapping.
import * as NodeCrypto from "node:crypto";

import { acceptsProviderHome } from "@t3tools/provider-core/server/driver";
import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import { BUILT_IN_DRIVERS } from "./builtInDrivers.ts";
import {
  isProviderWorkspaceSnapshotCurrent,
  type ServerProvider,
  type ServerProviderWorkspaceSnapshot,
} from "@t3tools/contracts/server";
import type {
  ProviderDriverReadout,
  ProviderReadout as ProviderReadoutEntry,
  ProvidersCatalog,
  ProvidersReadout,
} from "@t3tools/contracts/providerReadout";
import type {
  ProviderInstanceConfigMap,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";

const unavailableForCatalog = (provider: ServerProvider) =>
  !provider.enabled ||
  provider.status === "disabled" ||
  provider.status === "error" ||
  provider.availability === "unavailable";

const needsWorkspaceCatalog = (
  snapshot: ServerProviderWorkspaceSnapshot | undefined,
  now: number,
) =>
  snapshot === undefined ||
  snapshot.slashCommandsPending === true ||
  !isProviderWorkspaceSnapshotCurrent(snapshot, now);

/** How long a read that names a seen revision waits for a change before it answers anyway. */
const CHANGE_WAIT = Duration.seconds(25);

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/** The home an instance's settings name, which drivers that keep one read as `config.homePath`. */
const configuredHome = (
  instances: ProviderInstanceConfigMap | undefined,
  instanceId: ProviderInstanceId,
) => {
  if (instances === undefined) return {};
  const config: unknown = instances[instanceId]?.config;
  const home =
    typeof config === "object" && config !== null && "homePath" in config
      ? config.homePath
      : undefined;
  return { homePath: typeof home === "string" && home.trim().length > 0 ? home.trim() : null };
};

function providersReadout(
  providers: ReadonlyArray<ServerProvider>,
  instances: ProviderInstanceConfigMap | undefined,
  resolvedHomes: ReadonlyMap<string, string | null>,
  drivers: ReadonlyArray<ProviderDriverReadout>,
): ProvidersReadout {
  const entries = providers.map((provider): ProviderReadoutEntry => ({
    instanceId: provider.instanceId,
    driver: provider.driver,
    enabled: provider.enabled,
    ...configuredHome(instances, provider.instanceId),
    ...(resolvedHomes.has(provider.instanceId)
      ? { resolvedHomePath: resolvedHomes.get(provider.instanceId) ?? null }
      : {}),
    status: provider.status,
    ...((provider.status === "error" || provider.status === "warning") &&
    provider.message !== undefined
      ? { message: provider.message }
      : {}),
    ...(provider.accessRecovery === undefined ? {} : { accessRecovery: provider.accessRecovery }),
    auth: {
      status: provider.auth.status,
      email: provider.auth.email ?? null,
      ...(provider.auth.email === undefined && provider.auth.emailUnavailable !== undefined
        ? { emailUnavailable: provider.auth.emailUnavailable }
        : {}),
    },
    usageLimits: provider.usageLimits ?? null,
  }));
  // A re-read that found the same limits changes only checkedAt, which is no change to report.
  const compared = entries.map(({ usageLimits, ...entry }) => {
    if (usageLimits === null) return entry;
    const { checkedAt: _checkedAt, ...limits } = usageLimits;
    return { ...entry, usageLimits: limits };
  });
  const revision = NodeCrypto.createHash("sha256")
    .update(encodeJson({ providers: compared, drivers }))
    .digest("hex")
    .slice(0, 16);
  return { revision, providers: entries, drivers };
}

export class ProviderReadout extends Context.Service<
  ProviderReadout,
  {
    /**
     * The current readout, or with `after` the first one whose revision differs from it. A wait
     * that sees no change answers with the current readout after `CHANGE_WAIT`, so a caller can
     * ask again without the request outliving proxies.
     */
    readonly read: (input: { readonly after?: string }) => Effect.Effect<ProvidersReadout>;
    readonly catalog: (input: { readonly cwd?: string }) => Effect.Effect<ProvidersCatalog>;
    readonly refreshCatalog: (input: {
      readonly cwd: string;
      readonly scanCwd: string;
    }) => Effect.Effect<ProvidersCatalog>;
  }
>()("t3/provider/ProviderReadout") {}

const make = Effect.gen(function* () {
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const drivers = BUILT_IN_DRIVERS.map((driver): ProviderDriverReadout => ({
    driver: driver.driverKind,
    credentialScope: driver.metadata.credentialScope ?? "unknown",
    acceptsHome: acceptsProviderHome(driver),
    nativeSignIn: driver.metadata.nativeSignIn ?? "unsupported",
  }));
  const settings = yield* ServerSettings.ServerSettingsService;
  // Unreadable settings leave `homePath` out, which reads as unknown rather than the default home.
  const instances = settings.getSettings.pipe(
    Effect.map((current): ProviderInstanceConfigMap | undefined => current.providerInstances),
    Effect.tapError((error) =>
      Effect.logWarning("provider readout could not read instance homes", { error: error.message }),
    ),
    Effect.orElseSucceed(() => undefined),
  );
  const instanceRegistry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  // Only an instance that started knows its home; one that did not is left out as unknown.
  const resolvedHomes = (providers: ReadonlyArray<ServerProvider>) =>
    Effect.forEach(providers, (provider) =>
      Effect.map(instanceRegistry.getInstance(provider.instanceId), (instance) =>
        instance === undefined
          ? undefined
          : ([provider.instanceId, instance.homePath ?? null] as const),
      ),
    ).pipe(
      Effect.map(
        (entries) =>
          new Map(entries.filter((entry): entry is NonNullable<typeof entry> => !!entry)),
      ),
    );
  const readout = (providers: ReadonlyArray<ServerProvider>) =>
    Effect.zipWith(instances, resolvedHomes(providers), (configs, homes) =>
      providersReadout(providers, configs, homes, drivers),
    );
  const current = Effect.flatMap(registry.getProviders, readout);

  const read = Effect.fn("ProviderReadout.read")(function* (input: { readonly after?: string }) {
    const now = yield* current;
    if (input.after === undefined || now.revision !== input.after) return now;
    // A change between the read above and the subscription is answered by the timeout's re-read.
    const changed = yield* registry.streamChanges.pipe(
      Stream.mapEffect(readout),
      Stream.filter((next) => next.revision !== input.after),
      Stream.runHead,
      Effect.timeoutOption(CHANGE_WAIT),
      Effect.map(Option.flatten),
    );
    return Option.isSome(changed) ? changed.value : yield* current;
  });

  const catalog = Effect.fn("ProviderReadout.catalog")(function* (input: {
    readonly cwd?: string;
  }) {
    const providers = yield* registry.getProviders;
    const instances = yield* instanceRegistry.listInstances;
    const workspaceInstances = new Set(
      instances
        .filter((instance) => instance.snapshotForCwd !== undefined)
        .map((instance) => instance.instanceId),
    );
    const now = yield* Clock.currentTimeMillis;
    const catalogs = providers.map((provider): ProvidersCatalog["catalogs"][number] => {
      const workspace = provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === input.cwd);
      const source = workspace ?? provider;
      const unavailable = unavailableForCatalog(provider);
      const availability = unavailable
        ? "unavailable"
        : (provider.availability ?? (provider.status === "ready" ? "available" : "unknown"));
      const awaitingWorkspace =
        input.cwd !== undefined &&
        workspaceInstances.has(provider.instanceId) &&
        needsWorkspaceCatalog(workspace, now);
      return {
        instanceId: provider.instanceId,
        driver: provider.driver,
        enabled: provider.enabled,
        availability,
        state: unavailable
          ? "unavailable"
          : availability === "unknown" || awaitingWorkspace
            ? "pending"
            : "ready",
        scope: workspace === undefined ? "machine" : "workspace",
        cwd: workspace?.cwd ?? null,
        checkedAt: source.checkedAt,
        skills: source.skills.map(({ name, enabled, userInvocable }) => ({
          name,
          enabled,
          userInvocable: userInvocable !== false,
        })),
        slashCommands: source.slashCommands.map(({ name }) => name),
      };
    });
    return {
      expectedInstances: [
        ...new Set([...providers, ...instances].map(({ instanceId }) => instanceId)),
      ],
      catalogs,
    };
  });

  const refreshCatalog = Effect.fn("ProviderReadout.refreshCatalog")(function* (input: {
    readonly cwd: string;
    readonly scanCwd: string;
  }) {
    const { cwd, scanCwd } = input;
    const providers = yield* registry.getProviders;
    const instances = yield* instanceRegistry.listInstances;
    const now = yield* Clock.currentTimeMillis;
    const targets = instances.filter((instance) => {
      if (!instance.enabled || instance.snapshotForCwd === undefined) return false;
      const provider = providers.find((candidate) => candidate.instanceId === instance.instanceId);
      return (
        provider !== undefined &&
        !unavailableForCatalog(provider) &&
        needsWorkspaceCatalog(
          provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === cwd),
          now,
        )
      );
    });
    yield* Effect.forEach(
      targets,
      (instance) =>
        registry.refreshWorkspaceSnapshot({
          instanceId: instance.instanceId,
          cwd,
          scanCwd,
          catalogOnly: true,
        }),
      { concurrency: 2, discard: true },
    ).pipe(Effect.timeoutOption("25 seconds"));
    return yield* catalog({ cwd });
  });

  return ProviderReadout.of({ read, catalog, refreshCatalog });
});

export const layer = Layer.effect(ProviderReadout, make);
