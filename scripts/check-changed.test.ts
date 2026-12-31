// oxlint-disable effecttsgo/node-builtin-import -- runs the script with spawnSync against temp git repositories built synchronously
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect } from "vite-plus/test";
import { afterAll, assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import {
  changedInputCategories,
  compactStepOutput,
  dependentTests,
  checkKinds,
  exportSpecifiers,
  fitConcurrency,
  MEMORY_HEADROOM,
  memoryNeed,
  parseProcStatus,
  runSteps,
  splitTests,
  treeBytes,
  type InputCategoryDigests,
  type Step,
} from "./check-changed.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { decide, readWorkspace } from "../.github/scripts/ci-changes.cjs";

describe("check:changed", () => {
  it.effect("routes standalone fork tests to Node and keeps the release selector on Vitest", () =>
    Effect.sync(() => {
      assert.deepStrictEqual(
        splitTests(
          [
            "fork/sync.test.ts",
            "fork/tools/t3-send.test.cjs",
            "fork/relay/flow.test.mjs",
            "fork/releaser/selection.test.mjs",
            ".github/scripts/ci-changes.test.cjs",
          ],
          "linux",
        ),
        {
          nodeTests: [
            "fork/sync.test.ts",
            "fork/tools/t3-send.test.cjs",
            "fork/relay/flow.test.mjs",
            ".github/scripts/ci-changes.test.cjs",
          ],
          vitestTests: ["fork/releaser/selection.test.mjs"],
        },
      );
    }),
  );

  it.effect(
    "keeps weighted steps within the budget, in order, and serial steps one at a time",
    () =>
      Effect.gen(function* () {
        const startedAt: Record<string, number> = {};
        let active = 0;
        let maxActive = 0;
        let serialActive = 0;
        let maxSerial = 0;
        const step = (
          name: string,
          options: { weight?: number; serial?: boolean } = {},
        ): Step<never> => {
          const slots = Math.min(options.weight ?? 1, 3);
          return {
            name,
            ...options,
            run: Effect.gen(function* () {
              startedAt[name] = (yield* Clock.currentTimeMillis) / 1000;
              active += slots;
              maxActive = Math.max(maxActive, active);
              if (options.serial) maxSerial = Math.max(maxSerial, ++serialActive);
              yield* Effect.sleep("1 second");
              active -= slots;
              if (options.serial) serialActive--;
              return { ok: true, output: "" };
            }),
          };
        };
        const fiber = yield* runSteps(
          [
            step("light 1"),
            // Above the budget, so it holds every slot rather than never starting.
            step("heavy", { weight: 5 }),
            step("pair", { weight: 2 }),
            step("light 2"),
            step("test 1", { serial: true }),
            step("test 2", { serial: true }),
          ],
          { concurrency: 3, timeoutSeconds: 60 },
        ).pipe(Effect.forkChild);
        yield* TestClock.adjust("10 seconds");
        const results = yield* Fiber.join(fiber);

        assert.deepStrictEqual(
          results.map((result) => result.outcome),
          ["pass", "pass", "pass", "pass", "pass", "pass"],
        );
        assert.strictEqual(maxActive, 3);
        // Lighter steps queued behind the heavy one never start ahead of it.
        assert.deepStrictEqual(startedAt, {
          "light 1": 0,
          heavy: 1,
          pair: 2,
          "light 2": 2,
          "test 1": 3,
          "test 2": 4,
        });
        assert.strictEqual(maxSerial, 1);
      }),
  );

  it.effect(
    "stopOnFailure never starts the steps behind a failure; without it every step runs",
    () =>
      Effect.gen(function* () {
        const started: Array<string> = [];
        const step = (name: string, ok: boolean): Step<never> => ({
          name,
          run: Effect.sync(() => {
            started.push(name);
            return { ok, output: name };
          }),
        });
        const plan = () => [step("lint", false), step("tests", true), step("more tests", true)];

        const stopped = yield* runSteps(plan(), {
          concurrency: 1,
          timeoutSeconds: 60,
          stopOnFailure: true,
        });
        assert.deepStrictEqual(
          stopped.map((result) => result.outcome),
          ["FAIL", "SKIP", "SKIP"],
        );
        assert.deepStrictEqual(started, ["lint"]);

        started.length = 0;
        const exhaustive = yield* runSteps(plan(), { concurrency: 1, timeoutSeconds: 60 });
        assert.deepStrictEqual(
          exhaustive.map((result) => result.outcome),
          ["FAIL", "pass", "pass"],
        );
        assert.deepStrictEqual(started, ["lint", "tests", "more tests"]);
      }),
  );

  it("opens the built desktop app only for startup, settlement, and sidebar changes", () => {
    const packages = readWorkspace();
    const launches = (file: string) => decide([file], packages, false).outputs.desktop_launch;
    for (const file of [
      "apps/server/src/orchestration-v2/ThreadSettlementService.ts",
      "apps/server/src/persistence/Migrations/054_ProjectionThreadsAutoSettleDisabledAt.ts",
      "apps/web/src/components/sidebar/SidebarThreadRow.tsx",
      "apps/desktop/src/backend/DesktopBackendManager.ts",
      "apps/desktop/src/electron/ElectronProtocol.ts",
      "packages/contracts/src/settings.ts",
      "scripts/fixtures/desktop-launch/statev2.sqlite",
    ]) {
      assert.isTrue(launches(file), file);
    }
    for (const file of [
      "apps/server/src/orchestration-v2/ThreadSettlementService.test.ts",
      "apps/web/src/components/chat/ChatView.tsx",
      "apps/desktop/src/updates/DesktopRemoteUpdates.ts",
      "packages/contracts/src/orchestration.ts",
    ]) {
      assert.isFalse(launches(file), file);
    }
    // A script-only change still builds the app it opens.
    assert.isTrue(decide(["scripts/smoke-desktop-app.ts"], packages, false).outputs.build);
  });
});

// Hooks export GIT_DIR and GIT_INDEX_FILE, and user config or the default
// ~/.config/git/ignore can ignore or sign fixture files.
// Git for Windows rejects the null device as a config path, so use an empty file.
const emptyConfigDir = NodeFS.mkdtempSync(
  NodePath.join(NodeOS.tmpdir(), "t3-check-changed-config-"),
);
const emptyConfig = NodePath.join(emptyConfigDir, "empty.gitconfig");
NodeFS.writeFileSync(emptyConfig, "");
afterAll(() => NodeFS.rmSync(emptyConfigDir, { recursive: true, force: true }));
const fixtureConfig = {
  "core.excludesFile": emptyConfig,
  "user.name": "Fixture",
  "user.email": "fixture@example.invalid",
};
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
  GIT_CONFIG_GLOBAL: emptyConfig,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_COUNT: String(Object.keys(fixtureConfig).length),
  ...Object.fromEntries(
    Object.entries(fixtureConfig).flatMap(([key, value], index) => [
      [`GIT_CONFIG_KEY_${index}`, key],
      [`GIT_CONFIG_VALUE_${index}`, value],
    ]),
  ),
};

