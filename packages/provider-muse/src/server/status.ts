import * as NodeOS from "node:os";
import { ServerProviderModel, type ServerProviderSkill } from "@t3tools/contracts/server";
import { MuseSettings } from "../settings.ts";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as ChildProcess from "effect/process/ChildProcess";

import { createMuseSdkHost, makeMuseEnvironment } from "./sdk.ts";
import { parseMuseVersion } from "./maintenance.ts";
import {
  discoverMuseModels,
  museModelCapabilities,
  resolveMuseProbeTimeoutMs,
  resolveMuseStartupTimeoutMs,
} from "./modelCatalog.ts";
import {
  buildServerProvider,
  COMPACT_SLASH_COMMAND,
  DEFAULT_TIMEOUT_MS,
  isCommandMissingCause,
  parseCliVersionResult,
  providerModelsFromSettings,
  providerProbeEnvironment,
  spawnAndCollect,
  type ProviderProbeResult,
} from "@t3tools/provider-core/server/snapshotProbe";

const MUSE_PRESENTATION = {
  displayName: "Muse Code",
  showInteractionModeToggle: false,
  reportsContextWindow: true,
  // Muse has no accept-edits mode.
  supportedRuntimeModes: ["approval-required", "auto", "full-access"],
} as const;

const FALLBACK_CAPABILITIES = museModelCapabilities();

/**
 * `muse skills list --json` entries mapped to catalog skills. Paths arrive
 * `$HOME`-relative or as the literal `built-in`; both are made absolute or
 * virtual so the catalog contract (non-empty path) holds.
 */
export function museSkillsFromListJson(
  text: string,
  homeDir: string,
): ReadonlyArray<ServerProviderSkill> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  const entries = Array.isArray(parsed)
    ? parsed
    : Array.isArray((parsed as { skills?: unknown })?.skills)
      ? (parsed as { skills: unknown[] }).skills
      : [];
  const skills: Array<ServerProviderSkill> = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const name = typeof record.name === "string" ? record.name.trim() : "";
    const id = typeof record.id === "string" ? record.id.trim() : "";
    if (!name && !id) continue;
    const skillName = name || id;
    const rawPath = typeof record.path === "string" ? record.path.trim() : "";
    const path =
      rawPath && rawPath !== "built-in"
        ? rawPath.startsWith("$HOME/")
          ? `${homeDir}/${rawPath.slice("$HOME/".length)}`
          : rawPath
        : `skill://${id || skillName}`;
    const description =
      typeof record.description === "string" && record.description.trim()
        ? record.description.trim()
        : undefined;
    const scope =
      record.scope === "bundled"
        ? "built-in"
        : typeof record.scope === "string" && record.scope.trim()
          ? record.scope.trim()
          : undefined;
    const activation = typeof record.activation === "string" ? record.activation : undefined;
    const displayName =
      typeof record.display_name === "string" && record.display_name.trim()
        ? record.display_name.trim()
        : undefined;
    skills.push({
      name: skillName,
      path,
      enabled: activation !== "off",
      ...(description ? { description, shortDescription: description } : {}),
      ...(scope ? { scope } : {}),
      ...(displayName && displayName !== skillName ? { displayName } : {}),
      ...(activation === "user-invocable-only" ? { userInvocationOnly: true } : {}),
    });
  }
  return skills.toSorted((left, right) => left.name.localeCompare(right.name));
}

export const makePendingMuseProvider = Effect.fn("makePendingMuseProvider")(function* (
  settings: MuseSettings,
) {
  return buildServerProvider({
    presentation: MUSE_PRESENTATION,
    enabled: settings.enabled,
    checkedAt: DateTime.formatIso(yield* DateTime.now),
    models: providerModelsFromSettings([], settings.customModels, FALLBACK_CAPABILITIES),
    slashCommands: settings.enabled ? [COMPACT_SLASH_COMMAND] : [],
    probe: {
      installed: false,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: settings.enabled
        ? "Checking Muse Code CLI availability..."
        : "Muse Code is disabled in T3 Code settings.",
    },
  });
});

