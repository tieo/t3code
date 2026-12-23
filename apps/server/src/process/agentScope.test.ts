// oxlint-disable effecttsgo/node-builtin-import -- fake systemd binaries live in a temp dir.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";
import { makeCodexAppServerSpawnCommand } from "../orchestration-v2/Adapters/CodexAdapter.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProviderProcesses from "./providerProcesses.ts";
import {
  agentScopeMemoryLimits,
  HANDOVER_FILE,
  make,
  ownedAgentSlice,
  parseProcStat,
  planHandover,
} from "./agentScope.ts";

const GiB = 1024 ** 3;

interface FakeUnit {
  activeState: string;
  result: string;
  oomPolicy?: string;
  controlGroup?: string;
  disappearsOnStop?: true;
}

const withFakeSystemd = <A, E>(
  body: (input: {
    readonly scope: Effect.Success<typeof make>;
    readonly units: Map<string, FakeUnit>;
    readonly calls: ReadonlyArray<ReadonlyArray<string>>;
    readonly failingVerbs: Set<string>;
    readonly stateDir: string;
    readonly cgroupRoot: string;
    readonly memory: { total: number; swapKb: number };
  }) => Effect.Effect<A, E>,
  // A user manager older than systemd 253 rejects OOMPolicy on scopes.
  {
    oomPolicy = true,
    leftovers = false,
    liveOwner = false,
    stopFails = false,
    onCall,
    prepare,
  }: {
    readonly oomPolicy?: boolean;
    readonly leftovers?: boolean;
    readonly liveOwner?: boolean;
    readonly stopFails?: boolean;
    readonly noBinSh?: boolean;
    readonly noScopes?: boolean;
    readonly relativePath?: boolean;
    readonly onCall?: (args: ReadonlyArray<string>) => void;
    readonly prepare?: (input: {
      readonly units: Map<string, FakeUnit>;
      readonly cgroupRoot: string;
      readonly stateDir: string;
    }) => void;
  } = {},
) =>
  Effect.gen(function* () {
    const bin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-agent-scope-"));
    for (const name of ["systemd-run", "systemctl", "agent"]) {
      NodeFS.writeFileSync(NodePath.join(bin, name), "", { mode: 0o755 });
    }
    const cgroupRoot = NodePath.join(bin, "cgroup");
    const units = new Map<string, FakeUnit>();
    const calls: Array<ReadonlyArray<string>> = [];
    const failingVerbs = new Set<string>();
    const memory = { total: 16 * GiB, swapKb: 2 * 1024 ** 2 };
    const output = (stdout: string, code = 0): ProcessRunner.ProcessRunOutput => ({
      stdout,
      stderr: "",
      code: ChildProcessSpawner.ExitCode(code),
      timedOut: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutInvalidUtf8: false,
      stderrInvalidUtf8: false,
    });
    const runner = ProcessRunner.ProcessRunner.of({
      run: ({ args }) =>
        Effect.sync(() => {
          calls.push(args);
          onCall?.(args);
          if (!oomPolicy && args.some((arg) => arg.startsWith("--property=OOMPolicy="))) {
            return output("", 1);
          }
          const [, verb, unit = ""] = args;
          if (failingVerbs.has(verb!)) return output("", 1);
          if (stopFails && verb === "stop") {
            const stoppedUnit = args.at(-1)!;
            if (units.get(stoppedUnit)?.disappearsOnStop) units.delete(stoppedUnit);
            return {
              ...output(""),
              stderr: `Failed to stop ${args.at(-1)}: Unit not loaded.`,
              code: ChildProcessSpawner.ExitCode(5),
            };
          }
          if (verb === "reset-failed") units.delete(unit);
          if (verb !== "show") return output("");
          const state = units.get(unit);
          return output(
            state === undefined
              ? "LoadState=not-found\nActiveState=inactive\nResult=success\n"
              : `LoadState=loaded\nActiveState=${state.activeState}\nResult=${state.result}\n` +
                  `OOMPolicy=${state.oomPolicy ?? ""}\nControlGroup=${state.controlGroup ?? ""}\n`,
          );
        }),
    });
    const fileSystem = yield* FileSystem.FileSystem;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    if (leftovers) {
      units.set(ownedAgentSlice(stateDir), { activeState: "active", result: "success" });
    }
    prepare?.({ units, cgroupRoot, stateDir });
    const scope = yield* make.pipe(
      Effect.provideService(ProviderProcesses.ProviderProcesses, { hasOtherLiveOwner: liveOwner }),
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.TotalMemoryBytes, () => memory.total),
      Effect.provideService(HostProcess.Environment, {
        PATH: bin,
        XDG_RUNTIME_DIR: "/run/user/1",
      }),
      Effect.provideService(FileSystem.FileSystem, {
        ...fileSystem,
        readFileString: (path, encoding) =>
          path === "/proc/meminfo"
            ? Effect.sync(() => `MemTotal:       16384 kB\nSwapTotal:      ${memory.swapKb} kB\n`)
            : fileSystem.readFileString(path.replace("/sys/fs/cgroup", cgroupRoot), encoding),
        readDirectory: (path, options) =>
          fileSystem.readDirectory(path.replace("/sys/fs/cgroup", cgroupRoot), options),
        writeFileString: (path, data, options) =>
          fileSystem.writeFileString(path.replace("/sys/fs/cgroup", cgroupRoot), data, options),
      }),
    );
    return yield* body({ scope, units, calls, failingVerbs, stateDir, cgroupRoot, memory }).pipe(
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(bin, { recursive: true, force: true }))),
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-scope-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  );