function launcherFixture(files: Record<string, string> = {}) {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3 checks & (fixture) ")),
  );
  const write = (file: string, content: string) => {
    const path = NodePath.join(root, file);
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    NodeFS.writeFileSync(path, content);
  };
  for (const file of [
    "scripts/check-changed.ts",
    "scripts/check-changed-command.ts",
    "scripts/lib/import-graph.ts",
    "scripts/lib/memory-gate.ts",
    ".github/scripts/ci-changes.cjs",
  ]) {
    write(file, NodeFS.readFileSync(NodePath.join(import.meta.dirname, "..", file), "utf8"));
  }
  write(".gitignore", "node_modules/\nrecords/\n");
  write("pnpm-workspace.yaml", "packages:\n  - packages/*\n");
  write("package.json", JSON.stringify({ type: "module" }));
  write("fork/releaser/selection.test.mjs", "export {};");
  write("packages/example/package.json", JSON.stringify({ name: "example" }));
  write("packages/web/package.json", JSON.stringify({ name: "@t3tools/web" }));
  const source = "packages/example/space & (draft) %PATH% ! 研究.ts";
  write(source, "export const value = 1;\n");
  for (const [file, content] of Object.entries(files)) write(file, content);
  write(
    "node_modules/vite-plus/package.json",
    JSON.stringify({ type: "module", exports: { "./bin": "./cli.js" } }),
  );
  write(
    "node_modules/vite-plus/cli.js",
    `
    import fs from 'node:fs';
    import path from 'node:path';
    const args = process.argv.slice(2);
    fs.writeFileSync(path.join(process.env.RECORDS, process.pid + '.json'), JSON.stringify({ args, cwd: process.cwd() }));
    if (process.env.FORMAT_ADD_FILE && args[0] === 'fmt' && !args.includes('--check')) {
      const dest = path.join(process.cwd(), process.env.FORMAT_ADD_FILE);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, 'export const concurrent = 1;\\n');
    }
    if (process.env.FORMAT_REWRITE && args[0] === 'fmt' && !args.includes('--check')) {
      const target = args.at(-1);
      fs.writeFileSync(path.join(process.cwd(), target), fs.readFileSync(path.join(process.cwd(), target), 'utf8') + '// formatted\\n');
    }
    if (process.env.MUTATE_STEP === args[0] && process.env.MUTATE_FILE) {
      const dest = path.join(process.cwd(), process.env.MUTATE_FILE);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, 'export declare const generated: number;\\n');
    }
    if (process.env.NOISY_STEP === args[0]) {
      for (let i = 1; i <= 50; i += 1) console.log('✓ ok line ' + i);
      console.log('FAIL packages/example/foo.test.ts');
      console.error('AssertionError: expected 1 to be 2');
    } else {
      console.log('fixture stdout: ' + args[0]);
      console.error('fixture stderr: ' + args[0]);
    }
    process.exit(args[0] === process.env.FAIL_STEP ? 23 : 0);
  `,
  );
  // Select the Windows launcher without changing the Effect runtime's host platform.
  write(
    "scripts/check-changed.ts",
    NodeFS.readFileSync(NodePath.join(import.meta.dirname, "check-changed.ts"), "utf8").replace(
      "vitePlusCommand(args, platform)",
      'vitePlusCommand(args, "win32")',
    ),
  );
  for (const name of ["effect", "@effect/platform-node", "@t3tools/shared"]) {
    const dest = NodePath.join(root, "node_modules", name);
    NodeFS.mkdirSync(NodePath.dirname(dest), { recursive: true });
    NodeFS.symlinkSync(
      NodeFS.realpathSync(NodePath.join(import.meta.dirname, "node_modules", name)),
      dest,
      "junction",
    );
  }
  const git = (...args: Array<string>) =>
    NodeChildProcess.execFileSync("git", args, { cwd: root, stdio: "pipe", env });
  git("init");
  git("add", ".");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.hooksPath=",
    "commit",
    "-m",
    "fixture",
  );
  const records = NodePath.join(root, "records");
  NodeFS.mkdirSync(records);
  return {
    root,
    source,
    write,
    run(
      failStep = "",
      extraArgs: ReadonlyArray<string> = [],
      extraEnv: Record<string, string> = {},
    ) {
      return NodeChildProcess.spawnSync(
        process.execPath,
        ["scripts/check-changed.ts", ...extraArgs, "HEAD"],
        {
          cwd: root,
          encoding: "utf8",
          env: {
            ...env,
            TEMP: NodeOS.tmpdir(),
            RECORDS: records,
            FAIL_STEP: failStep,
            // Fixture steps use no real memory; the gate has its own test.
            T3_CHECK_AVAILABLE_MEMORY_GIB: "1000",
            ...extraEnv,
          },
        },
      );
    },
    calls: (): Array<{ args: Array<string>; cwd: string }> =>
      NodeFS.readdirSync(records).map((file) =>
        JSON.parse(NodeFS.readFileSync(NodePath.join(records, file), "utf8")),
      ),
    [Symbol.dispose]() {
      NodeFS.rmSync(root, { recursive: true, force: true });
    },
  };
}

