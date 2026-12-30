// oxlint-disable effecttsgo/node-builtin-import -- runs the generated launch command with spawnSync to check its real quoting
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import {
  AGENT_OOM_SCORE_ADJ,
  AgentScope,
  agentScopeCommand,
  agentScopeLauncherScript,
  createScopeStopper,
} from "./AgentScope.ts";
import * as HostProcess from "./HostProcess.ts";

function expectAgentOomScore(score: number) {
  if (score === AGENT_OOM_SCORE_ADJ) return;

  // A privileged supervisor can impose a higher minimum. Check it in a sibling
  // process so a writable inherited score still has to reach the exact target.
  const inherited = Number(NodeFS.readFileSync("/proc/self/oom_score_adj", "utf8"));
  expect(inherited).toBeGreaterThan(AGENT_OOM_SCORE_ADJ);
  expect(score).toBe(inherited);
  const probe = NodeChildProcess.spawnSync("/bin/sh", [
    "-c",
    `echo ${AGENT_OOM_SCORE_ADJ} > /proc/self/oom_score_adj`,
  ]);
  expect(probe.status).toBeGreaterThan(0);
}

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("agentScopeCommand", () => {
  it("raises the OOM score and execs the command with its arguments in the same process", () => {
    const launch = agentScopeCommand({
      command: "/bin/sh",
      args: [
        "-c",
        'printf "%s\\n" "$$" "$(cat /proc/self/oom_score_adj)" "$@"',
        "agent",
        "a b",
        "$HOME",
      ],
    });
    const child = NodeChildProcess.spawnSync(launch.command, [...launch.args], {
      encoding: "utf8",
    });
    const [pid, score, ...args] = child.stdout.trimEnd().split("\n");
    expect(Number(pid)).toBe(child.pid);
    expect(AGENT_OOM_SCORE_ADJ).toBe(800);
    expectAgentOomScore(Number(score));
    expect(args).toEqual(["a b", "$HOME"]);

    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-agent-launcher-"));
    try {
      const launcher = NodePath.join(directory, "launch's");
      NodeFS.writeFileSync(launcher, agentScopeLauncherScript(launch), { mode: 0o700 });
      const launched = NodeChildProcess.spawnSync(launcher, ["--flag", "it's"], {
        encoding: "utf8",
      });
      const [launchedPid, launchedScore, ...launchedArgs] = launched.stdout.trimEnd().split("\n");
      expect(Number(launchedPid)).toBe(launched.pid);
      expectAgentOomScore(Number(launchedScore));
      expect(launchedArgs).toEqual(["a b", "$HOME", "--flag", "it's"]);
    } finally {
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("raises the OOM score before systemd-run so the scoped agent inherits it", () => {
    const fakeRun = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-agent-fakerun-"));
    try {
      // Stand-in for systemd-run: fork nothing, just exec what follows "--".
      const fakeSystemdRun = NodePath.join(fakeRun, "systemd-run");
      NodeFS.writeFileSync(
        fakeSystemdRun,
        '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n',
        {
          mode: 0o700,
        },
      );
      const launch = agentScopeCommand({
        command: "cat",
        args: ["/proc/self/oom_score_adj"],
        scope: {
          systemdRun: fakeSystemdRun,
          slice: "test.slice",
          unit: "test.scope",
          runtimeDir: process.env.XDG_RUNTIME_DIR ?? NodeOS.tmpdir(),
          options: [],
        },
      });
      const child = NodeChildProcess.spawnSync(launch.command, [...launch.args], {
        encoding: "utf8",
      });
      expect(child.status).toBe(0);
      expectAgentOomScore(Number(child.stdout.trim()));
    } finally {
      NodeFS.rmSync(fakeRun, { recursive: true, force: true });
    }
  });
});

describe("createScopeStopper", () => {
  it.effect("finishes one stop despite interruption and keeps T3's own SIGKILL out of it", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const calls: Array<boolean | undefined> = [];
      const scope = {
        ...AgentScope.defaultValue(),
        stop: (_unit: string, options?: { readonly sigkill?: boolean | undefined }) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(entered, undefined);
            yield* Deferred.await(release);
            calls.push(options?.sigkill);
          }),
      };

      const exited = createScopeStopper(scope, "t3code-a.scope");
      const onExit = exited.stop(true);
      exited.beginTeardown();
      const observer = yield* Effect.forkChild(onExit);
      yield* Deferred.await(entered);
      const closing = yield* Effect.forkChild(Fiber.interrupt(observer));
      yield* Deferred.succeed(release, undefined);
      yield* exited.stop();
      yield* Fiber.join(closing);
      expect(calls).toEqual([true]);

      const closed = createScopeStopper(scope, "t3code-b.scope");
      closed.beginTeardown();
      yield* closed.stop(true);
      expect(calls).toEqual([true, false]);
    }),
  );
});
