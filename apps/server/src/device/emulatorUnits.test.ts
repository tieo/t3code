import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { makeEmulatorUnits, type OwnedEmulatorUnit } from "./emulatorUnits.ts";

const UNIT = "t3-emulator-Pixel_9-5556.scope";

const showStdout = (
  overrides: {
    invocationId?: string;
    description?: string;
    activeState?: string;
  } = {},
) =>
  [
    `InvocationID=${overrides.invocationId ?? "invocation-1"}`,
    `Description=${overrides.description ?? "T3 emulator Pixel 9 (emulator-5556) for thread thread-1"}`,
    `ActiveState=${overrides.activeState ?? "active"}`,
  ].join("\n") + "\n";

const observed: OwnedEmulatorUnit = {
  unit: UNIT,
  serial: "emulator-5556",
  threadId: "thread-1",
  invocationId: "invocation-1",
};

/** A host runner answering systemctl from the given script and recording every call. */
const fakeUnits = (
  handler: (
    command: string,
    args: ReadonlyArray<string>,
  ) => {
    stdout: string;
    stderr: string;
    code: number;
  },
) => {
  const calls: Array<{ command: string; args: ReadonlyArray<string> }> = [];
  const units = makeEmulatorUnits({
    nodePath: "node",
    ownersDir: "/owners",
    run: (command, args) => {
      calls.push({ command, args });
      return Effect.succeed(handler(command, args));
    },
  });
  if (units.kind !== "own") throw new Error("expected own emulator units");
  return { units, calls };
};

const listing = (stdout: string) => (command: string, args: ReadonlyArray<string>) =>
  command === "systemctl" && args.includes("list-units")
    ? { stdout, stderr: "", code: 0 }
    : command === "systemctl" && args.includes("show")
      ? { stdout: showStdout(), stderr: "", code: 0 }
      : { stdout: "", stderr: "", code: 0 };

describe("emulator ownership listing", () => {
  it.effect("reads the exact scope, serial and thread of an active unit", () =>
    Effect.gen(function* () {
      const { units } = fakeUnits(listing(`${UNIT} loaded active running T3 emulator\n`));
      expect(yield* units.listOwned()).toEqual({ status: "ok", units: [observed] });
    }),
  );

  it.effect("reads a unit with no recorded thread", () =>
    Effect.gen(function* () {
      const { units } = fakeUnits((command, args) =>
        command === "systemctl" && args.includes("list-units")
          ? { stdout: `${UNIT}\n`, stderr: "", code: 0 }
          : {
              stdout: showStdout({ description: "T3 emulator Pixel 9 (emulator-5556)" }),
              stderr: "",
              code: 0,
            },
      );
      expect(yield* units.listOwned()).toEqual({
        status: "ok",
        units: [{ ...observed, threadId: undefined }],
      });
    }),
  );

  it.effect("returns an empty listing when the host has no emulator scopes", () =>
    Effect.gen(function* () {
      const { units } = fakeUnits(listing(""));
      expect(yield* units.listOwned()).toEqual({ status: "ok", units: [] });
    }),
  );

  it.effect("ignores units that are not T3 emulator scopes", () =>
    Effect.gen(function* () {
      const { units, calls } = fakeUnits(
        listing(`other-5556.scope loaded active\n${UNIT} loaded active\n`),
      );
      expect(yield* units.listOwned()).toEqual({ status: "ok", units: [observed] });
      expect(
        calls.some((call) => call.args.includes("show") && call.args.includes("other-5556.scope")),
      ).toBe(false);
    }),
  );

  it.effect("reports unavailable, never empty, when the host cannot be read", () =>
    Effect.gen(function* () {
      const { units } = fakeUnits(() => ({ stdout: "", stderr: "host unreachable", code: 1 }));
      const result = yield* units.listOwned();
      expect(result.status).toBe("unavailable");
    }),
  );

  it.effect("reports unavailable when a listed scope has no complete fence", () =>
    Effect.gen(function* () {
      const { units } = fakeUnits((command, args) =>
        command === "systemctl" && args.includes("list-units")
          ? { stdout: `${UNIT}\n`, stderr: "", code: 0 }
          : {
              stdout: "ActiveState=active\nDescription=T3 emulator Pixel 9 (emulator-5556)\n",
              stderr: "",
              code: 0,
            },
      );
      const result = yield* units.listOwned();
      expect(result.status).toBe("unavailable");
    }),
  );
});

describe("exact emulator stop", () => {
  it.effect("stops the exact scope when invocation and thread still match", () =>
    Effect.gen(function* () {
      const { units, calls } = fakeUnits(listing(""));
      expect(yield* units.stopOwned(observed)).toEqual({ status: "stopped", unit: UNIT });
      const stop = calls.find((call) => call.args.includes("stop"));
      expect(stop).toEqual({ command: "systemctl", args: ["--user", "stop", UNIT] });
    }),
  );

  it.effect.each([
    { label: "invocation", stdout: showStdout({ invocationId: "invocation-2" }) },
    {
      label: "thread",
      stdout: showStdout({
        description: "T3 emulator Pixel 9 (emulator-5556) for thread thread-2",
      }),
    },
  ])("refuses to stop when the $label fence differs", ({ stdout }) =>
    Effect.gen(function* () {
      const { units, calls } = fakeUnits((command, args) =>
        command === "systemctl" && args.includes("show")
          ? { stdout, stderr: "", code: 0 }
          : { stdout: "", stderr: "", code: 0 },
      );
      const result = yield* units.stopOwned(observed);
      expect(result).toMatchObject({ status: "refused", unit: UNIT, reason: "changed" });
      expect(calls.some((call) => call.args.includes("stop"))).toBe(false);
    }),
  );

  it.effect("refuses to stop a scope that is gone", () =>
    Effect.gen(function* () {
      const { units, calls } = fakeUnits(() => ({
        stdout: "",
        stderr: `Unit ${UNIT} could not be found.`,
        code: 1,
      }));
      const result = yield* units.stopOwned(observed);
      expect(result).toMatchObject({ status: "refused", unit: UNIT, reason: "gone" });
      expect(calls.some((call) => call.args.includes("stop"))).toBe(false);
    }),
  );

  it.effect("refuses to stop when the scope cannot be proven unchanged", () =>
    Effect.gen(function* () {
      const { units, calls } = fakeUnits(() => ({
        stdout: "",
        stderr: "host unreachable",
        code: 1,
      }));
      const result = yield* units.stopOwned(observed);
      expect(result).toMatchObject({ status: "refused", unit: UNIT, reason: "unavailable" });
      expect(calls.some((call) => call.args.includes("stop"))).toBe(false);
    }),
  );

  it.effect("refuses a unit name that is not an exact emulator scope without asking the host", () =>
    Effect.gen(function* () {
      const { units, calls } = fakeUnits(listing(""));
      const result = yield* units.stopOwned({ ...observed, unit: "other-5556.scope" });
      expect(result.status).toBe("refused");
      expect(calls).toEqual([]);
    }),
  );
});