it("invalidates cached checks for same-size tracked binary edits", () => {
  using project = launcherFixture();
  const run = () => {
    const result = project.run("", ["--compact"]);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    return result.stdout;
  };

  project.write(project.source, "a\0b");
  expect(run()).toContain("cache: updated");
  expect(run()).toContain("cache: hit");
  project.write(project.source, "a\0c");
  expect(run()).toContain("cache: updated");
});

it("checks changed source paths through the Windows launcher", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  const result = project.run();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const calls = project.calls();
  expect(calls.find(({ args }) => args[0] === "exec")).toEqual({
    args: [
      "exec",
      "effect-tsgo",
      "vp",
      "check",
      "--no-fmt",
      "--no-error-on-unmatched-pattern",
      project.source,
    ],
    cwd: project.root,
  });
  expect(calls.some(({ args }) => args[0] === "fmt" && args.includes(project.source))).toBe(true);
  expect(calls.some(({ args }) => args[0] === "install")).toBe(false);
  expect(result.stdout).toContain("fixture stdout: exec");
  expect(result.stdout).toContain("fixture stderr: exec");
});

it("refuses a Node major other than the one package.json engines names", () => {
  using project = launcherFixture({
    "package.json": JSON.stringify({ type: "module", engines: { node: "1.0.0" } }),
  });
  project.write(project.source, "export const value = 2;\n");
  const result = project.run();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("package.json engines asks for 1.0.0. Run it with Node 1.");
  expect(project.calls()).toEqual([]);
});