const unitOf = (launch: Pick<ChildProcess.StandardCommand, "args">) =>
  launch.args
    .map(String)
    .find((arg) => arg.startsWith("--unit="))
    ?.slice("--unit=".length) ?? "";

const sliceOf = (launch: { readonly args: ReadonlyArray<string> }) =>
  launch.args.find((arg) => arg.startsWith("--slice="))?.slice("--slice=".length) ?? "";

/** An active scope as systemd and the kernel report it, with the agent itself gone. */
const exitedAgent = (
  units: Map<string, FakeUnit>,
  cgroupRoot: string,
  unit: string,
  {
    populated,
    oomKills,
    oomPolicy = "stop",
  }: {
    readonly populated: boolean;
    readonly oomKills: number | undefined;
    readonly oomPolicy?: string;
  },
) => {
  const controlGroup = `/${unit}`;
  NodeFS.mkdirSync(NodePath.join(cgroupRoot, controlGroup), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(cgroupRoot, controlGroup, "cgroup.events"),
    `populated ${populated ? 1 : 0}\nfrozen 0\n`,
  );
  // An undefined count leaves memory.events unreadable.
  if (oomKills !== undefined) {
    NodeFS.writeFileSync(
      NodePath.join(cgroupRoot, controlGroup, "memory.events"),
      `low 0\nhigh 0\nmax 0\noom ${oomKills}\noom_kill ${oomKills}\noom_group_kill 0\n`,
    );
  }
  units.set(unit, { activeState: "active", result: "success", oomPolicy, controlGroup });
};

const stopsOf = (calls: ReadonlyArray<ReadonlyArray<string>>) =>
  calls.filter(([, verb]) => verb === "stop");
const launchCodex = (
  scope: Effect.Success<typeof make>,
  threadId: string,
  env?: NodeJS.ProcessEnv,
) =>
  makeCodexAppServerSpawnCommand({ command: "agent", args: ["app-server"], threadId, env }).pipe(
    Effect.provideService(AgentScope, scope),
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.map(({ command }) => {
      assert(ChildProcess.isStandardCommand(command));
      return command;
    }),
  );

