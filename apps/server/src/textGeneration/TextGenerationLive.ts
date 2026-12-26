// Text generation with the provider stack it runs on. Layers memoize by reference, so the server,
// the orchestration runtime and command-line entry points that use these constants share one
// instance of each service; a second build of any of them would be a second provider registry.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as OpenCodeRuntime from "@t3tools/provider-opencode/server/OpenCodeRuntime";
import * as OpenCodeServerLedger from "@t3tools/provider-opencode/server/OpenCodeServerLedger";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as AntigravityInstallation from "../provider/AntigravityInstallation.ts";
import * as CodexInstallation from "../provider/CodexInstallation.ts";
import * as CodexManagedTokenBroker from "../provider/CodexManagedTokenBroker.ts";
import * as EventNdjsonLogger from "../provider/EventNdjsonLogger.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistryHydration from "../provider/ProviderInstanceRegistryHydration.ts";
import * as ResetCreditCoordinator from "../provider/resetCreditCoordinator.ts";
import * as VendorCliInstallation from "../provider/VendorCliInstallation.ts";
import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as NativeTelemetryClient from "../resourceTelemetry/NativeTelemetryClient.ts";
import * as ResourceAttribution from "../resourceTelemetry/ResourceAttribution.ts";
import * as ResourceMonitorBinary from "../resourceTelemetry/ResourceMonitorBinary.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlBuiltInDrivers from "../sourceControl/builtInDrivers.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as VcsProjectConfig from "../vcs/VcsProjectConfig.ts";
import * as TextGeneration from "./TextGeneration.ts";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

/** Settings over the database the caller provides: read-write for the server, a copy for a CLI. */
export const layerServerSettings = ServerSettings.layer.pipe(
  Layer.provide(ServerSecretStore.layer),
  Layer.provideMerge(ManagedPolicy.layer),
);

export const layerVcsDriverRegistry = VcsDriverRegistry.layer.pipe(
  Layer.provide(VcsProjectConfig.layer),
);

export const layerSourceControlProviderRegistry = SourceControlProviderRegistry.layer.pipe(
  Layer.provideMerge(SourceControlBuiltInDrivers.layer),
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(layerVcsDriverRegistry),
);

export const layerNativeTelemetry = NativeTelemetryClient.layer.pipe(
  Layer.provide(ResourceMonitorBinary.layer),
);

export const layerDesktopTelemetryReceiver = DesktopTelemetryReceiver.layer.pipe(
  Layer.provideMerge(layerServerSettings),
);

const layerHostPowerMonitor = HostPowerMonitor.layer.pipe(
  Layer.provide(layerDesktopTelemetryReceiver),
);

export const layerBackground = BackgroundPolicy.layer.pipe(
  Layer.provide(layerHostPowerMonitor),
  Layer.provideMerge(layerServerSettings),
);

export const layerPortScanner = PortScanner.layer.pipe(
  Layer.provide(ProcessRunner.layer),
  Layer.provide(layerBackground),
);

export const layerServerEnvironment = ServerEnvironment.layer.pipe(
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(layerServerSettings),
);

// Share rotation state so driver loggers cannot race.
export const layerProviderEventLoggers = Layer.effect(
  ProviderEventLoggers.ProviderEventLoggers,
  Effect.gen(function* () {
    const { providerEventLogPath } = yield* ServerConfig.ServerConfig;
    const attribution = yield* ResourceAttribution.ResourceAttribution;
    const store = yield* EventNdjsonLogger.makeEventNdjsonLogStore(providerEventLogPath, {
      attribution,
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning(error.message, { error }).pipe(
          Effect.annotateLogs({ scope: "provider-observability" }),
          Effect.as(undefined),
        ),
      ),
    );
    if (!store) return ProviderEventLoggers.NoOpProviderEventLoggers;
    yield* Effect.addFinalizer(() => store.close());
    return { native: store.logger("native"), canonical: store.logger("canonical") };
  }),
);

export const layerModelCatalog = ModelManifest.layerModelCatalog.pipe(
  Layer.provideMerge(ModelManifest.layer),
);

export const layerOpenCodeRuntime = OpenCodeRuntime.layer.pipe(
  Layer.provide(
    Layer.unwrap(
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        return OpenCodeServerLedger.layer({ stateDir: config.stateDir });
      }),
    ),
  ),
);

export const layerInstallations = Layer.mergeAll(
  AntigravityInstallation.AntigravityInstallation.layer.pipe(Layer.provide(layerServerSettings)),
  CodexInstallation.CodexInstallation.layer,
  VendorCliInstallation.layer,
);

/** The provider instances, with everything their drivers read that the caller does not own. */
export const layerProviderInstances = ProviderInstanceRegistryHydration.layer.pipe(
  Layer.provide(layerNativeTelemetry),
);

/** Over the provider and source control registries of the caller. */
export const layer = TextGeneration.layer.pipe(Layer.provide(ProviderInstallationGate.layer));

/**
 * Text generation for an entry point without the server: over `ServerConfig` and a database, it
 * builds the provider registry and what its drivers need from the same constants the server uses.
 */
export const layerStandalone = layer.pipe(
  Layer.provideMerge(layerSourceControlProviderRegistry),
  Layer.provideMerge(layerProviderInstances),
  Layer.provideMerge(
    Layer.mergeAll(
      layerProviderEventLoggers,
      ResetCreditCoordinator.layer,
      ProviderLatestVersions.layer,
      McpProviderSessions.layer,
    ),
  ),
  Layer.provideMerge(layerOpenCodeRuntime),
  Layer.provideMerge(CodexManagedTokenBroker.layer),
  Layer.provideMerge(layerServerEnvironment),
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(ProviderInstallationGate.layer),
  Layer.provideMerge(layerPortScanner),
  Layer.provideMerge(layerInstallations),
  Layer.provideMerge(layerBackground),
  Layer.provideMerge(ResourceAttribution.layer),
  Layer.provideMerge(layerModelCatalog),
  Layer.provideMerge(layerServerSettings),
  Layer.provideMerge(Layer.mergeAll(FeatureFlags.layer, VcsProcess.layer)),
  Layer.provideMerge(Layer.mergeAll(FetchHttpClient.layer, NodeCrypto.layer)),
);