it("runs the whole suite a changed setup file reaches, and every suite for the root config's", () => {
  using project = launcherFixture({
    "vite.config.ts": `export default { test: { setupFiles: [new URL("./packages/example/rootEnv.ts", import.meta.url).pathname] } };\n`,
    "packages/example/rootEnv.ts": "export {};\n",
    "packages/web/vite.config.ts": `export default { test: { setupFiles: ["./test/setup.ts"] } };\n`,
    "packages/web/test/setup.ts": `import { env } from "../src/env.ts";\nenv();\n`,
    "packages/web/src/env.ts": "export const env = () => 1;\n",
    "packages/web/src/other.ts": "export const other = 1;\n",
    "packages/web/src/other.test.ts": "export {};\n",
  });
  const testArgs = () => project.calls().find(({ args }) => args[0] === "test")?.args;

  // The setup file only imports env.ts, and no test sits beside it.
  project.write("packages/web/src/env.ts", "export const env = () => 2;\n");
  let result = project.run();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(testArgs()).toEqual([
    "test",
    "run",
    "--passWithNoTests",
    expect.stringMatching(/^--maxWorkers=\d+$/),
    "packages/web/",
  ]);
  // The workspace wrapper checks only the affected app's catalogs.
  expect(project.calls().filter(({ args }) => args[1] === "i18n:check")).toEqual([
    {
      args: ["run", "i18n:check", "apps/web"],
      cwd: project.root,
    },
  ]);
  expect(result.stdout).toContain(
    "whole packages/web suite ran: every test loads packages/web/src/env.ts",
  );

  NodeFS.rmSync(NodePath.join(project.root, "records"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(project.root, "records"));
  project.write("packages/example/rootEnv.ts", "export const changed = 1;\n");
  result = project.run();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(testArgs()).toEqual([
    "test",
    "run",
    "--passWithNoTests",
    expect.stringMatching(/^--maxWorkers=\d+$/),
  ]);
  expect(result.stdout).toContain("every suite ran: every test loads packages/example/rootEnv.ts");
});

it("splits multi-file apps/server selections onto test:cached for process-level parallelism", () => {
  using project = launcherFixture({
    "apps/server/package.json": JSON.stringify({ name: "t3", scripts: { test: "vp test run" } }),
    "apps/server/src/a.test.ts": "export {};\n",
    "apps/server/src/b.test.ts": "export {};\n",
    "apps/server/src/c.test.ts": "export {};\n",
    "apps/server/src/d.test.ts": "export {};\n",
    "packages/example/other.test.ts": "export {};\n",
  });
  project.write("apps/server/src/a.test.ts", "export const a = 1;\n");
  project.write("apps/server/src/b.test.ts", "export const b = 1;\n");
  project.write("apps/server/src/c.test.ts", "export const c = 1;\n");
  project.write("apps/server/src/d.test.ts", "export const d = 1;\n");
  project.write("packages/example/other.test.ts", "export const other = 1;\n");
  const result = project.run(undefined, ["--concurrency", "4"]);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const calls = project.calls().map(({ args }) => args);
  expect(calls).toContainEqual([
    "run",
    "test:cached",
    "--",
    "--concurrency",
    "4",
    "apps/server/src/a.test.ts",
    "apps/server/src/b.test.ts",
    "apps/server/src/c.test.ts",
    "apps/server/src/d.test.ts",
  ]);
  expect(calls).toContainEqual([
    "test",
    "run",
    "--passWithNoTests",
    "--maxWorkers=4",
    "packages/example/other.test.ts",
  ]);
});

it("checks the standalone fork launcher and propagates a failing selection test", () => {
  using project = launcherFixture();
  project.write("fork/README.md", "Release changes");
  project.write("fork/releaser/release.ts", "export const version = 2;");
  const result = project.run("test", ["--compact"], { NOISY_STEP: "test" });
  const calls = project.calls().map(({ args }) => args);
  // The summary at the end names the failing test, its first error lines, and the full log.
  const summary = result.stdout.slice(result.stdout.indexOf("check:changed summary"));
  expect(summary).toContain("      failed: packages/example/foo.test.ts");
  expect(summary).toContain("      | AssertionError: expected 1 to be 2");
  const log = /full log: (.+)$/m.exec(summary)?.[1];
  expect(log && NodeFS.readFileSync(log, "utf8")).toContain("✓ ok line 1\n");
  expect(calls.some((args) => args.includes("gt"))).toBe(false);
  expect(calls.find((args) => args[0] === "exec")).toContain("fork/releaser/release.ts");
  expect(calls.find((args) => args[0] === "test")).toContain("fork/releaser/selection.test.mjs");
  expect(result.status, result.stdout + result.stderr).toBe(1);
});

// state:svc.data=current,missing-field
it("does not start the test step behind a failing check unless --exhaustive is given", () => {
  using project = launcherFixture();
  project.write("fork/README.md", "Release changes");
  project.write("fork/releaser/release.ts", "export const version = 2;");
  const stopped = project.run("exec", ["--compact"]);
  expect(stopped.status, stopped.stdout + stopped.stderr).toBe(1);
  expect(stopped.stdout).toContain("SKIP");
  expect(project.calls().some(({ args }) => args[0] === "test")).toBe(false);

  NodeFS.rmSync(NodePath.join(project.root, "records"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(project.root, "records"));
  const full = project.run("exec", ["--compact", "--exhaustive"]);
  expect(full.status, full.stdout + full.stderr).toBe(1);
  expect(project.calls().some(({ args }) => args[0] === "test")).toBe(true);
});

it("resume keeps a passing patch check when a source edit fixes the failing check", () => {
  using project = launcherFixture();
  project.write(
    "packages/example/package.json",
    JSON.stringify({ name: "example", version: "1.0.1" }),
  );
  project.write(project.source, "export const value = 2;\n");
  const installs = () => project.calls().filter(({ args }) => args[0] === "install").length;
  const execs = () => project.calls().filter(({ args }) => args[0] === "exec").length;

  const first = project.run("exec", ["--resume"]);
  expect(first.status, first.stdout + first.stderr).toBe(1);
  expect(installs()).toBe(1);
  expect(execs()).toBe(1);

  // The lint fix edits a source file only; the patch check's inputs are untouched.
  project.write(project.source, "export const value = 3;\n");
  const second = project.run("", ["--resume"]);
  expect(second.status, second.stdout + second.stderr).toBe(0);
  expect(installs()).toBe(1);
  expect(second.stdout).toContain("unused patches  pass  cached");
  // The failing step itself always reruns against the fixed inputs.
  expect(execs()).toBe(2);
});

it("retains full checks for an unknown file beside the fork launcher", () => {
  using project = launcherFixture();
  project.write("fork/releaser/release.ts", "export const version = 2;");
  project.write("fork/releaser/new.ts", "export {};");
  const result = project.run();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  // A check with no paths covers the whole workspace.
  expect(
    project
      .calls()
      .find(({ args }) => args[0] === "exec")
      ?.args.at(-1),
  ).toBe("--no-error-on-unmatched-pattern");
});

it.each(["exec"])("reports a failing %s step with its output", (step) => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  project.write(
    "packages/example/package.json",
    JSON.stringify({ name: "example", version: "1.0.1" }),
  );
  const result = project.run(step);
  expect(result.status, result.stdout + result.stderr).toBe(1);
  const install = project.calls().find(({ args }) => args[0] === "install");
  expect(install?.args, result.stdout + result.stderr).toEqual([
    "install",
    "--lockfile-only",
    "--ignore-scripts",
  ]);
  expect(install?.cwd).not.toBe(project.root);
  expect(result.stdout + result.stderr).toContain(`fixture stdout: ${step}`);
  expect(result.stdout + result.stderr).toContain(`fixture stderr: ${step}`);
  expect(result.stdout).toContain(step === "install" ? "FAIL  unused patches" : "FAIL  check");
  if (step === "exec") expect(result.stdout).toContain("pass  unused patches");
  expect(
    NodeFS.existsSync(NodePath.join(project.root, "node_modules/.cache/check-changed.json")),
  ).toBe(false);
});

it("extracts the first diagnostic line in compactStepOutput and handles non-diagnostic walls", () => {
  const short = "line 1\nline 2\n";
  expect(compactStepOutput(short, 10)).toBe("line 1\nline 2");

  const withAnsiDiag = [
    "stderr | passing test logged Error: expected transient",
    ...Array.from({ length: 12 }, (_, i) => `✓ pass ${i + 1}`),
    "\u001b[31mFAIL\u001b[0m packages/example/foo.test.ts",
    "AssertionError: expected true to be false",
    ...Array.from({ length: 10 }, (_, i) => `detail ${i + 1}`),
  ].join("\n");
  const focused = compactStepOutput(withAnsiDiag, 6);
  expect(focused).toContain("earlier lines omitted");
  expect(focused).toContain("FAIL");
  expect(focused).toContain("AssertionError: expected true to be false");
  expect(focused).toContain("more lines omitted; rerun without --compact for full output");

  const plain = Array.from({ length: 20 }, (_, i) => `output ${i + 1}`).join("\n");
  const split = compactStepOutput(plain, 6);
  expect(split).toContain("output 1");
  expect(split).toContain("output 20");
  expect(split).toContain("14 lines omitted");
});

it("names changed cache categories", () => {
  const base: InputCategoryDigests = {
    tracked: "a",
    untracked: "a",
    generated: "a",
    declarations: "a",
    env: "a",
    install: "a",
  };
  expect(changedInputCategories(base, { ...base, declarations: "b", generated: "b" })).toEqual([
    "generated files",
    "declarations",
  ]);
});

it("refuses to start where the host has less memory than the run needs", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  // CI runners always run, so the gate is tried as on a developer host.
  const low = { T3_CHECK_AVAILABLE_MEMORY_GIB: "0.5", CI: "" };
  // A caller sizing a job learns the figure without running a step, whatever the host has.
  const dry = project.run("", ["--print-memory"], low);
  expect(dry.status, dry.stdout + dry.stderr).toBe(0);
  expect(dry.stdout.trim().split("\n").at(-1)).toMatch(/^\d+$/);
  expect(project.calls()).toEqual([]);

  const refused = project.run("", [], low);
  expect(refused.status).toBe(1);
  expect(refused.stderr).toMatch(
    /this run needs about \d+ GiB and this host has 0\.5 GiB available/,
  );
  expect(project.calls()).toEqual([]);

  // The override needs a person at a terminal; an unattended run must not wave itself through.
  const forced = project.run("", ["--ignore-memory", "measuring the gate"], low);
  expect(forced.status).toBe(1);
  expect(forced.stderr).toMatch(/only from an interactive terminal/);
  expect(project.calls()).toEqual([]);
});

