import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import {
  enrichProviderSnapshotWithVersionAdvisory,
  makeManualOnlyProviderMaintenanceCapabilities,
  makeProviderMaintenanceCapabilities,
  type ProviderMaintenanceCapabilities,
  type ProviderMaintenanceCapabilitiesResolver,
  resolveMiseProviderMaintenance,
} from "@t3tools/provider-core/server/maintenanceResolver";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import { parseGenericCliVersion } from "@t3tools/provider-core/server/snapshotProbe";

const DRIVER = ProviderDriverKind.make("muse");
const MUSE_CHANNELS = new Set(["muse-stable", "muse-canary"]);
const ChannelManifest = Schema.Struct({
  version: Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+-R\d+(?:\.\d+)?$/)),
});

export function parseMuseVersion(output: string): string | null {
  return output.match(/\b\d+\.\d+\.\d+-R\d+(?:\.\d+)?\b/)?.[0] ?? parseGenericCliVersion(output);
}

function comparableMuseVersion(version: string): string {
  return version.replace(/-R(\d+)(?:\.(\d+))?$/, "-release.$1.$2").replace(/\.$/, ".0");
}

const MUSE_REVISION = /-R\d+(?:\.\d+)?$/;

export const compareMuseVersions = (current: string, latest: string) =>
  MUSE_REVISION.test(current) === MUSE_REVISION.test(latest)
    ? compareSemverVersions(comparableMuseVersion(current), comparableMuseVersion(latest))
    : compareSemverVersions(current.replace(MUSE_REVISION, ""), latest.replace(MUSE_REVISION, ""));

/**
 * Mise upgrades a binary it installed. Otherwise only the official launcher owns
 * an update channel; a standalone binary cannot update itself.
 */
export const museMaintenance: ProviderMaintenanceCapabilitiesResolver = {
  resolve: Effect.fn("MuseMaintenance.resolve")(function* (context) {
    const manual = {
      ...makeManualOnlyProviderMaintenanceCapabilities({ provider: DRIVER, packageName: null }),
      compareVersions: compareMuseVersions,
    };
    if (!context) return manual;
    const mise = yield* resolveMiseProviderMaintenance(
      { provider: DRIVER, packageName: null },
      { tool: "muse" },
      context,
    );
    if (mise) return { ...mise, compareVersions: compareMuseVersions };
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const windows = context.platform === "win32";
    const ownedLauncher = yield* Effect.gen(function* () {
      const readSmall = (file: string) =>
        fs
          .stat(file)
          .pipe(
            Effect.flatMap((stat) =>
              Number(stat.size) > 128 * 1_024 ? Effect.succeed("") : fs.readFileString(file),
            ),
          );
      const command = yield* readSmall(context.realCommandPath);
      if (windows && !command.includes('"%~dp0.muse-launcher.ps1" %*')) return null;
      const launcher = windows
        ? path.join(path.dirname(context.realCommandPath), ".muse-launcher.ps1")
        : context.realCommandPath;
      const source = windows ? yield* readSmall(launcher) : command;
      return source.includes(windows ? "muse-code/launcher-ps-" : "muse-code/launcher-") &&
        source.includes("MUSE_SYNC_UPDATE")
        ? launcher
        : null;
    }).pipe(Effect.orElseSucceed(() => null));
    if (ownedLauncher === null) return manual;
    // The launcher has no `update` subcommand. Its documented launch environment
    // forces a synchronous refresh of this executable's own installation.
    const updateEnv = {
      ...(context.env.MUSE_CHANNEL ? { MUSE_CHANNEL: context.env.MUSE_CHANNEL } : {}),
      MUSE_NO_AUTO_UPDATE: "0",
      MUSE_SYNC_UPDATE: "1",
      MUSE_UPDATE_INTERVAL_SECONDS: "0",
    };
    return {
      ...makeProviderMaintenanceCapabilities({
        provider: DRIVER,
        packageName: null,
        updateExecutable: context.resolvedCommandPath,
        updateArgs: ["--version"],
        updateCommand: windows
          ? [
              ...Object.entries(updateEnv).map(
                ([key, value]) => `$env:${key} = ${powershellQuote(value)}`,
              ),
              `& ${powershellQuote(context.resolvedCommandPath)} --version`,
            ].join("; ")
          : [
              ...Object.entries(updateEnv).map(([key, value]) => `${key}=${shellQuote(value)}`),
              shellQuote(context.resolvedCommandPath),
              "--version",
            ].join(" "),
        updateLockKey: `muse:${ownedLauncher}`,
        platform: context.platform,
        env: { ...context.env, ...updateEnv },
      }),
      compareVersions: compareMuseVersions,
    };
  }),
};

function shellQuote(word: string) {
  return /^[\w./:@=-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
}

const powershellQuote = (word: string) => `'${word.replace(/['\u2018-\u201b]/g, "$&$&")}'`;

export const latestMuseVersion = Effect.fn("latestMuseVersion")(function* (
  environment: NodeJS.ProcessEnv,
  options?: { readonly fresh?: boolean },
) {
  const channel = environment.MUSE_CHANNEL || "muse-stable";
  if (!MUSE_CHANNELS.has(channel)) return null;
  const channelUrl = `https://api.meta.ai/muse-code/channels/${channel}`;
  const client = yield* HttpClient.HttpClient;
  const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
  return yield* latestVersions.cached(
    `muse:${channelUrl}`,
    client.execute(HttpClientRequest.get(channelUrl)).pipe(
      Effect.flatMap((response) =>
        response.status >= 200 && response.status < 300
          ? response.json.pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(ChannelManifest)),
              Effect.map((manifest) => parseMuseVersion(manifest.version)),
            )
          : Effect.succeed(null),
      ),
      Effect.timeout(4_000),
      Effect.orElseSucceed(() => null),
    ),
    { ...options, fallbackToStale: options?.fresh !== true },
  );
});

export const enrichMuseSnapshot = Effect.fn("enrichMuseSnapshot")(function* (input: {
  readonly snapshot: ServerProvider;
  readonly maintenanceCapabilities: ProviderMaintenanceCapabilities;
  readonly enableProviderUpdateChecks: boolean;
  readonly environment: NodeJS.ProcessEnv;
}) {
  const { snapshot } = input;
  const options = { enableProviderUpdateChecks: input.enableProviderUpdateChecks };
  // Mise names the version it would install, so its answer alone counts.
  if (input.maintenanceCapabilities.lookupLatestVersion) {
    return yield* enrichProviderSnapshotWithVersionAdvisory(
      snapshot,
      input.maintenanceCapabilities,
      options,
    );
  }
  const latestVersion =
    input.enableProviderUpdateChecks && snapshot.enabled && snapshot.installed && snapshot.version
      ? yield* latestMuseVersion(input.environment)
      : null;
  return yield* enrichProviderSnapshotWithVersionAdvisory(
    snapshot,
    { ...input.maintenanceCapabilities, latestVersion },
    options,
  );
});
