import { museSessionScanner } from "./sessionImport.ts";
import {
  relocateGlobalRules,
  MUSE_INSTRUCTION_SOURCES,
} from "@t3tools/provider-core/server/userInstructions";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { vendorCliInstallCommand } from "@t3tools/shared/vendorCliInstall";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL } from "@t3tools/contracts/settings";
import { MuseSettings } from "../settings.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Duration from "effect/Duration";
import * as Clock from "effect/Clock";
import * as FileSystem from "effect/FileSystem";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as ChildProcess from "effect/process/ChildProcess";
import * as Stream from "effect/Stream";
import * as DateTime from "effect/DateTime";

import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import {
  makeLazyProviderAdapter,
  makeLazyProviderTextGeneration,
} from "@t3tools/provider-core/server/lazyAdapter";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { makeMuseEnvironment, MuseProviderCapabilities } from "./capabilities.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { checkMuseProviderStatus, makePendingMuseProvider } from "./status.ts";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import type { ProviderUsageLimitsReport } from "@t3tools/provider-core/server/snapshot";
import {
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import { museUsageJsonToLimits } from "./usageLimits.ts";
import { enrichMuseSnapshot, latestMuseVersion, museMaintenance } from "./maintenance.ts";
import { museUsageReader } from "./usage.ts";
import type * as MuseUsageHome from "./MuseUsageHome.ts";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import {
  mergeProviderInstanceEnvironment,
  withVendorCliInstallPath,
} from "@t3tools/provider-core/server/instanceEnvironment";
import {
  makeCachedProviderMaintenanceResolution,
  resolveProviderMaintenanceCapabilitiesEffect,
} from "@t3tools/provider-core/server/maintenanceResolver";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";

const DRIVER_KIND = ProviderDriverKind.make("muse");
const decodeMuseSettings = Schema.decodeSync(MuseSettings);

export type MuseDriverEnv =
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | ProviderLatestVersions.ProviderLatestVersions
  | Path.Path
  | ProviderEventLoggers.ProviderEventLoggers;

export const MuseDriver: ProviderDriver<
  MuseSettings,
  MuseDriverEnv,
  Path.Path | MuseUsageHome.MuseUsageHome
> = {
  driverKind: DRIVER_KIND,
  globalRules: (_, environment) =>
    relocateGlobalRules(
      MUSE_INSTRUCTION_SOURCES,
      "~/.config/muse",
      environment.XDG_CONFIG_HOME ? `${environment.XDG_CONFIG_HOME}/muse` : undefined,
    ),
  sessionScanner: museSessionScanner,
  localStorage: {
    defaults: [".local/share/muse", ".config/muse"],
    locations: [
      { variable: "MUSE_HOME" },
      { variable: "XDG_DATA_HOME", child: "muse" },
      { variable: "XDG_STATE_HOME", child: "muse" },
      { variable: "XDG_CONFIG_HOME", child: "muse" },
    ],
  },
  metadata: { displayName: "Muse Code", supportsMultipleInstances: true },
  usage: museUsageReader,
  configSchema: MuseSettings,
  defaultConfig: () => decodeMuseSettings({}),
  create: Effect.fn("MuseDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const httpClient = yield* HttpClient.HttpClient;
    const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
    const host = yield* ProviderHost.ProviderHost;
    const eventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
    const { cwd } = host.paths;
    const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
    const hostEnvironment = yield* HostProcess.Environment;
    // Drop an inherited META_API_KEY so Muse uses its login; an instance value still wins.
    const processEnvironment = yield* withVendorCliInstallPath(
      yield* mergeProviderInstanceEnvironment(environment, makeMuseEnvironment(hostEnvironment)),
    );
    const effectiveConfig = {
      ...config,
      enabled,
      binaryPath: expandHomePath(config.binaryPath, yield* HostProcess.HomeDirectory),
    } satisfies MuseSettings;
    const platform = yield* HostProcess.Platform;
    const setup = {
      canAuthenticate: false,
      documentationUrl: "https://dev.meta.ai/docs/muse-code",
      canInstall:
        ["", "muse"].includes(effectiveConfig.binaryPath.trim()) &&
        vendorCliInstallCommand(DRIVER_KIND, platform === "win32" ? "windows" : "linux") !== null,
    };
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: DRIVER_KIND,
      instanceId,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    // A turn may publish a newer account report while a status probe runs.
    const latestUsage = yield* Ref.make<ProviderUsageLimitsReport | undefined>(undefined);
    const usagePermit = yield* Semaphore.make(1);
    const withLatestUsage = (provider: ServerProvider) =>
      Ref.get(latestUsage).pipe(
        Effect.map((report): ServerProvider =>
          report
            ? {
                ...provider,
                ...(report.authLabel
                  ? { auth: { ...provider.auth, label: report.authLabel } }
                  : {}),
                usageLimits: makeUsageLimits({
                  checkedAt: report.checkedAt,
                  windows: report.windows,
                  credentialFingerprint: report.credentialFingerprint,
                }),
              }
            : provider,
        ),
      );
    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const resolveInstallation = yield* makeCachedProviderMaintenanceResolution(
      resolveProviderMaintenanceCapabilitiesEffect(museMaintenance, {
        binaryPath: effectiveConfig.binaryPath,
        env: processEnvironment,
        npmCacheDir: path.join(host.paths.providerStatusCacheDir, "npm"),
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      ),
    );
    const resolveMaintenance = Effect.fn("MuseDriver.resolveMaintenance")(function* (options?: {
      readonly fresh?: boolean;
    }) {
      const capabilities = yield* resolveInstallation(options);
      // The maintenance runner requests fresh capabilities around an explicit update
      // and needs the native target version to verify that the command actually upgraded.
      const latestVersion =
        options?.fresh && !capabilities.lookupLatestVersion
          ? yield* latestMuseVersion(processEnvironment, { fresh: true }).pipe(
              Effect.provideService(HttpClient.HttpClient, httpClient),
              Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
            )
          : undefined;
      return latestVersion !== undefined ? { ...capabilities, latestVersion } : capabilities;
    });
    const signedOutMessage = "Muse Code is not signed in.";
    const collectUsageOutput = <E>(stream: Stream.Stream<Uint8Array, E>) =>
      stream.pipe(
        Stream.decodeText(),
        Stream.runFold(
          () => "",
          (text, chunk) => `${text}${chunk}`.slice(-65_536),
        ),
      );
    // An idle instance's limits come from `muse usage --json` under the
    // instance's own environment, so a seat nobody runs still reads.
    const checkUsageLimits = Effect.gen(function* () {
      const usage = yield* resolveSpawnCommand(effectiveConfig.binaryPath, ["usage", "--json"], {
        env: processEnvironment,
      });
      const child = yield* spawner.spawn(
        ChildProcess.make(usage.command, usage.args, {
          env: processEnvironment,
          shell: usage.shell,
        }),
      );
      const [out, stderr, exitCode] = yield* Effect.all(
        [collectUsageOutput(child.stdout), collectUsageOutput(child.stderr), child.exitCode],
        { concurrency: "unbounded" },
      );
      yield* child.kill().pipe(Effect.ignore);
      const checkedAt = DateTime.formatIso(yield* DateTime.now);
      return (
        (exitCode === 0 ? museUsageJsonToLimits(out, checkedAt) : null) ??
        makeUnavailableUsageLimits({
          checkedAt,
          reason: "probeFailed",
          message:
            exitCode !== 0 &&
            !processEnvironment.META_API_KEY &&
            /^muse usage: not logged in: run `muse login` first$/m.test(stderr.trim())
              ? signedOutMessage
              : "Muse's usage answer held no session and weekly windows.",
        })
      );
    }).pipe(
      Effect.scoped,
      Effect.timeout("30 seconds"),
      Effect.catchCause(() =>
        DateTime.now.pipe(
          Effect.map((now) =>
            makeUnavailableUsageLimits({
              checkedAt: DateTime.formatIso(now),
              reason: "probeFailed",
              message: "Reading Muse's usage failed.",
            }),
          ),
        ),
      ),
    );
    // A signed-out CLI still serves cached models. Only the account's own
    // allowance or a recent live session report establishes authentication.
    const verifyAccount = Effect.fn("MuseDriver.verifyAccount")(function* (
      provider: ServerProvider,
    ) {
      if (!provider.enabled || !provider.installed || provider.auth.status !== "unknown")
        return provider;
      const limits = provider.usageLimits;
      const now = yield* Clock.currentTimeMillis;
      const age = limits ? now - Date.parse(limits.checkedAt) : Infinity;
      const usage =
        limits && age >= 0 && age < Duration.toMillis(DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL)
          ? limits
          : yield* checkUsageLimits;
      if (usage.unavailable?.message === signedOutMessage) {
        return { ...provider, auth: { status: "unauthenticated" as const } };
      }
      if (usage.unavailable || !usage.windows.length || provider.status !== "ready")
        return provider;
      return {
        ...provider,
        auth: { ...provider.auth, status: "authenticated" as const },
        usageLimits: usage,
      };
    });
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<MuseSettings>>({
      // Status refresh respects update checks; explicit updates use the resolver below.
      resolveMaintenance: (options) =>
        host.settings.get.pipe(
          Effect.orDie,
          Effect.flatMap((settings) =>
            settings.enableProviderUpdateChecks
              ? resolveMaintenance(options)
              : resolveInstallation(options),
          ),
        ),
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        makePendingMuseProvider(settings.provider).pipe(Effect.map(stampIdentity)),
      checkUsageLimits,
      checkProvider: checkMuseProviderStatus(effectiveConfig, processEnvironment, cwd).pipe(
        Effect.map((snapshot) => stampIdentity({ ...snapshot, setup })),
        Effect.flatMap(withLatestUsage),
        Effect.flatMap(verifyAccount),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      ),
      awaitEnrichmentOnRefresh: true,
      enrichSnapshot: ({ settings, snapshot: currentSnapshot, publishSnapshot }) =>
        resolveMaintenance().pipe(
          Effect.flatMap((maintenanceCapabilities) =>
            enrichMuseSnapshot({
              snapshot: currentSnapshot,
              maintenanceCapabilities,
              enableProviderUpdateChecks: settings.enableProviderUpdateChecks,
              environment: processEnvironment,
            }),
          ),
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
          Effect.flatMap(publishSnapshot),
        ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to build Muse Code snapshot.",
            cause,
          }),
      ),
    );
    const modelCatalog = snapshot.getSnapshot.pipe(Effect.map((current) => current.models));
    const orchestrationAdapter = yield* makeLazyProviderAdapter({
      instanceId,
      driver: DRIVER_KIND,
      getCapabilities: () => Effect.succeed(MuseProviderCapabilities),
      planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
      loadModule: () => import("./adapter.ts"),
      create: ({ makeMuseAdapter }) =>
        makeMuseAdapter({
          instanceId,
          settings: effectiveConfig,
          environment: processEnvironment,
          modelCatalog,
          ...(eventLoggers.native ? { nativeEventLogger: eventLoggers.native } : {}),
          continuationRequests,
          onUsageLimits: (report) =>
            usagePermit.withPermits(1)(
              Effect.gen(function* () {
                const previous = yield* Ref.get(latestUsage);
                if (previous && Date.parse(report.checkedAt) < Date.parse(previous.checkedAt))
                  return;
                yield* Ref.set(latestUsage, report);
                yield* snapshot.applyUsageLimits({ ...report, complete: true });
              }),
            ),
        }),
    });
    const textGeneration = yield* makeLazyProviderTextGeneration({
      driver: DRIVER_KIND,
      load: Effect.promise(() => import("./textGeneration.ts")).pipe(
        Effect.flatMap(({ makeMuseTextGeneration }) =>
          makeMuseTextGeneration(effectiveConfig, {
            environment: processEnvironment,
            modelCatalog,
          }),
        ),
      ),
    });
    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot: { ...snapshot, resolveMaintenance, refreshUsage: () => Effect.void },
      orchestrationAdapter,
      textGeneration,
    } satisfies ProviderInstance;
  }),
};