it("sizes a run by its heaviest lone step or its largest side by side steps", () => {
  const steps = [
    { memoryKinds: ["check (apps/server)"], weight: 4 },
    { memoryKinds: ["knip"] },
    { memoryKinds: ["test"] },
    { memoryKinds: ["i18n"] },
  ];
  // check 5 GiB alone; knip 4.5 + test 2.5 + i18n 1 side by side, plus 0.5 overhead.
  expect(memoryNeed(steps, {}, 4) / 1024 ** 3).toBe(8.5);
  // One slot: the largest single step.
  expect(memoryNeed(steps, {}, 1) / 1024 ** 3).toBe(5.5);
  // A measured peak replaces the default, the highest of the recent ones counting.
  expect(
    memoryNeed(steps, { "check (apps/server)": [1024 ** 3, 2 * 1024 ** 3] }, 1) / 1024 ** 3,
  ).toBe(5);
  // One check over web and a package loads both programs: unmeasured, web's 8 plus 0.5, and
  // the combination's own measured peak once it has one, never web's alone.
  const both = checkKinds(
    [{ dir: "apps/web" }, { dir: "packages/shared" }],
    ["packages/shared/src/b.ts", "apps/web/src/a.tsx", "apps/web"],
  );
  expect(both).toEqual(["check (apps/web + packages/shared)"]);
  expect(memoryNeed([{ memoryKinds: both }], {}, 1) / 1024 ** 3).toBe(9);
  expect(
    memoryNeed(
      [{ memoryKinds: both }],
      { "check (apps/web)": [7 * 1024 ** 3], [both[0]!]: [8 * 1024 ** 3] },
      1,
    ) /
      1024 ** 3,
  ).toBe(8.5);
  expect(checkKinds([{ dir: "apps/web" }], ["vite.config.ts"])).toEqual(["check (.)"]);
});

