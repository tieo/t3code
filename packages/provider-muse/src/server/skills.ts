import type { ServerProviderSkill } from "@t3tools/contracts";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as ChildProcess from "effect/process/ChildProcess";
import * as Schema from "effect/Schema";

import {
  DEFAULT_TIMEOUT_MS,
  resolveProviderProbeTimeoutMs,
  spawnAndCollect,
} from "@t3tools/provider-core/server/snapshotProbe";

const MuseSkillsList = Schema.Struct({
  skills: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      display_name: Schema.optionalKey(Schema.String),
      description: Schema.optionalKey(Schema.String),
      short_description: Schema.optionalKey(Schema.NullOr(Schema.String)),
      scope: Schema.optionalKey(Schema.String),
      path: Schema.optionalKey(Schema.String),
      activation: Schema.optionalKey(Schema.String),
    }),
  ),
});

const decodeMuseSkillsList = Schema.decodeUnknownOption(MuseSkillsList);

/** The harness's own enumeration (user, project, built-in, plugin), so the catalog sees what sessions load. */
export const parseMuseSkillsList = (output: string): ReadonlyArray<ServerProviderSkill> => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    return [];
  }
  const decoded = decodeMuseSkillsList(parsed);
  if (Option.isNone(decoded)) return [];
  const skillsByName = new Map<string, ServerProviderSkill>();
  for (const skill of decoded.value.skills) {
    const name = skill.name.trim();
    if (!name || skillsByName.has(name)) continue;
    const description = skill.description?.trim();
    const shortDescription = skill.short_description?.trim();
    const displayName = skill.display_name?.trim();
    const path = skill.path?.trim();
    if (!path) continue;
    skillsByName.set(name, {
      name,
      ...(description ? { description } : {}),
      path,
      ...(skill.scope?.trim() ? { scope: skill.scope.trim() } : {}),
      enabled: skill.activation !== "off",
      ...(displayName && displayName !== name ? { displayName } : {}),
      ...(shortDescription ? { shortDescription } : {}),
      ...(skill.activation === "user-invocable-only" ? { userInvocationOnly: true } : {}),
    });
  }
  return [...skillsByName.values()];
};

export const discoverMuseSkills = Effect.fn("discoverMuseSkills")(function* (
  binaryPath: string,
  environment: NodeJS.ProcessEnv,
  cwd?: string,
) {
  const result = yield* Effect.gen(function* () {
    const args = [
      "skills",
      "list",
      "--json",
      ...(cwd ? ["--workspace", cwd, "--trust-workspace"] : []),
    ];
    const spawnCommand = yield* resolveSpawnCommand(binaryPath, args, { env: environment });
    return yield* spawnAndCollect(
      binaryPath,
      ChildProcess.make(spawnCommand.command, [...spawnCommand.args], {
        env: environment,
        shell: spawnCommand.shell,
        ...(cwd ? { cwd } : {}),
      }),
    );
  }).pipe(
    Effect.timeoutOption(resolveProviderProbeTimeoutMs("muse", DEFAULT_TIMEOUT_MS, environment)),
    Effect.result,
  );
  if (Result.isFailure(result) || Option.isNone(result.success)) return [];
  const { code, stdout } = result.success.value;
  return code === 0 ? parseMuseSkillsList(stdout) : [];
});