describe("AgentScope service", () => {
  it.effect("labels a thread from its newest scope until its next session clears it", () =>
    withFakeSystemd(({ scope, units }) =>
      Effect.gen(function* () {
        const first = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        units.set(unitOf(first), { activeState: "failed", result: "oom-kill" });
        const second = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        units.set(unitOf(second), { activeState: "active", result: "success" });
        expect(yield* scope.oomKilled("a")).toBe(false);

        units.set(unitOf(second), { activeState: "failed", result: "oom-kill" });
        expect(yield* scope.oomKilled("a")).toBe(true);
        units.delete(unitOf(second));
        expect(yield* scope.oomKilled("a")).toBe(true);

        yield* scope.clear("a");
        expect(yield* scope.oomKilled("a")).toBe(false);
      }),
    ),
  );

  it.effect(
    "keeps shared Codex scopes running without attributing their OOM to the launch thread",
    () =>
      withFakeSystemd(({ scope, units, calls }) =>
        Effect.gen(function* () {
          const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
          expect(agent.args).toContain("--property=OOMPolicy=stop");
          units.set(unitOf(agent), { activeState: "failed", result: "oom-kill" });
          expect(yield* scope.oomKilled("a")).toBe(true);

          const executable = String(agent.args.at(-1));
          const codex = yield* launchCodex(scope, "a", {
            PATH: NodePath.relative(process.cwd(), NodePath.dirname(executable)),
          });
          // Anchored to the cwd for systemd-run, with its ".." kept; it names the same file.
          const anchored = String(codex.args.at(-2));
          expect(NodePath.isAbsolute(anchored)).toBe(true);
          expect(NodePath.resolve(anchored)).toBe(executable);
          expect(codex.args).toContain("--property=OOMPolicy=continue");
          expect(codex.args).not.toContain("--property=OOMPolicy=stop");
          expect(codex.args).toContain("--property=TimeoutStopSec=10s");
          expect(codex.args).toContain("--collect");
          units.set(unitOf(codex), { activeState: "active", result: "success" });
          expect(yield* scope.oomKilled("a")).toBe(false);
          units.set(unitOf(codex), { activeState: "failed", result: "oom-kill" });
          expect(yield* scope.oomKilled("a")).toBe(false);
          expect(
            calls.filter(([, verb, unit]) => verb === "show" && unit === unitOf(codex)),
          ).toEqual([]);
        }),
      ),
  );

  it.effect.each([{ oomPolicy: true }, { oomPolicy: false }])(
    "Force stop kills a thread's own scope but never a shared Codex scope (OOM policy $oomPolicy)",
    ({ oomPolicy }) =>
      withFakeSystemd(
        ({ scope, units, calls, cgroupRoot }) =>
          Effect.gen(function* () {
            const agent = yield* scope.wrap({
              command: "agent",
              args: [],
              name: "t",
              threadId: "a",
            });
            exitedAgent(units, cgroupRoot, unitOf(agent), { populated: true, oomKills: 0 });
            const codex = yield* launchCodex(scope, "b");
            exitedAgent(units, cgroupRoot, unitOf(codex), { populated: true, oomKills: 0 });

            expect(yield* scope.kill("a")).toBe(true);
            expect(
              NodeFS.readFileSync(NodePath.join(cgroupRoot, unitOf(agent), "cgroup.kill"), "utf8"),
            ).toBe("1");
            expect(yield* scope.kill("b")).toBe(false);
            expect(NodeFS.existsSync(NodePath.join(cgroupRoot, unitOf(codex), "cgroup.kill"))).toBe(
              false,
            );
            expect(calls.filter(([, verb]) => verb === "kill")).toEqual([]);
          }),
        { oomPolicy },
      ),
  );

  it.effect("follows a live memory or swap change at the next launch", () =>
    withFakeSystemd(({ scope, calls, failingVerbs, memory }) =>
      Effect.gen(function* () {
        const launch = scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        const memoryLimits = () =>
          calls
            .filter(
              ([, verb, , slice]) => verb === "set-property" && slice === "app-t3code-agents.slice",
            )
            .map((args) => args.slice(4));
        yield* launch;
        yield* launch;
        expect(memoryLimits()).toEqual([[`MemoryHigh=${10 * GiB}`, `MemoryMax=${12 * GiB}`]]);

        // A VM balloon or `pct set --memory` grows RAM while the server keeps running.
        memory.total = 22 * GiB;
        failingVerbs.add("set-property");
        yield* launch;
        yield* launch;
        failingVerbs.delete("set-property");
        yield* launch;
        yield* launch;
        const grown = [`MemoryHigh=${16 * GiB}`, `MemoryMax=${18 * GiB}`];
        expect(memoryLimits()).toEqual([
          [`MemoryHigh=${10 * GiB}`, `MemoryMax=${12 * GiB}`],
          grown,
          grown,
          grown,
        ]);

        // Without swap, MemoryHigh only throttles; MemoryMax must OOM-kill the runaway.
        memory.swapKb = 0;
        yield* launch;
        expect(memoryLimits().at(-1)).toEqual(["MemoryHigh=infinity", `MemoryMax=${18 * GiB}`]);
      }),
    ),
  );

  it("caps one owned scope inside its slice share, even without swap", () => {
    // 16 GiB host: slice is MemoryHigh=10 GiB / MemoryMax=12 GiB with swap.
    expect(agentScopeMemoryLimits(16 * GiB, true)).toEqual({
      high: Math.floor(10 * GiB * (2 / 3)),
      max: 8 * GiB,
    });
    // Without swap the slice leaves MemoryHigh open; the scope still throttles
    // below its own max so a runaway slows before it can fill the slice.
    expect(agentScopeMemoryLimits(16 * GiB, false)).toEqual({
      high: Math.floor(8 * GiB * 0.75),
      max: 8 * GiB,
    });
  });

  it.effect("gives an owned scope its own memory limits, not a shared or unowned one", () =>
    withFakeSystemd(({ scope }) =>
      Effect.gen(function* () {
        const owned = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        expect(owned.args).toContain(`--property=MemoryHigh=${Math.floor(10 * GiB * (2 / 3))}`);
        expect(owned.args).toContain(`--property=MemoryMax=${8 * GiB}`);

        const shared = yield* scope.wrap({
          command: "agent",
          args: [],
          name: "t",
          threadId: "b",
          shared: true,
        });
        expect(shared.args.some((arg) => arg.startsWith("--property=MemoryMax="))).toBe(false);

        const unowned = yield* scope.wrap({ command: "agent", args: [], name: "t" });
        expect(unowned.args.some((arg) => arg.startsWith("--property=MemoryMax="))).toBe(false);
      }),
    ),
  );

  it.effect("waits out a user manager re-executing before it launches an agent", () => {
    // A launch does real file IO before its first probe, so the test clock only
    // moves once that probe has happened.
    let probed = Deferred.makeUnsafe<void>();
    return withFakeSystemd(
      ({ scope, calls, failingVerbs }) =>
        Effect.gen(function* () {
          const probes = () =>
            calls.filter(
              ([, verb, property]) => verb === "show" && property === "--property=Version",
            ).length;
          failingVerbs.add("show");
          const launch = yield* scope
            .wrap({ command: "agent", args: [], name: "t", threadId: "a" })
            .pipe(Effect.forkChild);
          yield* Deferred.await(probed);
          yield* TestClock.adjust("1 second");
          expect(launch.pollUnsafe()).toBeUndefined();
          failingVerbs.delete("show");
          yield* TestClock.adjust("250 millis");
          const launched = yield* Fiber.join(launch);
          expect(unitOf({ args: launched.args })).toMatch(/^t3code-t-[0-9a-f]{8}\.scope$/);
          expect(probes()).toBe(6);

          // A manager that never comes back still gets the launch, whose error the turn reports.
          failingVerbs.add("show");
          probed = Deferred.makeUnsafe<void>();
          const stuck = yield* scope
            .wrap({ command: "agent", args: [], name: "t", threadId: "b" })
            .pipe(Effect.forkChild);
          yield* Deferred.await(probed);
          yield* TestClock.adjust("10 seconds");
          expect(unitOf({ args: (yield* Fiber.join(stuck)).args })).not.toBe("");
        }),
      {
        onCall: ([, verb, property]) => {
          if (verb === "show" && property === "--property=Version") {
            Deferred.doneUnsafe(probed, Effect.void);
          }
        },
      },
    );
  });

  it.effect("stops agents a killed server left before startup completes", () =>
    withFakeSystemd(
      ({ scope, calls, stateDir }) =>
        Effect.gen(function* () {
          expect(stopsOf(calls)).toEqual([["--user", "stop", ownedAgentSlice(stateDir)]]);
          const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
          expect(sliceOf(agent)).toBe(ownedAgentSlice(stateDir));
          expect(agent.args).toContain("--property=TimeoutStopSec=10s");
          const terminal = yield* scope.wrap({
            command: "agent",
            args: [],
            name: "terminal",
            survivesRestart: true,
          });
          expect(sliceOf(terminal)).toBe("app-t3code-agents.slice");
          expect(terminal.args).toContain("--no-ask-password");
          expect(stopsOf(calls)).toHaveLength(1);
        }),
      { leftovers: true },
    ),
  );

  it.effect("keeps background work a stopping server handed over, and stops the rest", () => {
    const kept = "t3code-claude-aaaaaaaa.scope";
    const empty = "t3code-claude-cccccccc.scope";
    const other = "t3code-codex-bbbbbbbb.scope";
    const populate = (cgroupRoot: string, group: string, populated: boolean) => {
      NodeFS.mkdirSync(NodePath.join(cgroupRoot, group), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(cgroupRoot, group, "cgroup.events"),
        `populated ${populated ? 1 : 0}\nfrozen 0\n`,
      );
    };
    return withFakeSystemd(
      ({ scope, units, calls, stateDir, failingVerbs }) =>
        Effect.gen(function* () {
          expect(stopsOf(calls)).toEqual([["--user", "stop", empty, other]]);
          units.set(kept, {
            activeState: "active",
            result: "success",
            controlGroup: `/slice/${kept}`,
          });
          const handedOver = yield* scope.handedOver;
          expect(handedOver).toEqual([
            {
              unit: kept,
              threadId: "thread-a",
              ended: false,
              processes: [{ command: "sleep 600", outputPath: "/tmp/out" }],
            },
          ]);
          // A show that fails, as when a loaded host times systemctl out, is no proof it ended.
          failingVerbs.add("show");
          expect((yield* scope.handedOver).map((entry) => entry.ended)).toEqual([false]);
          failingVerbs.delete("show");
          units.delete(kept);
          expect((yield* scope.handedOver).map((entry) => entry.ended)).toEqual([true]);
          // A handed-over scope is not stopped when its next owner closes.
          yield* scope.stop(kept);
          expect(stopsOf(calls)).toHaveLength(1);
          yield* scope.settleHandedOver(kept, false);
          expect(yield* scope.handedOver).toEqual([]);
          expect(NodeFS.existsSync(NodePath.join(stateDir, HANDOVER_FILE))).toBe(false);
        }),
      {
        prepare: ({ units, cgroupRoot, stateDir }) => {
          units.set(ownedAgentSlice(stateDir), {
            activeState: "active",
            result: "success",
            controlGroup: "/slice",
          });
          populate(cgroupRoot, "/slice", true);
          populate(cgroupRoot, `/slice/${kept}`, true);
          populate(cgroupRoot, `/slice/${empty}`, false);
          populate(cgroupRoot, `/slice/${other}`, true);
          NodeFS.writeFileSync(
            NodePath.join(stateDir, HANDOVER_FILE),
            JSON.stringify(
              [kept, empty].map((unit) => ({
                unit,
                threadId: "thread-a",
                processes: [{ command: "sleep 600", outputPath: "/tmp/out" }],
              })),
            ),
          );
        },
      },
    );
  });

  it("hands over only processes that left the agent CLI's session", () => {
    // The CLI (10) and its MCP server (11) share a session; 20 and its child 21 are a background shell.
    expect(
      planHandover([
        { pid: 10, ppid: 1, sid: 10 },
        { pid: 11, ppid: 10, sid: 10 },
        { pid: 20, ppid: 10, sid: 20 },
        { pid: 21, ppid: 20, sid: 20 },
      ]),
    ).toEqual({ kill: [10, 11], keep: [20, 21] });
    expect(
      planHandover([
        { pid: 10, ppid: 1, sid: 10 },
        { pid: 11, ppid: 10, sid: 10 },
      ]),
    ).toBeUndefined();
    expect(parseProcStat(42, "42 (a) b) c) S 7 42 9 0 -1")).toEqual({ pid: 42, ppid: 7, sid: 9 });
  });

  it.effect("leaves the slice to another live server sharing this home", () =>
    withFakeSystemd(({ calls }) => Effect.sync(() => expect(stopsOf(calls)).toEqual([])), {
      leftovers: true,
      liveOwner: true,
    }),
  );

  it.effect("stops leftover processes only in an active agent scope", () =>
    withFakeSystemd(({ scope, units, calls, cgroupRoot }) =>
      Effect.gen(function* () {
        const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        const unit = unitOf(agent);
        expect(agent.unit).toBe(unit);

        yield* scope.stop("session-2.scope");
        expect(calls.some((args) => args.includes("session-2.scope"))).toBe(false);
        yield* scope.stop(unit);
        exitedAgent(units, cgroupRoot, unit, { populated: false, oomKills: 0 });
        yield* scope.stop(unit);
        exitedAgent(units, cgroupRoot, unit, { populated: true, oomKills: 0 });
        units.get(unit)!.activeState = "deactivating";
        yield* scope.stop(unit);
        expect(stopsOf(calls)).toEqual([]);

        units.get(unit)!.activeState = "active";
        yield* scope.stop(unit);
        expect(stopsOf(calls)).toEqual([["--user", "stop", "--no-block", unit]]);
        expect(yield* scope.oomKilled("a")).toBe(false);
      }),
    ),
  );

  it.effect.each([true, false])(
    "reports a failed scope stop only if the scope still exists (disappears: %s)",
    (disappears) => {
      const warnings: string[] = [];
      const logger = Logger.make(({ logLevel, message }) => {
        if (logLevel === "Warn") warnings.push(String(message));
      });
      return withFakeSystemd(
        ({ scope, units, calls, cgroupRoot }) =>
          Effect.gen(function* () {
            const agent = yield* scope.wrap({ command: "agent", args: [], name: "t" });
            const unit = unitOf(agent);
            exitedAgent(units, cgroupRoot, unit, { populated: true, oomKills: 0 });
            if (disappears) units.get(unit)!.disappearsOnStop = true;
            yield* scope.stop(unit);
            expect(stopsOf(calls)).toEqual([["--user", "stop", "--no-block", unit]]);
            expect(
              warnings.filter((message) =>
                message.includes("Could not stop an exited agent's scope"),
              ),
            ).toHaveLength(disappears ? 0 : 1);
          }),
        { stopFails: true },
      ).pipe(Effect.provide(Logger.layer([logger])));
    },
  );
});