it("bounds broad check estimates without discounting measured peaks", () => {
  const gib = 1024 ** 3;
  const dirs = ["apps/web", ...Array.from({ length: 20 }, (_, i) => `packages/lib${i}`)];
  const kind = `check (${dirs.join(" + ")})`;
  const need = (peaks: Record<string, number[]>) =>
    memoryNeed([{ memoryKinds: [kind] }], peaks, 1) / gib;
  expect(need({})).toBe(13);
  expect(need({ "check (workspace)": [11 * gib] })).toBe(13);
  expect(need({ "check (workspace)": [15 * gib] })).toBe(15.5);
  expect(need({ "check (apps/web)": [16 * gib] })).toBe(16.5);
  expect(need({ [kind]: [19 * gib] })).toBe(19.5);
});

it("runs fewer steps side by side where less memory is given, within headroom", () => {
  // A web change: lint alone, then the rest side by side.
  const steps = (slots: number) => [
    { memoryKinds: ["check (apps/web)"], weight: slots },
    { memoryKinds: ["knip"] },
    { memoryKinds: ["test (browser)"] },
    { memoryKinds: ["i18n"] },
    { memoryKinds: ["react compiler"] },
  ];
  const needAt = (slots: number) => memoryNeed(steps(slots), {}, slots);
  for (const availableGiB of [12, 16, 32, 64]) {
    const slots = fitConcurrency(24, availableGiB * 1024 ** 3, needAt);
    expect(needAt(slots) * MEMORY_HEADROOM).toBeLessThanOrEqual(availableGiB * 1024 ** 3);
  }
  // The build host's batch slice admits 14 GB, so a check asks 12 GiB at most and still fits in it.
  expect(needAt(fitConcurrency(24, 12 * 1024 ** 3, needAt)) * MEMORY_HEADROOM).toBeLessThanOrEqual(
    12 * 1024 ** 3,
  );
  expect(fitConcurrency(24, 64 * 1024 ** 3, needAt)).toBeGreaterThan(
    fitConcurrency(24, 12 * 1024 ** 3, needAt),
  ); // Below even one slot's need, steps after the lone lint still run side by side as far as
  // they stay within what that lint step takes.
  const nodeTests = (slots: number) =>
    memoryNeed(
      steps(slots).map((step) =>
        step.memoryKinds[0] === "test (browser)" ? { memoryKinds: ["test"] } : step,
      ),
      {},
      slots,
    );
  const tight = fitConcurrency(24, 4 * 1024 ** 3, nodeTests);
  expect(tight).toBeGreaterThan(1);
  expect(nodeTests(tight)).toBe(nodeTests(1));
});

