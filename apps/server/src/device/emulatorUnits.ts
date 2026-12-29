import * as Effect from "effect/Effect";

import type { DeviceHostReady } from "./DeviceHost.ts";

/**
 * Each emulator runs in its own `t3-emulator-<avd>-<port>.scope`, outside the hub's cgroup. The hub only spawns
 * `$ANDROID_HOME/emulator/emulator`, so its ANDROID_HOME holds just that launcher, which restores the real SDK
 * and execs `systemd-run --user --scope`: the PID the hub watches stays the emulator's.
 */
/**
 * An emulator scope as observed on its host. `invocationId` fences one incarnation of the
 * unit: a scope that was stopped and recreated under the same name gets a new invocation id.
 */
export interface OwnedEmulatorUnit {
  /** Exact unit name, such as `t3-emulator-Pixel_9-5556.scope`. Never a pattern. */
  readonly unit: string;
  readonly serial: string;
  /** Thread named in the unit description, or undefined when the launcher recorded none. */
  readonly threadId: string | undefined;
  readonly invocationId: string;
}

export type EmulatorOwnershipListing =
  | { readonly status: "ok"; readonly units: ReadonlyArray<OwnedEmulatorUnit> }
  | { readonly status: "unavailable"; readonly detail: string };

export type OwnedEmulatorStopResult =
  | { readonly status: "stopped"; readonly unit: string }
  | {
      readonly status: "refused";
      readonly unit: string;
      readonly reason: "gone" | "changed" | "unavailable";
      readonly detail: string;
    }
  | { readonly status: "failed"; readonly unit: string; readonly detail: string };

