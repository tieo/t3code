import * as Effect from "effect/Effect";

import type { DeviceHostReady } from "./DeviceHost.ts";

/**
 * Each emulator runs in its own `t3-emulator-<avd>-<port>.scope`, outside the hub's cgroup. The hub only spawns
 * `$ANDROID_HOME/emulator/emulator`, so its ANDROID_HOME holds just that launcher, which restores the real SDK
 * and execs `systemd-run --user --scope`: the PID the hub watches stays the emulator's.
 */
export type EmulatorUnits =
  | {
      readonly kind: "own";
      /** Names the thread in the description of the next unit of this AVD. */
      readonly recordOwner: (avd: string, threadId: string | undefined) => Effect.Effect<void>;
      /** Stops the unit of an emulator serial, which also ends any process it left behind. */
      readonly stop: (serial: string) => Effect.Effect<void>;
    }
  | { readonly kind: "shared"; readonly reason: string };

/** Environment for the hub: the launcher directory, the real SDK, and where owners are recorded. */
export const emulatorUnitHubEnvironment = (options: {
  readonly launcherSdk: string;
  readonly sdk: string;
  readonly ownersDir: string;
}) => ({
  ANDROID_HOME: options.launcherSdk,
  ANDROID_SDK_ROOT: options.sdk,
  T3_ANDROID_HOME: options.sdk,
  T3_EMULATOR_OWNERS: options.ownersDir,
});

export const EMULATOR_UNIT_PROBE = {
  command: "systemd-run",
  args: ["--user", "--scope", "--quiet", "--collect", "true"],
} as const;

export const emulatorUnitsUnavailable = (cause: string) =>
  `Emulators started here share the memory limits of the device host's login or server process and stop with it, because each could not get a systemd unit of its own: ${cause}.`;

export const emulatorUnitProbeFailed = (detail: string) =>
  emulatorUnitsUnavailable(`systemd-run --user --scope failed (${detail || "no output"})`);

export const emulatorUnitStopArgs = (serial: string) => {
  const port = /^emulator-(\d+)$/.exec(serial)?.[1];
  return port === undefined ? undefined : ["--user", "stop", `t3-emulator-*-${port}.scope`];
};

const RECORD_OWNER = `const [dir, avd, thread] = process.argv.slice(1);
const fs = require('node:fs');
const path = require('node:path');
if (path.basename(avd) !== avd || avd === '..') process.exit(2);
const file = path.join(dir, avd);
if (thread) fs.writeFileSync(file, thread, { mode: 0o600 });
else fs.rmSync(file, { force: true });`;

/** Unit operations through a host's command runner, which must reach the user's systemd manager. */
export const makeEmulatorUnits = (options: {
  readonly run: DeviceHostReady["run"];
  readonly nodePath: string;
  readonly ownersDir: string;
}): EmulatorUnits => ({
  kind: "own",
  recordOwner: (avd, threadId) =>
    options
      .run(options.nodePath, ["-e", RECORD_OWNER, options.ownersDir, avd, threadId ?? ""])
      .pipe(
        Effect.flatMap((result) =>
          result.code === 0
            ? Effect.void
            : Effect.logWarning("Could not record the thread of an emulator unit", {
                avd,
                code: result.code,
                stderr: result.stderr.slice(-500),
              }),
        ),
      ),
  stop: (serial) => {
    const args = emulatorUnitStopArgs(serial);
    if (args === undefined) return Effect.void;
    return options.run("systemctl", args).pipe(
      Effect.flatMap((result) =>
        result.code === 0
          ? Effect.void
          : Effect.logWarning("Could not stop the unit of an emulator", {
              serial,
              code: result.code,
              stderr: result.stderr.slice(-500),
            }),
      ),
    );
  },
});

// sh is needed for exec: the hub watches the PID it spawned, which must become the emulator.
export const EMULATOR_UNIT_LAUNCHER = `#!/bin/sh
ANDROID_HOME=$T3_ANDROID_HOME
export ANDROID_HOME
unset T3_ANDROID_HOME
avd=
port=
previous=
for arg do
  case $previous in
    -avd) avd=$arg ;;
    -port) port=$arg ;;
  esac
  previous=$arg
done
owner=
if [ -n "$avd" ] && [ -r "$T3_EMULATOR_OWNERS/$avd" ]; then
  owner=$(tr -cd 'A-Za-z0-9._:-' < "$T3_EMULATOR_OWNERS/$avd")
fi
unset T3_EMULATOR_OWNERS
name=$(printf %s "$avd" | tr -c 'A-Za-z0-9._-' _)
exec systemd-run --user --scope --quiet --collect \\
  --unit="t3-emulator-$name-$port" \\
  --description="T3 emulator $avd (emulator-$port)\${owner:+ for thread $owner}" \\
  -- "$ANDROID_HOME/emulator/emulator" "$@"
`;