it("sums a step's memory over its whole process tree and nothing outside it", () => {
  const entry = (status: string) => parseProcStatus(status)!;
  const table = new Map([
    [10, entry("Name:\tvp\nPPid:\t1\nVmRSS:\t  1024 kB\n")],
    [11, entry("Name:\tnode\nPPid:\t10\nVmRSS:\t  2048 kB\n")],
    [12, entry("Name:\tchrome\nPPid:\t11\nVmRSS:\t  4096 kB\n")],
    [13, entry("Name:\tkthreadd\nPPid:\t11\n")],
    [20, entry("Name:\tother\nPPid:\t1\nVmRSS:\t  8192 kB\n")],
  ]);
  expect(treeBytes(table, 10)).toBe(7168 * 1024);
  expect(treeBytes(table, 12)).toBe(4096 * 1024);
  expect(treeBytes(table, 99)).toBe(0);
});

it("--compact omits passing step output, shows failing diagnostics, preserves exit code, and reports cache status", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");

  const failed = project.run("exec", ["--compact"], { NOISY_STEP: "exec" });
  expect(failed.status, failed.stdout + failed.stderr).toBe(1);
  expect(failed.stdout).not.toContain("fixture stdout: fmt");
  expect(failed.stdout).not.toContain("> vp format");
  expect(failed.stdout).toContain("> vp check  FAIL");
  expect(failed.stdout).toContain("FAIL packages/example/foo.test.ts");
  expect(failed.stdout).toContain("AssertionError: expected 1 to be 2");
  expect(failed.stdout).toContain("earlier lines omitted");
  expect(failed.stdout).toContain("pass  format");
  expect(failed.stdout).toContain("FAIL  check");

  const passed = project.run("", ["--compact"]);
  expect(passed.status, passed.stdout + passed.stderr).toBe(0);
  expect(passed.stdout).not.toContain("fixture stdout:");
  expect(passed.stdout).toContain("check:changed summary");
  expect(passed.stdout).toContain("  cache: updated");

  const cached = project.run("", ["--compact"]);
  expect(cached.status, cached.stdout + cached.stderr).toBe(0);
  expect(cached.stdout).toContain("Nothing changed since the last passing run.");
  expect(cached.stdout).toContain("  cache: hit");
});