export type EmulatorUnits =
  | {
      readonly kind: "own";
      /** Names the thread in the description of the next unit of this AVD. */
      readonly recordOwner: (avd: string, threadId: string | undefined) => Effect.Effect<void>;
      /**
       * Active emulator scopes on this host, each fenced by invocation id. An unavailable
       * listing is never an empty one: the host could not be read, so nothing is known to be unowned.
       */
      readonly listOwned: () => Effect.Effect<EmulatorOwnershipListing>;
      /**
       * Stops a scope only while the host still shows the exact incarnation `observed` carries.
       * A scope that is gone, replaced, or now belongs to another thread is refused, never stopped.
       */
      readonly stopOwned: (observed: OwnedEmulatorUnit) => Effect.Effect<OwnedEmulatorStopResult>;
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

const EMULATOR_UNIT_NAME = /^t3-emulator-(.+)-(\d+)\.scope$/;
const EMULATOR_UNIT_DESCRIPTION =
  /^T3 emulator .+ \(emulator-(\d+)\)(?: for thread ([A-Za-z0-9._:-]+))?$/;

type EmulatorUnitRead =
  | { readonly ok: true; readonly unit: OwnedEmulatorUnit }
  | { readonly ok: false; readonly gone: true }
  | { readonly ok: false; readonly gone: false; readonly detail: string };

/** Parses one `systemctl show` block; anything short of a complete active fence is malformed. */
const parseEmulatorUnitShow = (unit: string, stdout: string): EmulatorUnitRead => {
  const port = EMULATOR_UNIT_NAME.exec(unit)?.[2];
  if (port === undefined)
    return { ok: false, gone: false, detail: `not an emulator unit: ${unit}` };
  const properties = new Map<string, string>();
  for (const line of stdout.split("\n")) {
    const separator = line.indexOf("=");
    if (separator > 0) properties.set(line.slice(0, separator), line.slice(separator + 1));
  }
  const activeState = properties.get("ActiveState");
  if (activeState === undefined) {
    return { ok: false, gone: false, detail: `missing ActiveState for ${unit}` };
  }
  if (activeState !== "active") return { ok: false, gone: true };
  const invocationId = properties.get("InvocationID");
  const description = properties.get("Description");
  if (!invocationId) return { ok: false, gone: false, detail: `missing InvocationID for ${unit}` };
  const parsedDescription =
    description === undefined ? null : EMULATOR_UNIT_DESCRIPTION.exec(description);
  if (parsedDescription === null || parsedDescription[1] !== port) {
    return { ok: false, gone: false, detail: `unexpected Description for ${unit}` };
  }
  return {
    ok: true,
    unit: { unit, serial: `emulator-${port}`, threadId: parsedDescription[2], invocationId },
  };
};

/** Unit operations through a host's command runner, which must reach the user's systemd manager. */
export const makeEmulatorUnits = (options: {
  readonly run: DeviceHostReady["run"];
  readonly nodePath: string;
  readonly ownersDir: string;
}): EmulatorUnits => {
  const readUnit = (unit: string): Effect.Effect<EmulatorUnitRead> =>
    options
      .run("systemctl", [
        "--user",
        "show",
        unit,
        "--property=InvocationID,Description,ActiveState",
        "--no-pager",
      ])
      .pipe(
        Effect.map((result) => {
          if (result.code !== 0) {
            return /could not be found|not loaded/.test(result.stderr)
              ? ({ ok: false, gone: true } as const)
              : ({
                  ok: false,
                  gone: false,
                  detail: result.stderr.trim() || `systemctl show ${unit} exited ${result.code}`,
                } as const);
          }
          return parseEmulatorUnitShow(unit, result.stdout);
        }),
      );
  const listOwned = Effect.fn("EmulatorUnits.listOwned")(function* () {
    const listing = yield* options.run("systemctl", [
      "--user",
      "list-units",
      "t3-emulator-*.scope",
      "--type=scope",
      "--state=active",
      "--plain",
      "--no-legend",
      "--no-pager",
    ]);
    if (listing.code !== 0) {
      return {
        status: "unavailable",
        detail: listing.stderr.trim() || `systemctl list-units exited ${listing.code}`,
      } as const;
    }
    const names = [
      ...new Set(
        listing.stdout
          .split("\n")
          .map((line) => line.trim().split(/\s+/)[0] ?? "")
          .filter((name) => EMULATOR_UNIT_NAME.test(name)),
      ),
    ];
    const units: Array<OwnedEmulatorUnit> = [];
    for (const name of names) {
      const read = yield* readUnit(name);
      if (!read.ok) {
        if (read.gone) continue;
        return { status: "unavailable", detail: read.detail } as const;
      }
      units.push(read.unit);
    }
    return { status: "ok", units } as const;
  });
  const stopOwned = Effect.fn("EmulatorUnits.stopOwned")(function* (observed: OwnedEmulatorUnit) {
    if (!EMULATOR_UNIT_NAME.test(observed.unit)) {
      return {
        status: "refused",
        unit: observed.unit,
        reason: "changed",
        detail: "not an emulator unit",
      } as const;
    }
    const read = yield* readUnit(observed.unit);
    if (!read.ok) {
      return read.gone
        ? ({
            status: "refused",
            unit: observed.unit,
            reason: "gone",
            detail: "unit is not active",
          } as const)
        : ({
            status: "refused",
            unit: observed.unit,
            reason: "unavailable",
            detail: read.detail,
          } as const);
    }
    const current = read.unit;
    if (
      current.invocationId !== observed.invocationId ||
      current.threadId !== observed.threadId ||
      current.serial !== observed.serial
    ) {
      return {
        status: "refused",
        unit: observed.unit,
        reason: "changed",
        detail: `scope incarnation differs (invocation ${current.invocationId}, thread ${current.threadId ?? "none"})`,
      } as const;
    }
    const stopped = yield* options.run("systemctl", ["--user", "stop", observed.unit]);
    return stopped.code === 0
      ? ({ status: "stopped", unit: observed.unit } as const)
      : ({
          status: "failed",
          unit: observed.unit,
          detail: stopped.stderr.trim() || `systemctl stop exited ${stopped.code}`,
        } as const);
  });
  return {
    kind: "own",
    listOwned,
    stopOwned,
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
  };
};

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