export const checkMuseProviderStatus = Effect.fn("checkMuseProviderStatus")(function* (
  settings: MuseSettings,
  environment?: NodeJS.ProcessEnv,
  cwd?: string,
  createHost: typeof createMuseSdkHost = createMuseSdkHost,
) {
  if (!settings.enabled) return yield* makePendingMuseProvider(settings);
  const platform = yield* HostProcess.Platform;
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const museEnvironment = providerProbeEnvironment(environment ?? makeMuseEnvironment());
  const snapshot = (
    probe: ProviderProbeResult,
    models: ReadonlyArray<ServerProviderModel> = [],
    skills: ReadonlyArray<ServerProviderSkill> = [],
  ) =>
    buildServerProvider({
      presentation: MUSE_PRESENTATION,
      enabled: true,
      checkedAt,
      models: providerModelsFromSettings(models, settings.customModels, FALLBACK_CAPABILITIES),
      skills,
      slashCommands: [COMPACT_SLASH_COMMAND],
      probe,
    });
  const versionResult = yield* Effect.gen(function* () {
    const spawnCommand = yield* resolveSpawnCommand(settings.binaryPath, ["--version"], {
      env: museEnvironment,
    });
    return yield* spawnAndCollect(
      settings.binaryPath,
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        env: museEnvironment,
        shell: spawnCommand.shell,
        ...(cwd ? { cwd } : {}),
      }),
    );
  }).pipe(
    Effect.timeoutOption(resolveMuseProbeTimeoutMs(DEFAULT_TIMEOUT_MS, platform, museEnvironment)),
    Effect.result,
  );

  if (Result.isFailure(versionResult)) {
    const missing = isCommandMissingCause(versionResult.failure);
    return snapshot({
      installed: !missing,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message: missing
        ? "Muse Code CLI (`muse`) was not found. Install Muse Code and run `muse login` on this T3 server host."
        : "Could not start Muse Code CLI. Check Settings → Providers → Muse Code → Command.",
    });
  }
  if (Option.isNone(versionResult.success)) {
    return snapshot({
      installed: true,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message: "Muse Code CLI version check timed out.",
    });
  }
  const versionOutput = versionResult.success.value;
  const version = parseCliVersionResult(versionOutput, parseMuseVersion);
  if (versionOutput.code !== 0) {
    return snapshot({
      installed: true,
      version,
      status: "error",
      auth: { status: "unknown" },
      // T3 runs Muse with MUSE_NO_AUTO_UPDATE=1, so a launcher whose runtime was never fetched
      // (common after a mise upgrade) refuses to install it; a manual run completes setup.
      message: versionOutput.stderr.includes("installed binary is missing")
        ? "Muse Code has not finished installing. Run `muse --version` on this T3 server host, then refresh its status."
        : "Muse Code CLI is installed but failed to run.",
    });
  }

  const catalog = yield* discoverMuseModels(settings, museEnvironment, cwd, createHost).pipe(
    Effect.scoped,
    // Startup shares the override, so the catalog keeps its 4 seconds on top of it.
    Effect.timeoutOption(resolveMuseStartupTimeoutMs(platform, museEnvironment) + 4_000),
    Effect.result,
  );
  if (Result.isFailure(catalog) || Option.isNone(catalog.success)) {
    return snapshot({
      installed: true,
      version,
      status: "error",
      auth: { status: "unknown" },
      message:
        "Muse Code SDK could not read the model catalog. Check your Muse installation and run `muse login` on this T3 server host.",
    });
  }
  const models = catalog.success.value;
  const skillsResult = yield* Effect.gen(function* () {
    const spawnCommand = yield* resolveSpawnCommand(
      settings.binaryPath,
      ["skills", "list", "--json"],
      {
        env: museEnvironment,
      },
    );
    return yield* spawnAndCollect(
      settings.binaryPath,
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        env: museEnvironment,
        shell: spawnCommand.shell,
        ...(cwd ? { cwd } : {}),
      }),
    );
  }).pipe(
    Effect.timeoutOption(resolveMuseProbeTimeoutMs(DEFAULT_TIMEOUT_MS, platform, museEnvironment)),
    Effect.result,
  );
  const skills =
    Result.isSuccess(skillsResult) &&
    Option.isSome(skillsResult.success) &&
    skillsResult.success.value.code === 0
      ? museSkillsFromListJson(
          skillsResult.success.value.stdout,
          museEnvironment.HOME?.trim() || NodeOS.homedir(),
        )
      : [];
  // MSP has no auth signal and serves cached models while logged out; failures surface on first turn.
  return snapshot(
    {
      installed: true,
      version,
      // @muse-code/sdk 1.4.6 exposes no account identity, so no email either.
      auth: { status: "unknown", emailUnavailable: "Muse Code reports no signed-in account." },
      ...(models.length > 0
        ? { status: "ready" }
        : {
            status: "warning",
            message:
              "Muse Code returned no models. Run `muse login` on this T3 server host and refresh its status.",
          }),
    },
    models,
    skills,
  );
});