it("--format formats changed files before running checks and caches the post-format state", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");

  const formatted = project.run("", ["--format"], { FORMAT_REWRITE: "1" });
  expect(formatted.status, formatted.stdout + formatted.stderr).toBe(0);
  const fmtCalls = project.calls().filter(({ args }) => args[0] === "fmt");
  expect(fmtCalls.map(({ args }) => args)).toContainEqual([
    "fmt",
    "--no-error-on-unmatched-pattern",
    project.source,
  ]);
  expect(fmtCalls.map(({ args }) => args)).toContainEqual([
    "fmt",
    "--check",
    "--no-error-on-unmatched-pattern",
    project.source,
  ]);
  expect(formatted.stdout).toContain("pass  format");
  expect(formatted.stdout).toContain("  cache: updated");
  expect(formatted.stdout).not.toContain("pass not cached");
  expect(NodeFS.readFileSync(NodePath.join(project.root, project.source), "utf8")).toContain(
    "// formatted",
  );

  // Subsequent run hits the cache written for the formatted file.
  const second = project.run("", ["--format"]);
  expect(second.status, second.stdout + second.stderr).toBe(0);
  expect(second.stdout).toContain("  cache: hit");
});

it("--resume reruns an unsuccessful group and only reuses passes with matching inputs", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");

  const first = project.run("exec", ["--resume", "--compact"]);
  expect(first.status, first.stdout + first.stderr).toBe(1);
  expect(first.stdout).toContain("FAIL  check");
  const calls = project.calls().length;

  const resumed = project.run("", ["--resume", "--compact"]);
  expect(resumed.status, resumed.stdout + resumed.stderr).toBe(0);
  expect(resumed.stdout).toContain("pass  format  cached");
  expect(resumed.stdout).toContain("pass  check");
  // Knip never ran in the first run (scheduling stops at the check failure), so the
  // resume runs it for the first time beside the rerun check: two new calls, not one.
  expect(resumed.stdout).toContain("pass  knip");
  expect(project.calls()).toHaveLength(calls + 2);

  project.write(project.source, "export const value = 3;\n");
  const changed = project.run("", ["--resume", "--compact"]);
  expect(changed.status, changed.stdout + changed.stderr).toBe(0);
  expect(changed.stdout).not.toContain("format  cached");
  expect(project.calls().length).toBeGreaterThan(calls + 1);
});

it("--format rebuilds the check plan after formatting so concurrent edits are checked before caching", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  const added = "packages/example/added-during-format.ts";

  const result = project.run("", ["--format", "--compact"], { FORMAT_ADD_FILE: added });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const checkFmtCall = project
    .calls()
    .find(({ args }) => args[0] === "fmt" && args.includes("--check"));
  expect(checkFmtCall?.args).toContain(added);
});

it("reports which input category changed when files mutate during a passing run", () => {
  using project = launcherFixture();
  project.write(".gitignore", "node_modules/\nrecords/\ndist/\n");
  project.write(project.source, "export const value = 2;\n");

  const mutated = project.run("", ["--compact"], {
    MUTATE_STEP: "exec",
    MUTATE_FILE: "dist/generated.d.ts",
  });
  expect(mutated.status, mutated.stdout + mutated.stderr).toBe(0);
  expect(mutated.stdout).toContain("pass not cached: declarations changed during the run");
  expect(mutated.stdout).not.toContain("  cache: updated");
  expect(
    NodeFS.existsSync(NodePath.join(project.root, "node_modules/.cache/check-changed.json")),
  ).toBe(false);
});

describe("dependent package tests", () => {
  const repoRoot = NodePath.resolve(import.meta.dirname, "..");

  it("names the subpath specifiers a changed package file is imported by", () => {
    expect(
      exportSpecifiers(
        {
          name: "@t3tools/shared",
          exports: {
            ".": "./src/a.ts",
            "./a": { types: "./src/a.ts", import: "./src/a.ts" },
            "./b": "./src/b.ts",
          },
        },
        "src/a.ts",
      ),
    ).toEqual(["@t3tools/shared/a"]);
  });

  it.effect(
    "a change in packages/shared selects the web tests that import it through a module",
    () =>
      Effect.gen(function* () {
        const selected = [
          ...(yield* dependentTests(repoRoot, [
            "packages/shared/src/orchestrationV2PendingBackgroundWork.ts",
          ])),
        ];
        expect(selected).toContain("apps/web/src/components/Sidebar.logic.test.ts");
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
