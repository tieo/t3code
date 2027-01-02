/// <reference types="node" />

// Builds and publishes a fork release like .github/workflows/fork-release.yml
// (same gates, archive, checksums and tag) without GitHub Actions, in an Ubuntu
// 24.04 container on a heavy host; fork/README.md has usage. Modes: none (publish,
// where gh is signed in), build (heavy host), steps (inside the container).
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const REPO = "tieo/t3code";
const REPO_URL = `https://github.com/${REPO}.git`;
const RESULT_PREFIX = "FORK_RELEASE_RESULT ";
const CLI_BUILT_PREFIX = "FORK_CLI_BUILT ";
const GATE_PREFIX = "FORK_RELEASE_GATE ";
const BROWSER_PREFIX = "FORK_RELEASE_BROWSER ";
const ANDROID_PREFIX = "FORK_RELEASE_ANDROID ";
// android.ts prints one such line per signed APK.
const APK_PREFIX = "ANDROID_APK ";
const ANDROID_RECEIPT = "receipt.txt";
// The fork signing certificate android.ts verifies; a receipt signed by another key is rebuilt.
const FORK_CERTIFICATE_SHA256 = "d92ef180f17c67929cd85c8d7667924d88110cd9a3411efd71963bb918068578";
const TOOLCHAIN_PREFIX = "ANDROID_TOOLCHAIN ";
const WEB = "@t3tools/web";
// Asks before heavy-queue has two peaks of a step: four Chromium workers peaked at 6.8 GiB in the
// release image, the archive at 7.3 GiB, the Android build at 10.4 GiB (both apps, two ABIs each).
const FIRST_MEM = { browser: 8, archive: 8, android: 12 };
// check:changed's own measure of what a run needs, kept per profile on the build host. A
// reservation below its peak lets heavy-queue admit it beside other jobs, and the OOM killer then
// takes whichever is largest. The checks reserve the most any of the last runs asked for.
const CHECK_MEM_FILE = "check-changed-gib.json";
const CHECK_MEM_RUNS = 10;
// Before any run is recorded: the release checks peaked at 6.0 to 8.5 GiB in heavy-queue, whose
// stable fork-checks label raises this once a run peaks higher.
const CHECK_MEM_FALLBACK = 12;
const TOOL_FILES = [
  "release.ts",
  "Containerfile",
  "selection.cjs",
  "receipts.cjs",
  "android.ts",
  "android-admission.cjs",
];
// The paths whose tree at HEAD determines the CLI archive's bytes, besides the tool
// hashes above: app sources, build scripts, the shipped fork tools, and the lockfile
// that pins every dependency version the build resolves.
const BUILD_INPUT_PATHS = [
  "apps/server",
  "apps/web",
  "packages",
  "scripts",
  "native",
  "fork/tools",
  "fork/connect-config.cjs",
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
];
// The paths whose tree at HEAD determines the built server and web client (and the
// CLI executable built from it), for the step-level dist cache below.
const DIST_INPUT_PATHS = [
  "apps/server",
  "apps/web",
  "packages",
  "scripts",
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "tsconfig.base.json",
];
const connectConfig: {
  publicBuildEnv(files: { configFile: string; envExample: string }): Record<string, string>;
} = NodeModule.createRequire(import.meta.url)("../connect-config.cjs");
const HERE = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
// The threads the build is pinned to by default, and the ceiling for checks on large build hosts.
// Every tool in the container sizes its parallelism from the CPUs it may run on; sized to the
// whole busy host from the low priority batch slice, browser tests starved past their timeouts.
const BUILD_CPUS = 8;
const WORKER_CPUS = 4;
const MAX_CHECKS_CPUS = 12;
// A release waits this long for heavy-queue's room at most, then stops with QUEUE_GAVE_UP, so a
// stuck queue shows well before a caller's two hour wait runs out.
const MAX_QUEUE_MINUTES = 90;
const QUEUE_GAVE_UP = 75;
// Bounds one supersession marker probe (local test or ssh), so a hung ssh cannot hold the
// Android admission lock or the release loop past this.
const SUPERSEDED_PROBE_TIMEOUT_MS = 15000;

const REQUEUE = "FORK_VALIDATION_REQUEUE";
const {
  recordArchive,
  reusableArchive,
  collectResults,
  pruneReceipts,
  runStage,
  writeReceipt,
  writeReusedReceipt,
  writeTimingReport,
} = NodeModule.createRequire(import.meta.url)("./receipts.cjs");
// Receipts of releases older than this are removed when a build starts.
const RECEIPT_DAYS = 180;
const {
  attachAndroidAssets,
  mergeSumsEntries,
  androidDeliveryPending,
  androidInputsChanged,
  androidReceiptCandidates,
  archiveFromReceipts,
  askCeiling,
  checksCpuAsk,
  classifyGateFailure,
  cpuAskCeiling,
  isStaleReleaseStarter,
  lastGateFailure,
  latestAndroidReleaseBase,
  matchingReleaseImage,
  pendingReleaseJobsToCancel,
  publicationKey,
  publishedCliCheckBase,
  releasePriority,
  RELEASER_SERIALIZER_VERSION,
  serializerCapabilityReason,
  cardsAdmissionReason,
  releaseProfile,
  releaseUnitCollision,
  releaseUnitRev,
  reusableAndroid,
  shouldCancelSupersededRelease,
  smallValidationKey,
  stepMem,
  checksMemAsk,
  checksWorkerMem,
  systemdJobsForUnits,
  systemdUnitFromCgroup,
  validationKeyMem,
  pairIpv6FailureIndexes,
  parseMigrationEntries,
  migrationHistoryViolations,
  parseLaneProbe,
  laneEligibleHosts,
  laneSubmission,
  laneQueueMinutes,
  laneActualHost,
  archiveDownloadHosts,
  parseLiveMigrationEntries,
  archiveCacheKeyParts,
  DETACHED_ENV_NAMES,
  publicationBegun,
  pendingForkLaneIds,
  workspaceReapable,
} = NodeModule.createRequire(import.meta.url)("./selection.cjs");

interface BuildResult {
  readonly imageId: string;
  readonly tag: string;
  readonly sha: string;
  readonly version: string;
  readonly outDir: string;
  readonly files: ReadonlyArray<string>;
}

/**
 * The fork's tools (fork/tools) travel in the release archive, under tools/ in its
 * root, so a host that runs the release has one copy of each: the Nix package unpacks
 * the archive into libexec/t3, so they land in libexec/t3/tools. The node ones need
 * node and the python one python3; neither is in the archive.
 */
function shippedTools(repo: string): ReadonlyArray<string> {
  return NodeFS.readdirSync(NodePath.join(repo, "fork/tools"))
    .filter((name) => /\.(cjs|py)$/.test(name) && !name.endsWith(".test.cjs"))
    .slice()
    .sort();
}

function extractedRoot(scratch: string): string {
  const [root] = NodeFS.readdirSync(scratch);
  if (root === undefined) throw new Error("the archive was empty");
  return NodePath.join(scratch, root);
}

/** Copies fork/tools into the staged archive root before smoking and compression. */
function stageToolsIntoDir(root: string, repo: string): void {
  const dest = NodePath.join(root, "tools");
  NodeFS.mkdirSync(dest);
  for (const name of shippedTools(repo)) {
    NodeFS.copyFileSync(NodePath.join(repo, "fork/tools", name), NodePath.join(dest, name));
    NodeFS.chmodSync(NodePath.join(dest, name), 0o755);
  }
}

/** Every tool is in the staged directory and executable, and two of them run from it. */
function smokeToolsInDir(root: string, repo: string): void {
  const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-tools-smoke-"));
  try {
    const tools = NodePath.join(root, "tools");
    for (const name of shippedTools(repo)) {
      const file = NodePath.join(tools, name);
      if (!NodeFS.existsSync(file)) throw new Error(`tools smoke: ${name} is not in the archive`);
      if ((NodeFS.statSync(file).mode & 0o111) === 0) {
        throw new Error(`tools smoke: ${name} is not executable`);
      }
    }
    const usage = NodeChildProcess.spawnSync(
      "python3",
      [NodePath.join(tools, "t3-restart-when-idle.py"), "--help"],
      { encoding: "utf8" },
    );
    if (usage.status !== 0 || !usage.stdout.includes("Usage: t3-restart-when-idle")) {
      throw new Error(
        `tools smoke: t3-restart-when-idle --help exited ${usage.status}\n${usage.stdout}${usage.stderr}`,
      );
    }
    const settings = NodePath.join(scratch, "settings.json");
    const rules = NodePath.join(scratch, "rules.md");
    run("node", [NodePath.join(tools, "t3-instruction-files.cjs"), settings, rules]);
    const synced = (
      JSON.parse(NodeFS.readFileSync(settings, "utf8")) as { agentInstructionFiles?: unknown }
    ).agentInstructionFiles;
    if (JSON.stringify(synced) !== JSON.stringify([rules])) {
      throw new Error(`tools smoke: t3-instruction-files wrote ${JSON.stringify(synced)}`);
    }
    log(
      `Tools in the archive: ${shippedTools(repo).join(", ")}; --help and instruction sync ran from it.`,
    );
  } finally {
    NodeFS.rmSync(scratch, { recursive: true, force: true });
  }
}

// Sends terminal gate/release failures to the host's GlitchTip intake without failing the run itself.
const ERROR_REPORTING_DSN_ENV = "T3CODE_ERROR_REPORTING_DSN";
const ERROR_REPORTING_DSN_FILE = NodePath.join(
  NodeOS.homedir(),
  ".local/state/glitchtip/dsn/t3code",
);
let releaserFailureReported = false;

function readReleaserDsn(): string | null {
  const fromEnv = process.env[ERROR_REPORTING_DSN_ENV]?.trim();
  if (fromEnv) return fromEnv;
  try {
    const fromFile = NodeFS.readFileSync(ERROR_REPORTING_DSN_FILE, "utf8").trim();
    return fromFile === "" ? null : fromFile;
  } catch {
    return null;
  }
}

function envelopeUrlForDsn(dsn: string): string | null {
  try {
    const url = new URL(dsn);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username === "") return null;
    const segments = url.pathname.split("/").filter((segment) => segment !== "");
    const projectId = segments.pop();
    if (!projectId) return null;
    const prefix = segments.length === 0 ? "" : `/${segments.join("/")}`;
    const key = encodeURIComponent(decodeURIComponent(url.username));
    return `${url.protocol}//${url.host}${prefix}/api/${projectId}/envelope/?sentry_key=${key}&sentry_version=7`;
  } catch {
    return null;
  }
}

async function reportReleaserFailure(input: {
  readonly kind: string;
  readonly message: string;
  readonly fingerprint: ReadonlyArray<string>;
  readonly tags?: Readonly<Record<string, string>>;
}): Promise<void> {
  const dsn = readReleaserDsn();
  if (!dsn) return;
  const endpoint = envelopeUrlForDsn(dsn);
  if (!endpoint) return;
  const eventId = NodeCrypto.randomUUID().replaceAll("-", "");
  const envelope =
    `${JSON.stringify({ event_id: eventId, sent_at: new Date().toISOString() })}\n` +
    `${JSON.stringify({ type: "event" })}\n` +
    `${JSON.stringify({
      event_id: eventId,
      level: "error",
      platform: "node",
      server_name: NodeOS.hostname(),
      timestamp: Date.now() / 1000,
      message: input.message.slice(0, 500),
      fingerprint: input.fingerprint,
      tags: { surface: "fork-releaser", kind: input.kind, ...input.tags },
    })}\n`;
  try {
    await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-sentry-envelope" },
      body: envelope,
      signal: AbortSignal.timeout(5000),
    });
  } catch (error) {
    console.error(
      `[fork-release] could not report failure to GlitchTip: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function log(message: string): void {
  console.log(`[fork-release ${new Date().toISOString().slice(11, 19)}] ${message}`);
}

function run(
  command: string,
  args: ReadonlyArray<string>,
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): void {
  const result = NodeChildProcess.spawnSync(command, args, { stdio: "inherit", ...options });
  if (result.error) {
    throw new Error(`${command} ${args.join(" ")} failed to start: ${result.error.message}`, {
      cause: result.error,
    });
  }
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} exited with ${result.status ?? result.signal}`);
  }
}

function read(
  command: string,
  args: ReadonlyArray<string>,
  cwd?: string,
  env?: NodeJS.ProcessEnv,
  timeout?: number,
): string {
  return NodeChildProcess.execFileSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    maxBuffer: 64 * 1024 * 1024,
    timeout,
  }).trim();
}

function flags(argv: ReadonlyArray<string>): Map<string, string | true> {
  const out = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) throw new Error(`Unexpected argument ${arg}`);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) out.set(arg.slice(2), true);
    else {
      out.set(arg.slice(2), next);
      i++;
    }
  }
  return out;
}

function stringFlag(values: Map<string, string | true>, name: string, fallback?: string): string {
  const value = values.get(name);
  if (typeof value === "string") return value;
  if (fallback !== undefined) return fallback;
  throw new Error(
    name === "host" ? "--host or FORK_RELEASE_HOST is required" : `--${name} is required`,
  );
}

function sha256(file: string): string {
  return NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(file)).digest("hex");
}

function elapsed(start: number): string {
  const s = Math.round((Date.now() - start) / 1000);
  return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
}

/** Runs a command with its output in `log` only, and answers its exit code. */
function runLogged(
  command: string,
  args: ReadonlyArray<string>,
  options: { cwd: string; env: NodeJS.ProcessEnv; log: string },
): Promise<number> {
  const out = NodeFS.openSync(options.log, "w");
  return new Promise<number>((resolve, reject) => {
    const child = NodeChildProcess.spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", out, out],
    });
    child.on("error", (error) =>
      reject(new Error(`${command} failed to start: ${error.message}`, { cause: error })),
    );
    child.on("exit", (code) => resolve(code ?? 1));
  }).finally(() => NodeFS.closeSync(out));
}

// Evals call real models, so they cost money and answer differently from run to run.
const SUITES_SKIPPED = new Set(["@t3tools/monorepo", "@t3tools/evals"]);
// The server suite runs its files one at a time in one process, since side by side they share
// sqlite and git state; test:cached gives each file its own process and runs them side by side.
const SUITE_COMMANDS: Record<
  string,
  (root: string) => readonly [string, ReadonlyArray<string>, string]
> = {
  t3: (root) => [
    "vp",
    [
      "run",
      "test:cached",
      "--",
      "--concurrency",
      String(Math.min(BUILD_CPUS, NodeOS.availableParallelism())),
      "apps/server",
    ],
    root,
  ],
};
/** Where this run's stage receipts go and the facts they share; the suite plan adds its own. */
interface ReceiptContext {
  readonly dir: string;
  readonly meta: Record<string, unknown>;
}

const ANSI = /\u001b\[[0-9;]*m/g;

function releaseSuites(cwd: string) {
  const packages = JSON.parse(read("pnpm", ["-r", "ls", "--depth", "-1", "--json"], cwd)) as Array<{
    readonly name: string;
    readonly path: string;
  }>;
  return packages.flatMap(({ name, path }) => {
    if (SUITES_SKIPPED.has(name)) return [];
    const manifest = JSON.parse(NodeFS.readFileSync(NodePath.join(path, "package.json"), "utf8"));
    const script: unknown = manifest.scripts?.test;
    return typeof script === "string" ? [{ name, path, script }] : [];
  });
}

function compilerCoveredByClientSuites(
  suites: ReturnType<typeof releaseSuites>,
  env: NodeJS.ProcessEnv,
): boolean {
  const clients = [
    {
      name: "@t3tools/web",
      args: ["--passWithNoTests", "--project", "unit", "--project", "browser"],
    },
    { name: "@t3tools/mobile", args: ["--project", "unit", "--project", "react"] },
  ];
  try {
    for (const { name, args } of clients) {
      const suite = suites.find((item) => item.name === name);
      if (suite?.script !== ["vp", "test", "run", ...args].join(" ") || SUITE_COMMANDS[name]) {
        return false;
      }
      const coverageFile = NodePath.join(suite.path, "src/reactCompilerCoverage.test.ts");
      const files = JSON.parse(
        read("vp", ["test", "list", "--filesOnly", "--json", ...args], suite.path, env),
      ) as Array<{ readonly file: string; readonly projectName: string }>;
      if (!files.some((test) => test.file === coverageFile && test.projectName === "unit")) {
        return false;
      }
    }
    return true;
  } catch (error) {
    log(
      `Could not confirm full compiler coverage: ${String(error)}. Keeping the preflight subset.`,
    );
    return false;
  }
}

/**
 * Runs each workspace test script, with its own log, and returns failures by package and test.
 */
async function runSuites(
  suites: ReturnType<typeof releaseSuites>,
  cwd: string,
  env: NodeJS.ProcessEnv,
  logDir: string,
  receipts: ReceiptContext,
  webProject?: "unit" | "browser",
): Promise<Array<string>> {
  const failures: Array<string> = [];
  for (const { name, path } of suites) {
    const start = Date.now();
    const file = NodePath.join(logDir, `${name.replace(/[@/]/g, "_")}.log`);
    // The full web suite launches Chromium in parallel, which dominates validation memory.
    const testArgs = name === WEB ? ["run", "test", "--maxWorkers=4"] : ["run", "test"];
    const [command, args, dir] =
      name === WEB && webProject
        ? ([
            "vp",
            ["test", "run", "--passWithNoTests", "--project", webProject, "--maxWorkers=4"],
            path,
          ] as const)
        : (SUITE_COMMANDS[name]?.(cwd) ?? ["pnpm", testArgs, path]);
    const code = await runStage({
      stage: name === WEB && webProject ? `${name}:${webProject}` : name,
      command,
      args,
      cwd: dir,
      env,
      log: file,
      root: cwd,
      receiptsDir: receipts.dir,
      meta: receipts.meta,
      // The server command starts many Vitest processes, which read the report folder from the
      // environment; the other suites take the reporter flags.
      ...(SUITE_COMMANDS[name]
        ? { reportEnv: (scratch: string) => ({ T3_TEST_RECEIPT_DIR: scratch }) }
        : {
            reportArgs: (report: string) => [
              "--reporter=default",
              "--reporter=json",
              `--outputFile.json=${report}`,
            ],
          }),
    });
    log(`  ${name}: ${code === 0 ? "passed" : `failed (${code})`} in ${elapsed(start)}`);
    if (code === 0) continue;
    const logText = NodeFS.readFileSync(file, "utf8").replace(ANSI, "");
    const failed = [
      ...new Set(
        logText
          .split("\n")
          .filter((line) => /^\s*FAIL\s/.test(line))
          .map((line) => line.trim().replace(/^FAIL\s+/, "")),
      ),
    ];
    // No-IPv6 workers time out pair.test.ts's IPv6-only case on EADDRNOTAVAIL ::1;
    // rerun that exact case isolated, and clear only its entries, only on a pass.
    const pairIndexes = pairIpv6FailureIndexes(failed);
    let cleared = new Set<number>();
    if (pairIndexes.length > 0 && logText.includes("EADDRNOTAVAIL") && logText.includes("::1")) {
      const rerunLog = NodePath.join(logDir, `${name.replace(/[@/]/g, "_")}-pair-ipv6-rerun.log`);
      log(`  ${name}: pair IPv6 case failed on EADDRNOTAVAIL; rerunning it in a network namespace`);
      let rerunCode = 1;
      try {
        rerunCode = await runStage({
          stage: `${name}:pair-ipv6-rerun`,
          command: "unshare",
          args: [
            "-Urn",
            "sh",
            "-ec",
            'ip link set lo up; exec node_modules/.bin/vp test run apps/server/src/cli/pair.test.ts --maxWorkers=1 -t "publishes an IPv6-only server"',
          ],
          cwd,
          env,
          log: rerunLog,
          root: cwd,
          receiptsDir: receipts.dir,
          meta: receipts.meta,
        });
      } catch {
        rerunCode = 1;
      }
      if (rerunCode === 0) {
        cleared = new Set(pairIndexes);
        log(`  ${name}: pair IPv6 case passed in the namespace (${rerunLog})`);
      }
    }
    const counted = failed.filter((_, index) => !cleared.has(index));
    if (failed.length === 0) failures.push(`${name} exited with ${code} (${file})`);
    else failures.push(...counted.map((test) => `${name}: ${test}`));
  }
  return failures;
}

function suitePlan(
  suites: ReturnType<typeof releaseSuites>,
  values: Map<string, string | true>,
  config: Record<string, string>,
  receipts: ReceiptContext,
) {
  const profile = releaseProfile(values.get("profile"), values.has("full"));
  const fallback = {
    selected: profile === "fast" && !values.has("validate-only") ? [] : suites,
    record: () => undefined,
  };
  try {
    const file = stringFlag(values, "evidence");
    const git = (...args: string[]) => read("git", args);
    const sha = git("rev-parse", "HEAD");
    const clean = () => git("status", "--porcelain", "--untracked-files=normal") === "";
    if (!clean()) throw new Error("generated changes in release worktree");
    const names = suites.map(({ name }) => name).sort();
    // The web browser project passes in a job of its own, so this run never vouches for the web suite.
    const vouched = (passed: string[]) =>
      values.has("browser-elsewhere") ? passed.filter((name) => name !== WEB) : passed;
    const fingerprint = NodeCrypto.createHash("sha256")
      .update(
        JSON.stringify([
          stringFlag(values, "image-id"),
          process.version,
          config,
          stringFlag(values, "base"),
          TOOL_FILES.map((name) => sha256(NodePath.join(HERE, name))),
          sha256(".github/scripts/ci-changes.cjs"),
          suites
            .map(({ name, path, script }) => [name, NodePath.relative(process.cwd(), path), script])
            .sort(),
        ]),
      )
      .digest("hex");
    receipts.meta.inputFingerprint = fingerprint;
    const partial = file + "." + sha;
    const save = (destination: string, passed: string[]) => {
      if (!clean() || git("rev-parse", "HEAD") !== sha) {
        log("Skipping suite evidence for a changed worktree.");
        return;
      }
      const tmp = destination + "." + NodeCrypto.randomUUID();
      NodeFS.writeFileSync(tmp, JSON.stringify({ sha, fingerprint, passed: vouched(passed) }), {
        flag: "wx",
      });
      NodeFS.renameSync(tmp, destination);
      log(`Recorded ${passed.length} passing workspace suites at ${sha}.`);
      if (destination === partial) {
        const key = smallValidationKey(
          names.filter((name) => !vouched(passed).includes(name)),
          fingerprint,
        );
        if (key)
          NodeFS.writeFileSync(NodePath.join(stringFlag(values, "logs"), "validation-key"), key);
      }
    };
    const record = () => {
      save(file, names);
      NodeFS.rmSync(partial, { force: true });
    };
    if (values.has("validate-only") && NodeFS.existsSync(partial)) {
      const { validationSuites } = NodeModule.createRequire(import.meta.url)("./selection.cjs");
      const remaining: string[] = validationSuites(
        names,
        JSON.parse(NodeFS.readFileSync(partial, "utf8")),
        sha,
        fingerprint,
      );
      log(`Validation needs ${remaining.length} of ${names.length} suites at ${sha}.`);
      return {
        selected: suites.filter(({ name }) => remaining.includes(name)),
        validationKey: smallValidationKey(remaining, fingerprint),
        record,
      };
    }
    if (!values.has("validate-only") && profile === "fast") {
      return { selected: [], record: () => save(partial, []) };
    }
    if (profile === "safe" || values.has("validate-only") || !NodeFS.existsSync(file)) {
      return { selected: suites, record };
    }
    try {
      const receipt = JSON.parse(NodeFS.readFileSync(file, "utf8"));
      const require = NodeModule.createRequire(import.meta.url);
      const { selectSuites } = require("./selection.cjs");
      const ci = require(NodePath.resolve(".github/scripts/ci-changes.cjs"));
      const changed = (from: string) => {
        git("merge-base", "--is-ancestor", from, sha);
        const paths = NodeChildProcess.execFileSync(
          "git",
          ["diff", "--name-only", "--no-renames", "-z", from, sha, "--"],
          { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
        );
        return paths ? paths.split("\0").slice(0, -1) : [];
      };
      const runNames: string[] = selectSuites(names, receipt, fingerprint, changed, ci);
      const selected = suites.filter((suite) => runNames.includes(suite.name));
      if (selected.length < suites.length) {
        for (const { name } of suites.filter((suite) => !selected.includes(suite))) {
          writeReusedReceipt(receipts.dir, {
            stage: name,
            meta: receipts.meta,
            reusedFromSha: receipt.sha,
          });
        }
        log(
          `Reusing ${suites.length - selected.length} of ${suites.length} suites from ${receipt.sha}. Running: ${runNames.join(", ") || "none"}.`,
        );
        return {
          selected,
          record: () =>
            save(
              partial,
              selected.map(({ name }) => name),
            ),
        };
      }
    } catch (error) {
      log(`No usable suite evidence: ${String(error)}. Running all suites.`);
    }
    return { selected: suites, record };
  } catch (error) {
    log(`Cannot establish reusable suite evidence: ${String(error)}`);
    return fallback;
  }
}

async function steps(values: Map<string, string | true>): Promise<void> {
  const base = stringFlag(values, "base");
  const version = stringFlag(values, "version");
  const brand = stringFlag(values, "brand");
  const outDir = stringFlag(values, "out");
  const logDir = stringFlag(values, "logs");
  const checkBase = stringFlag(values, "check-base", base);
  const cwd = process.cwd();
  const receipts: ReceiptContext = {
    dir: stringFlag(values, "receipts"),
    meta: {
      tag: stringFlag(values, "tag"),
      sha: read("git", ["rev-parse", "HEAD"], cwd),
      mode: values.has("validate-only") ? "validation" : "gate",
      worker: stringFlag(values, "worker"),
      lease: stringFlag(values, "lease"),
      control: values.has("control") ? stringFlag(values, "control") : null,
      inputFingerprint: null,
    },
  };
  const publicConfig = connectConfig.publicBuildEnv({
    configFile: NodePath.join(cwd, "fork/connect.config.json"),
    envExample: NodePath.join(cwd, ".env.example"),
  });
  const env = {
    ...process.env,
    ...publicConfig,
    CI: "true",
    PATH: `${NodePath.join(cwd, "node_modules/.bin")}:${process.env.PATH ?? ""}`,
  };
  const step = (name: string, command: string, args: ReadonlyArray<string>, extra = {}) => {
    const start = Date.now();
    log(`${name}...`);
    run(command, args, { cwd, env: { ...env, ...extra } });
    log(`${name} done in ${elapsed(start)}`);
  };

  step("Install dependencies", "pnpm", [
    "install",
    "--frozen-lockfile",
    "--store-dir",
    stringFlag(values, "store"),
  ]);
  NodeFS.rmSync(logDir, { recursive: true, force: true });
  NodeFS.mkdirSync(logDir, { recursive: true });

  if (values.has("browser-only")) {
    const web = releaseSuites(cwd).filter(({ name }) => name === WEB);
    const failed = await runSuites(web, cwd, env, logDir, receipts, "browser");
    if (failed.length > 0) throw new Error(`Release gate failed:\n${failed.join("\n")}`);
    log(`Web browser tests passed on CPUs ${stringFlag(values, "cpus", "unknown")}`);
    return;
  }
  const webProject = values.has("browser-elsewhere") ? "unit" : undefined;

  if (!values.has("archive-only")) {
    // Keep suite diagnostics together when changed checks report other failures.
    const failures: Array<string> = [];
    const suites = releaseSuites(cwd);
    if (values.has("validate-only")) {
      const plan = suitePlan(suites, values, publicConfig, receipts);
      if (
        values.has("validation-key") &&
        (!("validationKey" in plan) || plan.validationKey !== stringFlag(values, "validation-key"))
      ) {
        NodeFS.writeFileSync(NodePath.join(logDir, "requeue"), "changed");
        return;
      }
      const failed = await runSuites(plan.selected, cwd, env, logDir, receipts, webProject);
      if (failed.length > 0) {
        throw new Error(`Post-publication validation failed:\n${failed.join("\n")}`);
      }
      plan.record();
      // Deferred from the fast pre-publication gate: knip, lint, and types run here,
      // after publication, with the delta tests already covered by the suites above.
      log("Running deferred check:changed (knip, lint, types) as post-publication validation...");
      run("git", ["merge-base", "--is-ancestor", checkBase, "HEAD"], { cwd, env });
      const deferredArgs = ["run", "check:changed", checkBase, "--skip-tests"];
      if (values.has("check-timeout")) {
        deferredArgs.push("--timeout", stringFlag(values, "check-timeout"));
      }
      const deferred = await runLogged("vp", deferredArgs, {
        cwd,
        env,
        log: NodePath.join(logDir, "check-changed.log"),
      });
      if (deferred !== 0) {
        throw new Error(
          `Post-publication check:changed failed with ${deferred} (${NodePath.join(logDir, "check-changed.log")})`,
        );
      }
      return;
    }
    const checkStart = Date.now();
    const profile = releaseProfile(values.get("profile"), values.has("full"));
    if (profile === "fast") {
      // Fast release: the archive build and its exact-artifact smoke test are the
      // pre-publication gate. check:changed (knip, lint, delta tests) and the
      // workspace suites run afterwards as post-publication validation.
      const plan = suitePlan(suites, values, publicConfig, receipts);
      plan.record();
      log(
        "Fast profile: check:changed and workspace suites deferred to post-publication validation.",
      );
      log(`Prepublication gate passed in ${elapsed(checkStart)}`);
      return;
    }
    log("Check our changes against the base...");
    run("git", ["merge-base", "--is-ancestor", checkBase, "HEAD"], { cwd, env });
    const checkArgs = ["run", "check:changed", checkBase];
    if (values.has("check-timeout")) {
      checkArgs.push("--timeout", stringFlag(values, "check-timeout"));
    }
    if (profile !== "fast") checkArgs.push("--skip-tests");
    if (profile === "safe" && compilerCoveredByClientSuites(suites, env)) {
      checkArgs.push("--skip-react-compiler");
      log("React Compiler coverage is included in the web and mobile suite results.");
    }
    // A flake (timeout, queue starvation, OOM, transport) retries the checks once;
    // a real red stops. Either way the taxonomy is published in the log so the
    // orchestrator following this unit does not have to guess.
    const receiptScratch = NodeFS.mkdtempSync(
      NodePath.join(NodeOS.tmpdir(), "check-changed-receipts-"),
    );
    const checkStarted = new Date();
    const runCheckOnce = () => {
      for (const entry of NodeFS.readdirSync(receiptScratch)) {
        NodeFS.rmSync(NodePath.join(receiptScratch, entry), { recursive: true, force: true });
      }
      return runLogged("vp", checkArgs, {
        cwd,
        env: { ...env, T3_TEST_RECEIPT_DIR: receiptScratch },
        log: NodePath.join(logDir, "check-changed.log"),
      });
    };
    let check: number;
    try {
      check = await runCheckOnce();
      for (let attempt = 0; check !== 0 && attempt < 2; attempt++) {
        const taxonomy = classifyGateFailure({
          exitCode: check,
          logText: NodeFS.readFileSync(NodePath.join(logDir, "check-changed.log"), "utf8"),
        });
        console.log(
          `FORK_GATE_FAILURE ${JSON.stringify({ ...taxonomy, attempt: attempt + 1, exitCode: check })}`,
        );
        if (!taxonomy.retry || attempt === 1) {
          releaserFailureReported = true;
          await reportReleaserFailure({
            kind: "fork-gate-failure",
            message: `FORK_GATE_FAILURE (${taxonomy.kind}, exit ${check}): ${taxonomy.reason}`,
            fingerprint: ["fork-gate-failure", taxonomy.kind],
            tags: {
              sha: String(receipts.meta.sha),
              tag: String(receipts.meta.tag),
              exitCode: String(check),
              attempt: String(attempt + 1),
            },
          });
          break;
        }
        log(`check:changed gate failure classified as flake (${taxonomy.reason}); retrying once.`);
        check = await runCheckOnce();
      }
      const { cases, files, unreadable } = collectResults(receiptScratch, cwd);
      const checkDurationMs = Date.now() - checkStart;
      const cpus = NodeOS.availableParallelism();
      writeReceipt(receipts.dir, {
        ...receipts.meta,
        stage: "check:changed",
        reused: false,
        exitCode: check,
        startedAt: checkStarted.toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: checkDurationMs,
        ...(unreadable.length > 0 ? { unreadableReports: unreadable.length } : {}),
        files,
        cases,
      });
      if (files.length > 0) {
        const timingFile = NodePath.join(logDir, "test-timings.json");
        const report = writeTimingReport(timingFile, {
          meta: receipts.meta,
          stage: "check:changed",
          exitCode: check,
          durationMs: checkDurationMs,
          cpus,
          files,
          unreadableReports: unreadable.length,
        });
        const top = report.slowestFiles.slice(0, 10);
        log(
          `Test timings (${report.totalFiles} files, ${(report.totalFileDurationMs / 1000).toFixed(1)}s sum, ${cpus} CPUs, report: ${timingFile}): ` +
            top
              .map(
                (f: { file: string; durationMs: number }) =>
                  `${f.file}=${(f.durationMs / 1000).toFixed(1)}s`,
              )
              .join(", "),
        );
        console.log(
          `FORK_GATE_TIMINGS ${JSON.stringify({
            stage: "check:changed",
            cpus,
            durationMs: checkDurationMs,
            totalFiles: report.totalFiles,
            totalFileDurationMs: report.totalFileDurationMs,
            report: timingFile,
            slowestFiles: report.slowestFiles.slice(0, 15),
          })}`,
        );
      }
    } finally {
      NodeFS.rmSync(receiptScratch, { recursive: true, force: true });
    }
    if (check !== 0) {
      const taxonomy = classifyGateFailure({
        exitCode: check,
        logText: NodeFS.readFileSync(NodePath.join(logDir, "check-changed.log"), "utf8"),
      });
      log(
        `Gate failure taxonomy: kind=${taxonomy.kind} retry=${taxonomy.retry} reason=${taxonomy.reason}` +
          (taxonomy.files.length > 0 ? ` files=${taxonomy.files.join(",")}` : ""),
      );
    }
    const asked = /give a run of this change at least (\d+) GiB/.exec(
      NodeFS.readFileSync(NodePath.join(logDir, "check-changed.log"), "utf8").replace(ANSI, ""),
    )?.[1];
    if (asked) {
      const file = NodePath.join(NodePath.dirname(stringFlag(values, "evidence")), CHECK_MEM_FILE);
      const kept: Record<string, number[]> = NodeFS.existsSync(file)
        ? JSON.parse(NodeFS.readFileSync(file, "utf8"))
        : {};
      kept[profile] = [...(kept[profile] ?? []), Number(asked)].slice(-CHECK_MEM_RUNS);
      NodeFS.writeFileSync(file, JSON.stringify(kept));
      log(`check:changed asked for ${asked} GiB.`);
    }
    if (check !== 0) {
      const checkLog = NodePath.join(logDir, "check-changed.log");
      const summary = NodeFS.readFileSync(checkLog, "utf8")
        .replace(ANSI, "")
        .split("check:changed summary");
      const steps = (summary[1] ?? "")
        .split("\n")
        // Each summary line is "  OUTCOME  step  time", its columns split by two spaces.
        .flatMap((line) => {
          const [outcome, step, time] = line.trim().split(/\s{2,}/);
          return outcome === "FAIL" || outcome === "TIMEOUT" ? [`${step}: ${outcome} ${time}`] : [];
        });
      const taxonomy = classifyGateFailure({
        exitCode: check,
        logText: NodeFS.readFileSync(checkLog, "utf8"),
      });
      failures.push(
        ...(steps.length > 0 ? steps : [`exited with ${check}`]).map(
          (step) =>
            `check:changed: ${step} [gate: ${taxonomy.kind}, ${taxonomy.reason}] (${checkLog})`,
        ),
        ...(taxonomy.files.length > 0 ? [`failing files: ${taxonomy.files.join(", ")}`] : []),
      );
      if (steps.some((step) => step.startsWith("format: FAIL"))) {
        throw new Error(`Release gate failed before workspace suites:\n${failures.join("\n")}`);
      }
    }
    log(`Check our changes against the base done in ${elapsed(checkStart)}`);

    const plan = suitePlan(suites, values, publicConfig, receipts);
    failures.push(...(await runSuites(plan.selected, cwd, env, logDir, receipts, webProject)));
    if (failures.length > 0) {
      throw new Error(`Release gate failed:\n${failures.join("\n")}`);
    }
    plan.record();
    log(`Prepublication gate passed in ${elapsed(checkStart)}`);
    return;
  }
  const monitorDir = NodePath.join(NodeOS.tmpdir(), "cli-resource-monitor");
  step("Build resource monitor", "cargo", [
    "build",
    "--locked",
    "--release",
    "--manifest-path",
    "native/resource-monitor/Cargo.toml",
    "--target",
    "x86_64-unknown-linux-gnu",
  ]);
  const cargoTargetDir =
    process.env.CARGO_TARGET_DIR || NodePath.join(cwd, "native/resource-monitor/target");
  NodeFS.mkdirSync(NodePath.join(monitorDir, "linux-x64"), { recursive: true });
  NodeFS.copyFileSync(
    NodePath.join(cargoTargetDir, "x86_64-unknown-linux-gnu/release/t3-resource-monitor"),
    NodePath.join(monitorDir, "linux-x64/t3-resource-monitor"),
  );

  step("Align package versions", "node", ["scripts/update-release-package-versions.ts", version]);
  // The server/web dist cache key covers app trees, lockfile, version,
  // brand and build image only; releaser edits never rebuild the dist.
  // Branding still runs on every build; the cache stores pre-branding dist.
  const distCacheDir = values.has("build-cache") ? stringFlag(values, "build-cache") : undefined;
  const distKey = distCacheDir
    ? NodeCrypto.createHash("sha256")
        .update(
          JSON.stringify({
            inputs: NodeCrypto.createHash("sha256")
              .update(read("git", ["ls-tree", "-r", "HEAD", "--", ...DIST_INPUT_PATHS], cwd))
              .digest("hex"),
            version,
            brand,
            imageId: values.has("image-id") ? stringFlag(values, "image-id") : null,
          }),
        )
        .digest("hex")
    : undefined;
  const distEntry = distKey && distCacheDir ? NodePath.join(distCacheDir, distKey) : undefined;
  const cachedDist =
    distEntry && NodeFS.existsSync(NodePath.join(distEntry, "complete"))
      ? NodePath.join(distEntry, "dist")
      : undefined;
  if (cachedDist) {
    log(`Reusing cached server and web build ${distKey?.slice(0, 12)}`);
    NodeFS.rmSync(NodePath.join(cwd, "apps/server/dist"), { recursive: true, force: true });
    NodeFS.cpSync(cachedDist, NodePath.join(cwd, "apps/server/dist"), { recursive: true });
  } else {
    step("Build server and web client", "vp", ["run", "--filter", "t3", "build"]);
    if (distEntry) {
      const staging = `${distEntry}.tmp-${process.pid}`;
      NodeFS.rmSync(staging, { recursive: true, force: true });
      NodeFS.mkdirSync(staging, { recursive: true });
      NodeFS.cpSync(NodePath.join(cwd, "apps/server/dist"), NodePath.join(staging, "dist"), {
        recursive: true,
      });
      NodeFS.writeFileSync(NodePath.join(staging, "complete"), "");
      try {
        NodeFS.renameSync(staging, distEntry);
      } catch {
        NodeFS.rmSync(staging, { recursive: true, force: true });
      }
    }
  }
  step("Check the build carries our T3 Connect relay", "node", [
    "fork/connect-config.cjs",
    "check-dist",
    "apps/server/dist",
  ]);
  // Upstream's release hands the client between jobs through upload-artifact,
  // which drops hidden folders, so stock archives have no client/.well-known.
  NodeFS.rmSync(NodePath.join(cwd, "apps/server/dist/client/.well-known"), {
    recursive: true,
    force: true,
  });
  step("Apply web client branding", "node", [
    "scripts/apply-web-brand-assets.ts",
    brand,
    "apps/server/dist/client",
  ]);
  const cachedExe = distEntry ? NodePath.join(distEntry, "exe") : undefined;
  if (cachedExe && NodeFS.existsSync(cachedExe)) {
    log(`Reusing cached CLI executable ${distKey?.slice(0, 12)}`);
    NodeFS.mkdirSync(NodePath.join(cwd, "apps/server/dist-exe"), { recursive: true });
    NodeFS.copyFileSync(cachedExe, NodePath.join(cwd, "apps/server/dist-exe/t3"));
  } else {
    step(
      "Build CLI single-executable",
      "node",
      ["apps/server/scripts/cli.ts", "build-exe", "--verbose"],
      { T3CODE_TELEMETRY_CHANNEL: "dev" },
    );
    if (cachedExe) {
      const stagingExe = `${cachedExe}.tmp-${process.pid}`;
      NodeFS.copyFileSync(NodePath.join(cwd, "apps/server/dist-exe/t3"), stagingExe);
      try {
        NodeFS.renameSync(stagingExe, cachedExe);
      } catch {
        NodeFS.rmSync(stagingExe, { force: true });
      }
    }
  }
  NodeFS.rmSync(outDir, { recursive: true, force: true });
  NodeFS.mkdirSync(outDir, { recursive: true });
  const stageRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-cli-stage-"));
  let archiveName: string;
  try {
    step("Stage CLI archive", "node", [
      "scripts/build-cli-archive.ts",
      "--platform",
      "linux",
      "--arch",
      "x64",
      "--version",
      version,
      "--resource-monitor-dir",
      monitorDir,
      "--stage-dir",
      stageRoot,
    ]);
    const staged = extractedRoot(stageRoot);
    const stem = NodePath.basename(staged);
    stageToolsIntoDir(staged, cwd);
    smokeToolsInDir(staged, cwd);
    step("Smoke-test staged CLI archive", "node", [
      "scripts/smoke-cli-archive.ts",
      "--dir",
      staged,
      "--expect-version",
      version,
    ]);
    archiveName = `t3-${version}-linux-x64.tar.gz`;
    step("Compress CLI archive", "tar", [
      "--hard-dereference",
      "--owner=0",
      "--group=0",
      "--numeric-owner",
      // Level 1 gzip: the archive is fetched over LAN/GitHub and hash-verified, so the
      // level-6 size saving costs more publish time (16s measured) than the upload it saves.
      "-I",
      "gzip -1",
      "-cf",
      NodePath.join(outDir, archiveName),
      "-C",
      stageRoot,
      stem,
    ]);
  } finally {
    NodeFS.rmSync(stageRoot, { recursive: true, force: true });
  }
  NodeFS.writeFileSync(
    NodePath.join(outDir, "SHA256SUMS"),
    `${sha256(NodePath.join(outDir, archiveName))}  ${archiveName}\n`,
  );
}

function ensureImage(values: Map<string, string | true>): void {
  const image = stringFlag(values, "image");
  if (!/^localhost\/fork-release-build:[a-f0-9]{16}$/.test(image)) {
    throw new Error("Invalid release image tag");
  }
  if (NodeChildProcess.spawnSync("podman", ["image", "exists", image]).status === 0) return;
  const buildArgs = ["NODE_VERSION", "PNPM_VERSION", "PLAYWRIGHT_VERSION"].flatMap((name) => [
    "--build-arg",
    `${name}=${stringFlag(values, name)}`,
  ]);
  log(`Building image ${image}...`);
  run("podman", [
    "build",
    "--file",
    NodePath.join(HERE, "Containerfile"),
    "--tag",
    image,
    ...buildArgs,
    HERE,
  ]);
}

function releaseImage(packageJson: string, webPackageJson: string) {
  const pkg = JSON.parse(packageJson);
  const webPkg = JSON.parse(webPackageJson);
  const buildArgs = {
    NODE_VERSION: String(pkg.engines.node),
    PNPM_VERSION: String(pkg.packageManager).replace(/^pnpm@/, ""),
    PLAYWRIGHT_VERSION: String(webPkg.devDependencies.playwright),
  };
  const imageHash = NodeCrypto.createHash("sha256")
    .update(NodeFS.readFileSync(NodePath.join(HERE, "Containerfile")))
    .update(JSON.stringify(buildArgs))
    .digest("hex")
    .slice(0, 16);
  return { image: `localhost/fork-release-build:${imageHash}`, imageHash, buildArgs };
}

function cachedReleaseImage(
  host: string,
  podman: string,
  image: string,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    NodeChildProcess.execFile(
      "ssh",
      [
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=3",
        host,
        podman,
        "image",
        "inspect",
        "--format",
        "'{{.Id}}'",
        image,
      ],
      { timeout: 8000, maxBuffer: 4096 },
      (error, stdout) => resolve(error === null ? stdout.trim() : undefined),
    );
  });
}

async function alternateArchiveImage(
  host: string,
  archiveHost: string,
  sha: string,
): Promise<string | undefined> {
  let image: string;
  try {
    const packageAt = (file: string) => read("git", ["show", `${sha}:${file}`], HERE);
    image = releaseImage(packageAt("package.json"), packageAt("apps/web/package.json")).image;
  } catch {
    return undefined;
  }
  const [checkImage, desktopImage] = await Promise.all([
    cachedReleaseImage(host, "podman", image),
    cachedReleaseImage(archiveHost, "/etc/t3-build/bin/podman", image),
  ]);
  return matchingReleaseImage(checkImage, desktopImage) ? desktopImage : undefined;
}

// Newest mtime inside a workspace, or null when it cannot be told (entry
// cap hit, stat failed): the caller then keeps the workspace. A running
// build changes files constantly, so any recent mtime proves liveness
// regardless of pid namespaces.
function newestMtimeMs(root: string): number | null {
  let newest: number | null = null;
  let seen = 0;
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let stat: NodeFS.Stats;
    try {
      stat = NodeFS.lstatSync(current);
    } catch {
      return null;
    }
    newest = newest === null ? stat.mtimeMs : Math.max(newest, stat.mtimeMs);
    if (!stat.isDirectory()) continue;
    let entries: string[];
    try {
      entries = NodeFS.readdirSync(current);
    } catch {
      return null;
    }
    for (const entry of entries) {
      seen += 1;
      if (seen > 200_000) return null;
      stack.push(NodePath.join(current, entry));
    }
  }
  return newest;
}

function build(values: Map<string, string | true>): void {
  const sha = stringFlag(values, "sha");
  const root = NodePath.join(NodeOS.homedir(), "scratch/fork-release");
  const archiveOnly = values.has("archive-only");
  const browserOnly = values.has("browser-only");
  const android = values.has("android");
  const repo = NodePath.join(
    root,
    archiveOnly ? "repo-archive" : browserOnly ? "repo-browser" : android ? "repo-android" : "repo",
  );
  const start = Date.now();

  const builds = NodePath.join(root, "builds");
  NodeFS.mkdirSync(builds, { recursive: true });
  // SIGKILL skips finally. Reclaim only via workspaceReapable: dead owner
  // pid plus 30 minutes without a file change, since the owner pid can sit
  // in a namespace this /proc never shows and pid absence alone deleted
  // live siblings' workspaces under a running install.
  for (const name of NodeFS.readdirSync(builds)) {
    const owner = /^worker-(\d+)-[a-zA-Z0-9]{6}$/.exec(name);
    const legacy = /^[a-f0-9]{12}-(\d{13})$/.exec(name);
    if (owner) {
      if (
        !workspaceReapable({
          pidAlive: NodeFS.existsSync(`/proc/${owner[1]}`),
          newestMtimeMs: newestMtimeMs(NodePath.join(builds, name)),
          nowMs: Date.now(),
        })
      ) {
        continue;
      }
    } else if (!legacy || Date.now() - Number(legacy[1]) <= 24 * 60 * 60 * 1000) {
      continue;
    }
    log(`Removing abandoned release workspace ${name}`);
    NodeFS.rmSync(NodePath.join(builds, name), { recursive: true, force: true });
  }
  // Old workers created standalone homes without an owner PID.
  for (const name of NodeFS.readdirSync(root)) {
    if (!/^home-[a-zA-Z0-9]{6}$/.test(name)) continue;
    const file = NodePath.join(root, name);
    const stat = NodeFS.lstatSync(file, { throwIfNoEntry: false });
    if (stat?.isDirectory() && Date.now() - stat.mtimeMs > 24 * 60 * 60 * 1000) {
      NodeFS.rmSync(file, { recursive: true, force: true });
    }
  }
  const outs = NodePath.join(root, "out");
  for (const name of NodeFS.existsSync(outs) ? NodeFS.readdirSync(outs) : []) {
    const file = NodePath.join(outs, name);
    const stat = NodeFS.lstatSync(file, { throwIfNoEntry: false });
    if (stat && Date.now() - stat.mtimeMs > 24 * 60 * 60 * 1000) {
      NodeFS.rmSync(file, { recursive: true, force: true });
    }
  }
  // One Android build per commit on this host: a racing rerun waits here, then reuses the
  // receipt the first build wrote instead of building the same APKs again. The receipt is
  // written last inside the lock, so a killed build leaves nothing to reuse.
  const cache = NodePath.join(root, "cache");
  if (archiveOnly && !values.has("archive-locked")) {
    NodeFS.mkdirSync(cache, { recursive: true });
    run("flock", [
      NodePath.join(cache, `archive-${sha.slice(0, 12)}.lock`),
      process.execPath,
      ...process.argv.slice(1),
      "--archive-locked",
    ]);
    return;
  }
  if (android && !values.has("android-locked")) {
    NodeFS.mkdirSync(cache, { recursive: true });
    run("flock", [
      NodePath.join(cache, `android-${sha.slice(0, 12)}.lock`),
      process.execPath,
      NodeURL.fileURLToPath(import.meta.url),
      "build",
      "--android",
      "--sha",
      sha,
      "--android-locked",
    ]);
    return;
  }
  if (!NodeFS.existsSync(repo)) {
    run("git", ["clone", "--filter=blob:none", "--no-checkout", REPO_URL, repo]);
  }
  // Tags too: the base is the upstream release tag main is rebased onto.
  run("git", ["-C", repo, "fetch", "--force", "--tags", "--quiet", "origin", "main", sha]);

  run("git", ["-C", repo, "worktree", "prune"]);
  const workspace = NodeFS.mkdtempSync(NodePath.join(builds, `worker-${process.pid}-`));
  const worktree = NodePath.join(workspace, "checkout");
  try {
    run("git", ["-C", repo, "worktree", "add", "--no-checkout", "--detach", worktree, sha]);
    run("git", ["-C", worktree, "sparse-checkout", "set", "--no-cone", "/*", "!/.repos/"]);
    run("git", ["-C", worktree, "reset", "--hard", "--quiet", sha]);
    buildCheckout(values, root, worktree, start);
  } finally {
    try {
      if (NodeFS.existsSync(NodePath.join(worktree, ".git"))) {
        run("git", ["-C", repo, "worktree", "remove", "--force", worktree]);
      }
    } finally {
      NodeFS.rmSync(workspace, { recursive: true, force: true });
    }
  }
}

function buildCheckout(
  values: Map<string, string | true>,
  root: string,
  worktree: string,
  start: number,
): void {
  const sha = stringFlag(values, "sha");
  const archiveOnly = values.has("archive-only");
  const browserOnly = values.has("browser-only");
  const cache = NodePath.join(root, "cache");
  const git = (...args: ReadonlyArray<string>) => read("git", ["-C", worktree, ...args]);
  if (values.has("android")) {
    // The Android apps build on the host, where the SDK and the signing key are.
    const outDir = NodePath.join(
      root,
      "out",
      `android-${sha.slice(0, 12)}-${NodeCrypto.randomUUID()}`,
    );
    // A later commit gets a higher versionCode, so each release installs over the one before.
    const versionCode = String(Math.floor(Number(git("log", "-1", "--format=%ct", "HEAD")) / 60));
    // Inside the per-commit lock: a build that raced this one may have finished and left its
    // receipt since the caller last looked. Reuse only the exact build of this commit; the
    // caller's finally removes the worktree either way.
    const outs = NodePath.join(root, "out");
    const kept = (NodeFS.existsSync(outs) ? NodeFS.readdirSync(outs) : [])
      .filter((name) => name.startsWith(`android-${sha.slice(0, 12)}-`))
      .map((name) => {
        try {
          return NodeFS.readFileSync(NodePath.join(outs, name, ANDROID_RECEIPT), "utf8");
        } catch {
          return "";
        }
      })
      .join("\n");
    // Reuse only under the current toolchain and only while the staged bytes still hash to the
    // receipt; anything unverifiable (unknown tooling, missing or corrupt APK) rebuilds.
    let toolchainSha256: string | null = null;
    let gradleWrappers: { mobile: string; nitro: string } | null = null;
    let buildScripts: { mobile: string; nitro: string } | null = null;
    try {
      const line = read(process.execPath, [
        NodePath.join(HERE, "android.ts"),
        "--toolchain",
        worktree,
      ])
        .split("\n")
        .find((entry) => entry.startsWith(TOOLCHAIN_PREFIX));
      const parsed = JSON.parse(line?.slice(TOOLCHAIN_PREFIX.length) ?? "null") as {
        toolchainSha256?: unknown;
        gradleWrappers?: { mobile?: unknown; nitro?: unknown };
        buildScripts?: { mobile?: unknown; nitro?: unknown };
      };
      const hex64 = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
      if (hex64(parsed.toolchainSha256)) toolchainSha256 = parsed.toolchainSha256 as string;
      const wrappers = parsed.gradleWrappers;
      if (wrappers && hex64(wrappers.mobile) && hex64(wrappers.nitro)) {
        gradleWrappers = { mobile: wrappers.mobile as string, nitro: wrappers.nitro as string };
      }
      const scripts = parsed.buildScripts;
      if (scripts && hex64(scripts.mobile) && hex64(scripts.nitro)) {
        buildScripts = { mobile: scripts.mobile as string, nitro: scripts.nitro as string };
      }
    } catch {
      toolchainSha256 = null;
      gradleWrappers = null;
      buildScripts = null;
    }
    // Hash every candidate receipt in its own directory; a missing directory or file simply
    // leaves that candidate unverified, and another candidate can still be reused.
    const staged: Record<string, string> = {};
    for (const candidate of androidReceiptCandidates(kept, sha, ANDROID_PREFIX, APK_PREFIX)) {
      for (const file of candidate.files) {
        try {
          staged[`${candidate.outDir}/${file.name}`] = NodeCrypto.createHash("sha256")
            .update(NodeFS.readFileSync(NodePath.join(candidate.outDir, file.name)))
            .digest("hex");
        } catch {
          // Missing staged APK: its absence from `staged` rejects that candidate below.
        }
      }
    }
    const reused: string | undefined = reusableAndroid(
      kept,
      sha,
      ANDROID_PREFIX,
      APK_PREFIX,
      {
        versionCode: Number(versionCode),
        certificateSha256: FORK_CERTIFICATE_SHA256,
        toolchainSha256,
        gradleWrappers,
        buildScripts,
      },
      staged,
    );
    if (reused) {
      log(`Reusing the signed Android apps built earlier for ${sha}.`);
      console.log(reused);
      return;
    }
    run(process.execPath, [
      NodePath.join(HERE, "android.ts"),
      worktree,
      versionCode,
      outDir,
      String(WORKER_CPUS),
    ]);
    log(`Built the Android apps of ${sha} in ${elapsed(start)}`);
    const line = ANDROID_PREFIX + JSON.stringify({ sha, outDir });
    // Written last, so a receipt names only a build that finished; a rerun of the commit reuses it.
    NodeFS.appendFileSync(NodePath.join(outDir, "apks.txt"), `${line}\n`);
    NodeFS.renameSync(NodePath.join(outDir, "apks.txt"), NodePath.join(outDir, ANDROID_RECEIPT));
    console.log(line);
    return;
  }
  const base = git(
    "describe",
    "--tags",
    "--abbrev=0",
    "--match",
    "v[0-9]*.[0-9]*.[0-9]*",
    "--exclude",
    "*-preview*",
    "HEAD",
  );
  const version = base.slice(1);
  const tag = `fork-${base}-${git("rev-parse", "--short=7", "HEAD")}`;
  const brand = base.includes("-nightly.") ? "nightly" : "production";
  log(`${sha} is ${tag} (base ${base}, brand ${brand})`);

  const { image, imageHash, buildArgs } = releaseImage(
    NodeFS.readFileSync(NodePath.join(worktree, "package.json"), "utf8"),
    NodeFS.readFileSync(NodePath.join(worktree, "apps/web/package.json"), "utf8"),
  );
  const requiredImage = values.get("required-image");
  if (
    requiredImage === undefined &&
    NodeChildProcess.spawnSync("podman", ["image", "exists", image]).status !== 0
  ) {
    NodeFS.mkdirSync(cache, { recursive: true });
    run("flock", [
      NodePath.join(cache, `image-${imageHash}.lock`),
      process.execPath,
      NodeURL.fileURLToPath(import.meta.url),
      "ensure-image",
      "--image",
      image,
      ...Object.entries(buildArgs).flatMap(([name, value]) => [`--${name}`, value]),
    ]);
  }

  const runName = `${tag}-${NodeCrypto.randomUUID()}${archiveOnly ? "-archive" : browserOnly ? "-browser" : "-checks"}`;
  const outDir = NodePath.join(root, "out", runName);
  const logs = NodePath.join(root, "logs", runName);
  const imageId = read("podman", ["image", "inspect", "--format", "{{.Id}}", image]);
  if (!/^(?:sha256:)?[a-f0-9]{64}$/.test(imageId)) {
    throw new Error("Missing release image ID");
  }
  if (requiredImage !== undefined && imageId !== requiredImage) {
    throw new Error("Archive worker image changed before the build");
  }
  // The archive carries the version, image, tool and build-input digests, never the
  // revision: a revision that touches none of those rebuilds byte-identical bytes, so
  // its key matches and the verified archive is reused instead of rebuilt (measured
  // build steps alone ran about 110s on the last publish).
  const archiveKey =
    archiveOnly && !browserOnly && !values.has("validate-only")
      ? NodeCrypto.createHash("sha256")
          .update(
            JSON.stringify({
              inputs: NodeCrypto.createHash("sha256")
                .update(git("ls-tree", "-r", "HEAD", "--", ...BUILD_INPUT_PATHS))
                .digest("hex"),
              version,
              brand,
              imageId,
              buildArgs,
              profile: releaseProfile(values.get("profile"), values.has("full")),
              tools: [...TOOL_FILES, "../connect-config.cjs"].map((name) => [
                name,
                sha256(NodePath.join(HERE, name)),
              ]),
            }),
          )
          .digest("hex")
      : undefined;
  const archiveName = `t3-${version}-linux-x64.tar.gz`;
  if (archiveKey) {
    const prior = reusableArchive(root, archiveKey, archiveName, log);
    if (prior) {
      log(
        `Reusing verified archive for ${tag} from ${NodePath.basename(prior)} in ${elapsed(start)}`,
      );
      console.log(
        RESULT_PREFIX +
          JSON.stringify({
            sha,
            tag,
            version,
            imageId,
            outDir: prior,
            files: ["SHA256SUMS", archiveName],
          }),
      );
      return;
    }
  }
  for (const dir of ["pnpm-store", "cargo-registry", "cargo-git", "cargo-target", "webdist"]) {
    NodeFS.mkdirSync(NodePath.join(cache, dir), { recursive: true });
  }
  // keep-id builds as this user like the runner's: root writes through file modes, so
  // tests of read-only installs would see them writable. HOME is not in the image.
  // The root is mounted at its own path so the worktree's .git link resolves.
  // --cgroups=disabled keeps the build inside heavy-queue's unit and its memory cap.
  const allowed = NodeFS.readFileSync("/proc/self/status", "utf8").match(
    /^Cpus_allowed_list:\s*(.+)$/m,
  )?.[1];
  if (!allowed) throw new Error("Missing CPU affinity for the release worker.");
  // A timing job holds heavy-queue's kept cores, which it names; its affinity can be wider.
  const cpuList = (browserOnly && process.env.HEAVY_QUEUE_TIMING_CPUS) || allowed;
  if (browserOnly && !process.env.HEAVY_QUEUE_TIMING_CPUS) {
    log("No kept cores named for the browser job; using its whole affinity.");
  }
  const targetCpus = browserOnly ? BUILD_CPUS : Math.max(BUILD_CPUS, NodeOS.availableParallelism());
  const batchCpus = cpuList
    .split(",")
    .flatMap((range) => {
      const [first, last = first] = range.split("-").map(Number);
      return Array.from({ length: last! - first! + 1 }, (_, offset) => first! + offset);
    })
    .slice(0, targetCpus)
    .join(",");
  log(
    `${browserOnly ? "Browser tests" : "Batch build"} on CPUs ${batchCpus} in ${NodeFS.readFileSync("/proc/self/cgroup", "utf8").trim()}`,
  );
  pruneReceipts(NodePath.join(root, "receipts"), RECEIPT_DAYS);
  const home = NodePath.join(NodePath.dirname(worktree), "home");
  NodeFS.mkdirSync(home, { mode: 0o700 });
  try {
    run("podman", [
      "run",
      "--rm",
      "--pull=never",
      "--cgroups=disabled",
      "--userns=keep-id",
      // An init reaps orphans as the runner's does, so a killed background process is gone.
      "--init",
      "--env",
      `HOME=${home}`,
      ...(archiveOnly ? ["--env", "CARGO_TARGET_DIR=/opt/cargo/target"] : []),
      "--volume",
      `${root}:${root}`,
      "--volume",
      `${HERE}:/tool:ro`,
      // release.ts requires "../connect-config.cjs", which resolves to / inside the container.
      "--volume",
      `${NodePath.join(HERE, "../connect-config.cjs")}:/connect-config.cjs:ro`,
      "--volume",
      `${NodePath.join(cache, "cargo-registry")}:/opt/cargo/registry`,
      "--volume",
      `${NodePath.join(cache, "cargo-git")}:/opt/cargo/git`,
      ...(archiveOnly
        ? ["--volume", `${NodePath.join(cache, "cargo-target")}:/opt/cargo/target`]
        : []),
      "--workdir",
      worktree,
      imageId,
      // Inside the container: podman does not hand the host's CPU affinity to it.
      "taskset",
      "--cpu-list",
      batchCpus,
      "node",
      "/tool/release.ts",
      "steps",
      "--base",
      base,
      "--version",
      version,
      "--brand",
      brand,
      ...(values.has("check-base") ? ["--check-base", stringFlag(values, "check-base")] : []),
      ...(values.has("check-timeout")
        ? ["--check-timeout", stringFlag(values, "check-timeout")]
        : []),
      "--out",
      outDir,
      "--logs",
      logs,
      "--receipts",
      NodePath.join(root, "receipts", tag),
      "--tag",
      tag,
      "--worker",
      NodeOS.hostname(),
      "--lease",
      NodeFS.readFileSync("/proc/self/cgroup", "utf8").trim(),
      ...(values.has("control") ? ["--control", stringFlag(values, "control")] : []),
      ...(values.has("validation-key")
        ? ["--validation-key", stringFlag(values, "validation-key")]
        : []),
      "--image-id",
      imageId,
      "--evidence",
      NodePath.join(cache, "full-suite-evidence.json"),
      "--profile",
      releaseProfile(values.get("profile"), values.has("full")),
      ...(archiveOnly ? ["--archive-only"] : []),
      ...(browserOnly ? ["--browser-only", "--cpus", batchCpus] : []),
      ...(values.has("browser-elsewhere") ? ["--browser-elsewhere"] : []),
      ...(values.has("validate-only") ? ["--validate-only"] : []),
      // Under the mounted root, so pnpm hard-links from the store instead of copying across mounts.
      "--store",
      NodePath.join(cache, "pnpm-store"),
      ...(archiveOnly ? ["--build-cache", NodePath.join(cache, "webdist")] : []),
    ]);
  } finally {
    NodeFS.rmSync(home, { recursive: true, force: true });
  }
  if (browserOnly) {
    console.log(BROWSER_PREFIX + JSON.stringify({ sha, imageId }));
    return;
  }
  if (values.has("validate-only")) {
    console.log(GATE_PREFIX + JSON.stringify({ sha, imageId }));
    if (NodeFS.existsSync(NodePath.join(logs, "requeue"))) {
      console.log(REQUEUE);
      return;
    }
    log(`Full validation passed for ${sha} in ${elapsed(start)}`);
    return;
  }
  if (!archiveOnly) {
    const keyFile = NodePath.join(logs, "validation-key");
    const result = {
      sha,
      imageId,
      ...(NodeFS.existsSync(keyFile)
        ? { validationKey: NodeFS.readFileSync(keyFile, "utf8") }
        : {}),
    };
    console.log(GATE_PREFIX + JSON.stringify(result));
    return;
  }
  const result: BuildResult = {
    imageId,
    tag,
    sha,
    version,
    outDir,
    files: NodeFS.readdirSync(outDir),
  };
  if (archiveKey) recordArchive(root, runName, archiveKey, archiveName);
  log(`Built ${tag} in ${elapsed(start)}`);
  console.log(RESULT_PREFIX + JSON.stringify(result));
}

/**
 * Memory asks from the build host: check:changed's own measure for the checks, the peaks
 * heavy-queue recorded for the other steps. Every ask is held at what heavy-queue's batch slice
 * holds there, since heavy-queue refuses a larger ask outright.
 */
function hostMemoryAsks(host: string | undefined, profile: string) {
  const section = "FORK_RELEASE_SECTION";
  const result = host
    ? NodeChildProcess.spawnSync(
        "ssh",
        [
          host,
          [
            "systemctl show batch.slice -p MemoryMax --value",
            `echo ${section}`,
            `cat scratch/fork-release/cache/${CHECK_MEM_FILE}`,
            `echo ${section}`,
            `grep '"label":"fork-' /var/lib/heavy-queue/runs.jsonl | tail -n 500`,
            `echo ${section}`,
            "systemctl show batch.slice -p CPUQuotaPerSecUSec --value",
          ].join("; "),
        ],
        { encoding: "utf8", timeout: 30_000 },
      )
    : undefined;
  const [ceilingText = "", checkText = "", runsText = "", cpuQuotaText = ""] = (
    result?.stdout ?? ""
  ).split(`${section}\n`);
  const ceiling = askCeiling(ceilingText);
  // Fast-profile checks are install plus the scoped gate (suites deferred); measured
  // admission waits at an 8-core ask exceeded the work itself, so cap fast at 6.
  const checksCpu = checksCpuAsk(
    cpuAskCeiling(cpuQuotaText),
    profile === "fast" ? 6 : MAX_CHECKS_CPUS,
    profile === "fast" ? 6 : BUILD_CPUS,
  );
  let asked: number[] = [];
  try {
    asked = JSON.parse(checkText)[profile] ?? [];
  } catch {
    // No run has recorded a measure yet, or the host did not answer.
  }
  if (asked.length === 0) {
    log(
      `No recorded check:changed memory for the ${profile} profile; reserving ${CHECK_MEM_FALLBACK} GiB.`,
    );
  }
  const records = runsText.split("\n").flatMap((line) => {
    try {
      return [
        JSON.parse(line) as {
          label?: string;
          peakGB?: number;
          memoryLimitGiB?: number;
          code?: number;
          oomScope?: string;
        },
      ];
    } catch {
      return [];
    }
  });
  const checks = checksMemAsk(records, asked, CHECK_MEM_FALLBACK, ceiling);
  if (checks > ceiling) {
    log(`check:changed asked for ${checks} GiB; a step on ${host} asks ${ceiling} GiB at most.`);
  }
  const asks = {
    checks: String(Math.min(checks, ceiling)),
    checksCpu,
    archive: String(stepMem(records, "archive", FIRST_MEM.archive, ceiling)),
    browser: String(stepMem(records, "browser", FIRST_MEM.browser, ceiling)),
    android: String(stepMem(records, "android", FIRST_MEM.android, ceiling)),
  };
  log(
    `Memory asks in GiB: checks ${asks.checks}, archive ${asks.archive}, browser ${asks.browser}, Android ${asks.android}; checks CPU ask: ${asks.checksCpu}.`,
  );
  return asks;
}

function heavyHostNode(host: string): string {
  const nodes = read("ssh", [host, "ls -d /nix/store/*-nodejs-*/bin/node"])
    .split("\n")
    .map((path) => ({ path, version: /-nodejs-(?:slim-)?(\d+)\.(\d+)\.(\d+)/.exec(path) }))
    .filter((n) => n.version !== null)
    .map((n) => ({ path: n.path, v: n.version!.slice(1).map(Number) }))
    .filter((n) => n.v[0]! >= 24)
    .slice()
    .sort((a, b) => b.v[0]! - a.v[0]! || b.v[1]! - a.v[1]! || b.v[2]! - a.v[2]!);
  if (nodes.length === 0) throw new Error(`No Node.js 24 or newer in ${host}'s Nix store`);
  return nodes[0]!.path;
}

function resolveSha(rev: string): string {
  if (/^[0-9a-f]{40}$/.test(rev)) return rev;
  const lines = read("git", [
    "ls-remote",
    REPO_URL,
    `refs/heads/${rev}`,
    `refs/tags/${rev}`,
    `refs/tags/${rev}^{}`,
  ])
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const byRef = new Map<string, string>();
  for (const line of lines) {
    const [hash, ref] = line.split(/\s+/);
    if (hash && ref) byRef.set(ref, hash);
  }
  const sha =
    byRef.get(`refs/heads/${rev}`) ??
    byRef.get(`refs/tags/${rev}^{}`) ??
    byRef.get(`refs/tags/${rev}`);
  if (!sha) throw new Error(`${rev} not found on ${REPO}`);
  return sha;
}

function previousCliCheckBase(target: string): string {
  const readRelease = (command: string, args: ReadonlyArray<string>) =>
    read(command, args, undefined, { ...process.env, GIT_TERMINAL_PROMPT: "0" }, 30_000);
  let release: { tagName?: string };
  let refs: string;
  let sums: string;
  try {
    release = JSON.parse(
      readRelease("gh", ["release", "view", "--repo", REPO, "--json", "tagName,isDraft,assets"]),
    );
    if (
      !release ||
      typeof release.tagName !== "string" ||
      !/^fork-v\d+\.\d+\.\d+(?:-[\w.]+)?-[a-f0-9]{7,40}$/.test(release.tagName)
    ) {
      throw new Error("latest release is not a CLI archive");
    }
    const tagRef = `refs/tags/${release.tagName}`;
    refs = readRelease("git", ["ls-remote", REPO_URL, tagRef, `${tagRef}^{}`]);
    sums = readRelease("gh", [
      "release",
      "download",
      release.tagName,
      "--repo",
      REPO,
      "--pattern",
      "SHA256SUMS",
      "--output",
      "-",
    ]);
  } catch (error) {
    throw new Error(
      "Could not read the previous CLI release. Pass --check-base with an explicit ancestor",
      { cause: error },
    );
  }
  return publishedCliCheckBase({
    release,
    refs,
    sums,
    target,
    isAncestor: (base: string, head: string) =>
      NodeChildProcess.spawnSync("git", ["merge-base", "--is-ancestor", base, head], {
        stdio: "ignore",
        timeout: 10_000,
      }).status === 0,
  });
}

function findAndroidSkipReason(target: string): string | undefined {
  const repoRoot = NodePath.resolve(HERE, "../..");
  try {
    const releases = JSON.parse(
      read(
        "gh",
        ["api", `repos/${REPO}/releases?per_page=20`],
        repoRoot,
        { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        30_000,
      ),
    );
    const prev: { tag: string; sha: string } | undefined = latestAndroidReleaseBase({
      releases,
      target,
      isAncestor: (base: string, head: string) =>
        NodeChildProcess.spawnSync("git", ["merge-base", "--is-ancestor", base, head], {
          cwd: repoRoot,
          stdio: "ignore",
          timeout: 10_000,
        }).status === 0,
    });
    if (!prev) return undefined;
    const raw = NodeChildProcess.execFileSync(
      "git",
      ["diff", "--name-only", "--no-renames", "-z", prev.sha, target, "--"],
      { cwd: repoRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 10_000 },
    );
    const changed = raw ? raw.split("\0").slice(0, -1) : [];
    const ci = NodeModule.createRequire(import.meta.url)("../../.github/scripts/ci-changes.cjs");
    const packages = ci.readWorkspace();
    if (!androidInputsChanged(changed, packages)) {
      return `no mobile inputs changed since ${prev.tag}`;
    }
  } catch (error) {
    log(
      `Could not check previous Android releases: ${error instanceof Error ? error.message : String(error)}. Building Android APKs.`,
    );
  }
  return undefined;
}

// Set inside the release's own unit to the file its exit code goes to.
const EXIT_FILE_ENV = "FORK_RELEASE_EXIT_FILE";
const WATCH_INTERVAL_MS = 5000;

const connectorFile = "t3-relay-connector.mjs";

function bundleConnector(): void {
  const cwd = "fork/relay";
  const pnpm = "pnpm@10.12.1";
  run("corepack", [pnpm, "install", "--frozen-lockfile", "--ignore-workspace"], { cwd });
  run(process.execPath, ["--test", "flow.test.mjs"], { cwd });
  run(
    "corepack",
    [
      pnpm,
      "dlx",
      "esbuild@0.25.0",
      "connector.mjs",
      "--bundle",
      "--platform=node",
      "--format=esm",
      "--target=node22",
      `--outfile=../../${connectorFile}`,
      "--banner:js=import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
    ],
    { cwd },
  );
  run(process.execPath, [
    "--input-type=module",
    "-e",
    `import { crypto, startEdge } from './${connectorFile}'; if (!crypto || typeof startEdge !== 'function') process.exit(1)`,
  ]);
  NodeFS.writeFileSync("SHA256SUMS", `${sha256(connectorFile)}  ${connectorFile}\n`);
}

function releaseConnector(
  host: string | undefined,
  sha: string,
  mem: string,
  dryRun: boolean,
): void {
  const tag = `connector-${sha.slice(0, 7)}`;
  const cwd = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-connector-"));
  try {
    const source = NodePath.join(cwd, "source.tar");
    run("git", ["archive", "--output", source, sha, "fork/relay"], {
      cwd: NodePath.resolve(HERE, "../.."),
    });
    run("tar", ["-xf", source], { cwd });
    NodeFS.unlinkSync(source);
    NodeFS.mkdirSync(NodePath.join(cwd, "tool"));
    for (const name of ["release.ts", "selection.cjs", "receipts.cjs", "../connect-config.cjs"]) {
      NodeFS.copyFileSync(NodePath.join(HERE, name), NodePath.join(cwd, "tool", name));
    }
    run(
      "remote-run",
      [
        // A host named for a release is a pin: its image cache, key and outputs live there.
        ...(host ? ["--host", host, "--stay"] : []),
        "--mem",
        mem,
        "--cpu",
        "2",
        "--label",
        tag,
        "--queue-minutes",
        String(MAX_QUEUE_MINUTES),
        "--back",
        connectorFile,
        "--back",
        "SHA256SUMS",
        "--",
        host ? heavyHostNode(host) : "/etc/t3-build/bin/node",
        "tool/release.ts",
        "bundle-connector",
      ],
      dryRun ? { cwd } : { cwd, env: { ...process.env, REMOTE_RUN_PRIORITY: "release" } },
    );
    const sums = `${sha256(NodePath.join(cwd, connectorFile))}  ${connectorFile}`;
    if (NodeFS.readFileSync(NodePath.join(cwd, "SHA256SUMS"), "utf8").trim() !== sums) {
      throw new Error("Connector does not match SHA256SUMS");
    }
    log(`Verified ${tag} ${sums}`);
    if (dryRun) return;
    const latest = read("gh", [
      "release",
      "list",
      "--repo",
      REPO,
      "--exclude-drafts",
      "--limit",
      "100",
      "--json",
      "tagName",
      "--jq",
      '[.[] | select(.tagName | startswith("connector-"))][0].tagName // ""',
    ]);
    if (latest) {
      const previous = read("gh", [
        "release",
        "download",
        latest,
        "--repo",
        REPO,
        "--pattern",
        "SHA256SUMS",
        "--output",
        "-",
      ]);
      if (!/^[a-f0-9]{64}  t3-relay-connector\.mjs$/.test(previous)) {
        throw new Error(`Invalid connector checksum for ${latest}`);
      }
      if (previous === sums) {
        log(`Bundle unchanged from ${latest}`);
        return;
      }
    }
    log(`Publishing ${tag} with gh release create`);
    run(
      "gh",
      [
        "release",
        "create",
        tag,
        connectorFile,
        "SHA256SUMS",
        "--repo",
        REPO,
        "--target",
        sha,
        "--title",
        tag,
        "--notes",
        "",
        "--latest=false",
      ],
      { cwd },
    );
    log(`Published ${tag}`);
  } finally {
    NodeFS.rmSync(cwd, { recursive: true, force: true });
  }
}

/**
 * Runs the release in a systemd user unit, so it outlives the session that started it, and
 * follows its log until it ends. A unit already running for the commit is followed, not
 * started twice. The unit writes its exit code last; a unit gone without one died.
 */
/**
 * Cancels older same-kind units superseded by this rev (main revs only;
 * trial units untouched). Returns blocking units (newer descendant active).
 */
/** Whether this launch will skip Android (flag, or unchanged mobile inputs). */
function successorIsCliOnly(values: Map<string, string | true>, sha: string): boolean {
  return values.has("skip-android") || findAndroidSkipReason(sha) !== undefined;
}

function supersedeOlderReleaseUnits(
  sha: string,
  ownUnit: string,
  connector: boolean,
  remoteHost: string | undefined,
  isCliOnlySuccessor: () => boolean = () => false,
): ReadonlyArray<string> {
  const git = (args: string[]) => NodeChildProcess.spawnSync("git", args, { encoding: "utf8" });
  // Ancestry needs the objects locally; a shallow or stale checkout just skips coalescing.
  git(["fetch", "--quiet", "origin", "main"]);
  const isAncestor = (ancestor: string, descendant: string) =>
    git(["merge-base", "--is-ancestor", ancestor, descendant]).status === 0;
  let mainSha: string;
  try {
    mainSha = resolveSha("main");
  } catch {
    log("Release coalescing skipped: cannot resolve origin/main");
    return [];
  }
  if (!isAncestor(sha, mainSha)) {
    log(`Release coalescing skipped: ${sha.slice(0, 7)} is not on main`);
    return [];
  }
  const kind = connector ? "connector" : "release";
  // Units launched from another workstation run on the build host, invisible
  // to this host's unit list: serialize there too, or two launchers overlap
  // on one builder (observed 2026-12-25: two releasers shared one build host for 51 min
  // while their 14-16 GiB asks reserved the hostMemory room idle work needed).
  const runUnit = (verb: ReadonlyArray<string>) => {
    const [command, ...args] =
      remoteHost === undefined
        ? ["systemctl", "--user", ...verb]
        : ["ssh", remoteHost, ["systemctl --user", ...verb].join(" ")];
    return NodeChildProcess.spawnSync(command!, args, { encoding: "utf8" });
  };
  const listUnits = () =>
    runUnit(["list-units", "fork-release-*", "--all", "--no-legend", "--no-pager"]).stdout ?? "";
  const blockers: Array<string> = [];
  const cancelled = new Set<string>();
  const ownKey = publicationKey(ownUnit);
  for (const line of listUnits().split(/\r?\n/)) {
    const [unitName, , activeState] = line.trim().split(/\s+/);
    // The own-name skip is local only: on a remote host the same name is a
    // different unit publishing the same rev, which must not be ignored.
    if (!unitName || (remoteHost === undefined && unitName === ownUnit)) continue;
    const parsed = releaseUnitRev(unitName);
    if (parsed === null || parsed.trial) continue;
    if (parsed.kind !== kind) continue;
    const resolved = git(["rev-parse", "--verify", `${parsed.short}^{commit}`]);
    if (resolved.status !== 0) continue;
    const otherSha = (resolved.stdout ?? "").trim();
    if (ownKey !== undefined && publicationKey(unitName) === ownKey) {
      log(
        `Same publication already active as ${unitName} on ${remoteHost ?? "this host"}; not starting a duplicate for ${sha.slice(0, 7)}`,
      );
      blockers.push(unitName);
      continue;
    }
    if (
      activeState === "active" &&
      isStaleReleaseStarter({
        sameRev: otherSha === sha,
        newIsAncestorOfOther: isAncestor(sha, otherSha),
        otherIsAncestorOfMain: isAncestor(otherSha, mainSha),
      })
    ) {
      blockers.push(unitName);
      continue;
    }
    // A CLI-only successor must not cancel an ancestor whose Android delivery
    // is pending (CLI published, APKs not yet uploaded): the APKs would be
    // lost. Hold this launch behind that unit instead; it retries cleanly
    // once the ancestor finishes. The CLI-only check (a gh lookup) is lazy.
    let otherAndroidPending = false;
    if (!connector) {
      const otherRunId = unitName.replace(/^fork-release-/, "").replace(/\.service$/, "");
      const otherLog = NodePath.join(
        NodeOS.homedir(),
        ".cache",
        "fork-release",
        `${otherRunId}.log`,
      );
      try {
        const text =
          remoteHost === undefined
            ? NodeFS.readFileSync(otherLog, "utf8")
            : (NodeChildProcess.spawnSync("ssh", [remoteHost, `cat ${otherLog}`], {
                encoding: "utf8",
                timeout: 15_000,
              }).stdout ?? "");
        otherAndroidPending = androidDeliveryPending(text);
      } catch {
        otherAndroidPending = false;
      }
    }
    if (
      !shouldCancelSupersededRelease({
        sameRev: otherSha === sha,
        otherIsAncestorOfNew: isAncestor(otherSha, sha),
        otherIsAncestorOfMain: isAncestor(otherSha, mainSha),
        newIsAncestorOfMain: true,
        otherAndroidPending,
        newCliOnly: otherAndroidPending && isCliOnlySuccessor(),
      })
    ) {
      if (otherAndroidPending && isCliOnlySuccessor()) {
        log(
          `Not cancelling ${unitName} (${parsed.short}): its Android delivery is pending and this release is CLI-only; rerun after it finishes`,
        );
        blockers.push(unitName);
      }
      continue;
    }
    log(`Cancelling superseded ${unitName} (${parsed.short}) for newer release ${sha.slice(0, 7)}`);
    cancelled.add(unitName);
    runUnit(["stop", unitName]);
    // Tombstone the cancelled rev on the build host: its launcher may
    // outlive the unit stop (a remote-run serve session) and would
    // otherwise resubmit fresh phase jobs after this supersede.
    const marker = `/var/tmp/fork-release-superseded/${otherSha.slice(0, 7)}`;
    if (remoteHost === undefined) {
      try {
        NodeFS.mkdirSync("/var/tmp/fork-release-superseded", { recursive: true });
        NodeFS.writeFileSync(marker, `${sha}\n`);
      } catch {
        /* the unit stop above is the primary signal */
      }
    } else {
      NodeChildProcess.spawnSync(
        "ssh",
        [
          remoteHost,
          `mkdir -p /var/tmp/fork-release-superseded && printf '%s\n' '${sha}' > ${marker}`,
        ],
        { encoding: "utf8" },
      );
    }
  }
  // Queued-but-not-started jobs for the cancelled units would start them again
  // (or hold the manager) even after the stop; cancel those job ids too.
  if (remoteHost === undefined) {
    const jobs = runUnit(["list-jobs", "--no-legend", "--no-pager"]);
    for (const job of systemdJobsForUnits(jobs.stdout ?? "")) {
      if (!cancelled.has(job.unit)) continue;
      log(`Cancelling queued job ${job.id} for superseded ${job.unit}`);
      runUnit(["cancel", job.id]);
    }
  }
  // A stop is requested synchronously but the unit terminates asynchronously:
  // spawning now would overlap the dying unit (da2957c/d192a6c overlapped 12s
  // on 2026-12-24). Wait until every cancelled unit is actually inactive
  // before the caller starts its own, so exactly one tip unit runs at a time.
  for (let waited = 0; cancelled.size > 0 && waited < 60; waited++) {
    const stillActive = listUnits()
      .split(/\r?\n/)
      .map((line) => line.trim().split(/\s+/))
      .filter(([, , activeState]) => activeState === "active")
      .map(([unitName]) => unitName)
      .filter((unitName) => cancelled.has(unitName));
    if (stillActive.length === 0) break;
    if (waited === 0) log(`Waiting for superseded units to stop: ${stillActive.join(", ")}`);
    NodeChildProcess.spawnSync("sleep", ["1"]);
  }
  return blockers;
}

/**
 * Refuses to launch from a checkout predating the releaser serializer: such
 * checkouts have no supersede logic and would silently bypass coalescing.
 * The evidence and remedy are named so the caller launches from a current
 * checkout instead of guessing.
 */
function assertReleaserCurrent(): void {
  const head = NodeChildProcess.spawnSync("git", ["-C", HERE, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).stdout?.trim();
  const reason = serializerCapabilityReason({
    headRev: head,
    serializerVersion: RELEASER_SERIALIZER_VERSION,
    hasSupersede: typeof supersedeOlderReleaseUnits === "function",
  });
  if (reason !== undefined) {
    throw new Error(
      `Refusing to launch: ${reason}. Launch from a checkout whose releaser carries serializer capability ${RELEASER_SERIALIZER_VERSION} (e.g. a worktree of origin/main); a stale checkout cannot supersede older release units.`,
    );
  }
  // Cards/migration admission: a candidate whose tree regressed the Cards
  // wires or the canonical migrations may neither publish nor supersede a
  // running lane (cf617b0's host-serializer start killed 40e7867's Android
  // lane; its own assets could never pass the Cards gate).
  const admissionFile = (path: string): string =>
    NodeChildProcess.spawnSync("git", ["-C", HERE, "show", `${head}:${path}`], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    }).stdout ?? "";
  const admission = cardsAdmissionReason({
    "apps/web/src/components/chat/AttentionDeck.tsx": admissionFile(
      "apps/web/src/components/chat/AttentionDeck.tsx",
    ),
    "apps/mobile/src/features/threads/CardsScreen.tsx": admissionFile(
      "apps/mobile/src/features/threads/CardsScreen.tsx",
    ),
    "apps/mobile-nitro/src/features/thread/CardsScreen.tsx": admissionFile(
      "apps/mobile-nitro/src/features/thread/CardsScreen.tsx",
    ),
    "apps/mobile-nitro/src/features/thread/RequestCards.tsx": admissionFile(
      "apps/mobile-nitro/src/features/thread/RequestCards.tsx",
    ),
    "apps/server/src/persistence/Migrations.ts": admissionFile(
      "apps/server/src/persistence/Migrations.ts",
    ),
  });
  if (admission !== undefined) {
    throw new Error(
      `Refusing to launch: candidate ${String(head).slice(0, 7)} fails Cards/migration admission: ${admission}. Compose the successor on the proven Cards tree with canonical migrations 210/211/212 first.`,
    );
  }
}

// Fallback recorded history: the build serving the fleet when this check was
// last updated. Live host reads override it; bump this constant when a newer
// release is pinned everywhere.
const PREVIOUS_PINNED_REV = "0e5d4a22b61d1a18b584edb597de352dde5d646d";

function liveMigrationEntries(hosts: ReadonlyArray<string>): Array<[number, string]> {
  const byId = new Map<number, string>();
  for (const candidate of hosts) {
    try {
      const out = read(
        "ssh",
        [
          "-o",
          "BatchMode=yes",
          "-o",
          "ConnectTimeout=10",
          candidate,
          "python3 -c \"import sqlite3,os;db=sqlite3.connect('file:'+os.path.expanduser('~/.local/state/t3code/userdata/statev2.sqlite')+'?mode=ro',uri=True);[print(f'{i}\\t{n}') for i,n in db.execute('SELECT migration_id,name FROM effect_sql_migrations ORDER BY migration_id')]\"",
        ],
        undefined,
        undefined,
        30_000,
      );
      for (const [id, name] of parseLiveMigrationEntries(out)) {
        const existing = byId.get(id);
        if (existing !== undefined && existing !== name) {
          throw new Error(`live hosts disagree on migration ${id}: ${existing} vs ${name}`);
        }
        byId.set(id, name);
      }
    } catch {
      // Unreadable host: other hosts or the fallback rev still bound the check.
    }
  }
  return [...byId.entries()].sort((a, b) => a[0] - b[0]);
}

function assertMigrationHistoryPreserved(sha: string, hosts: ReadonlyArray<string>): void {
  const file = "apps/server/src/persistence/Migrations.ts";
  const live = liveMigrationEntries(hosts);
  const previous =
    live.length > 0
      ? live
      : parseMigrationEntries(read("git", ["show", `${PREVIOUS_PINNED_REV}:${file}`], HERE));
  const source = live.length > 0 ? "live databases" : `pinned ${PREVIOUS_PINNED_REV.slice(0, 7)}`;
  const candidate = parseMigrationEntries(read("git", ["show", `${sha}:${file}`], HERE));
  const violations = migrationHistoryViolations(previous, candidate);
  if (violations.length > 0) {
    throw new Error(
      `Refusing to release ${sha.slice(0, 7)}: migration history of ${source} is moved, renamed or dropped (${violations.join(", ")}). Live databases record these id+name pairs and fail to boot on a mismatch; renumber new migrations above the recorded head instead.`,
    );
  }
  log(
    `Migration history preserved against ${source} (head ${previous[previous.length - 1]?.join("_")}).`,
  );
}

async function releaseInUnit(values: Map<string, string | true>): Promise<number> {
  assertReleaserCurrent();
  const sha = resolveSha(stringFlag(values, "rev", "main"));
  const buildHost = values.has("host") ? stringFlag(values, "host") : process.env.FORK_RELEASE_HOST;
  const profile = releaseProfile(values.get("profile"), values.has("full"));
  const priority = releasePriority(values.get("priority"));
  let runId = `${values.has("connector") ? "connector-" : ""}${sha.slice(0, 7)}${profile === "fast" ? "" : `-${profile}`}${priority === "p0" ? "-p0" : ""}${values.has("dry-run") ? "-trial" : ""}`;
  let unit = `fork-release-${runId}`;
  const stateDir = NodePath.join(NodeOS.homedir(), ".cache", "fork-release");
  let logFile = NodePath.join(stateDir, `${runId}.log`);
  let exitFile = NodePath.join(stateDir, `${runId}.exit`);
  const active = () =>
    NodeChildProcess.spawnSync("systemctl", ["--user", "is-active", "-q", unit]).status === 0;
  // Gone only when systemd says so; a call it does not answer (a busy user manager) is no reading.
  const gone = () =>
    /^(inactive|failed)$/.test(
      NodeChildProcess.spawnSync("systemctl", ["--user", "is-active", unit], {
        encoding: "utf8",
      }).stdout.trim(),
    );
  NodeFS.mkdirSync(stateDir, { recursive: true });
  // A launcher systemd-run unit named fork-release-<rev> is the very unit this
  // process would spawn: following it would follow itself forever (the stall
  // that held 84ebdbf with no jobs submitted). Run in-process instead.
  let ownUnit: string | undefined;
  try {
    ownUnit = systemdUnitFromCgroup(NodeFS.readFileSync("/proc/self/cgroup", "utf8"));
  } catch {
    ownUnit = undefined;
  }
  let cliOnlySuccessor: boolean | undefined;
  const isCliOnlySuccessor = () => (cliOnlySuccessor ??= successorIsCliOnly(values, sha));
  if (releaseUnitCollision(ownUnit, unit)) {
    log(
      `Launcher unit ${ownUnit} collides with the release unit ${unit}; running in-process instead of following itself`,
    );
    const blocked = [
      ...supersedeOlderReleaseUnits(
        sha,
        `${ownUnit}`,
        values.has("connector"),
        undefined,
        isCliOnlySuccessor,
      ),
      ...(buildHost === undefined || buildHost === NodeOS.hostname()
        ? []
        : supersedeOlderReleaseUnits(
            sha,
            `${ownUnit}`,
            values.has("connector"),
            buildHost,
            isCliOnlySuccessor,
          )),
    ];
    if (blocked.length > 0) {
      throw new Error(
        `Release ${sha.slice(0, 7)} cannot start yet; blocking units: ${blocked.join(", ")} (see log above)`,
      );
    }
    await release(values);
    return 0;
  }
  // One tip build at a time on this host: supersede older same-kind units
  // (also when merely following our own), and never start beside a newer one.
  const blockers = [
    ...supersedeOlderReleaseUnits(
      sha,
      `${unit}.service`,
      values.has("connector"),
      undefined,
      isCliOnlySuccessor,
    ),
    ...(buildHost === undefined || buildHost === NodeOS.hostname()
      ? []
      : supersedeOlderReleaseUnits(
          sha,
          `${unit}.service`,
          values.has("connector"),
          buildHost,
          isCliOnlySuccessor,
        )),
  ];
  // Same publication already running on this host under a priority variant
  // (fork-release-<rev> vs fork-release-<rev>-p0): join it by following its
  // log and exit files instead of starting a duplicate publication.
  const joinUnit = blockers.find(
    (name) =>
      NodeChildProcess.spawnSync("systemctl", [
        "--user",
        "is-active",
        "-q",
        name.replace(/\.service$/, ""),
      ]).status === 0,
  );
  if (joinUnit !== undefined) {
    runId = joinUnit.replace(/^fork-release-/, "").replace(/\.service$/, "");
    unit = `fork-release-${runId}`;
    logFile = NodePath.join(stateDir, `${runId}.log`);
    exitFile = NodePath.join(stateDir, `${runId}.exit`);
    log(`Joining existing publication ${joinUnit}`);
  } else if (blockers.length > 0 && !active()) {
    throw new Error(
      `Release ${sha.slice(0, 7)} cannot start yet; blocking units: ${blockers.join(", ")} (see log above)`,
    );
  }
  let startedUnit = false;
  if (active()) {
    log(`Following ${unit}, already running`);
  } else {
    NodeFS.rmSync(logFile, { force: true });
    NodeFS.rmSync(exitFile, { force: true });
    const passed = [...values].flatMap(([name, value]) =>
      name === "rev" ? [] : value === true ? [`--${name}`] : [`--${name}`, value],
    );
    const inherited = (DETACHED_ENV_NAMES as ReadonlyArray<string>)
      .filter((name) => process.env[name])
      .map((name) => `--setenv=${name}=${process.env[name]}`);
    run("systemd-run", [
      "--user",
      `--unit=${unit}`,
      "--collect",
      "--quiet",
      ...inherited,
      `--setenv=${EXIT_FILE_ENV}=${exitFile}`,
      "-p",
      `StandardOutput=append:${logFile}`,
      "-p",
      `StandardError=append:${logFile}`,
      "--",
      process.execPath,
      NodeURL.fileURLToPath(import.meta.url),
      "--rev",
      sha,
      ...passed,
    ]);
    log(`Started ${unit}; rerunning this command follows it again`);
    startedUnit = true;
  }
  // Abandoning the launcher (job stop, Ctrl-C) stops its detached unit too, else that unit's
  // late lane admissions supersede the successor's queued lanes. A follower that merely joined
  // must not kill someone else's publication, and a unit that began publishing finishes.
  if (startedUnit) {
    const withdrawPendingLanes = (): void => {
      const rev7 = sha.slice(0, 7);
      const peers = (process.env.T3_RELEASE_PEER_HOSTS ?? "")
        .split(",")
        .map((peer) => peer.trim())
        .filter(Boolean);
      const hosts = [...new Set([buildHost, NodeOS.hostname(), ...peers])].filter(
        (host): host is string => Boolean(host),
      );
      for (const host of hosts) {
        const local = host === NodeOS.hostname();
        const listed = local
          ? NodeChildProcess.spawnSync("heavy-queue", ["ls", "--json"], {
              encoding: "utf8",
              timeout: 15_000,
            })
          : NodeChildProcess.spawnSync(
              "ssh",
              ["-o", "BatchMode=yes", host, "heavy-queue ls --json"],
              {
                encoding: "utf8",
                timeout: 15_000,
              },
            );
        if (listed.status !== 0) continue;
        let jobs: unknown;
        try {
          jobs = JSON.parse(listed.stdout ?? "{}").jobs;
        } catch {
          continue;
        }
        for (const id of pendingForkLaneIds(jobs, rev7)) {
          log(`Withdrawing queued lane ${id} on ${host}`);
          if (local) {
            NodeChildProcess.spawnSync("heavy-queue", ["cancel", "--pending-only", id], {
              timeout: 15_000,
            });
          } else {
            NodeChildProcess.spawnSync(
              "ssh",
              ["-o", "BatchMode=yes", host, `heavy-queue cancel --pending-only ${id}`],
              { timeout: 15_000 },
            );
          }
        }
      }
    };
    for (const signal of ["SIGTERM", "SIGINT"] as const) {
      process.on(signal, () => {
        const begun =
          NodeFS.existsSync(logFile) && publicationBegun(NodeFS.readFileSync(logFile, "utf8"));
        if (begun) {
          log(`Launcher ${signal} after publication began; ${unit} finishes on its own`);
          process.exit(signal === "SIGINT" ? 130 : 143);
        }
        log(`Launcher ${signal}: stopping ${unit}`);
        NodeChildProcess.spawnSync("systemctl", ["--user", "stop", unit], { timeout: 30_000 });
        withdrawPendingLanes();
        process.exit(signal === "SIGINT" ? 130 : 143);
      });
    }
  }
  let offset = 0;
  const follow = () => {
    if (!NodeFS.existsSync(logFile)) return;
    const text = NodeFS.readFileSync(logFile);
    process.stdout.write(text.subarray(offset));
    offset = text.length;
  };
  for (;;) {
    follow();
    if (NodeFS.existsSync(exitFile)) {
      follow();
      const code = Number(NodeFS.readFileSync(exitFile, "utf8").trim());
      if (code !== 0 && NodeFS.existsSync(logFile)) {
        const taxonomy = lastGateFailure(NodeFS.readFileSync(logFile, "utf8"));
        if (taxonomy) {
          log(
            `Gate failure taxonomy: kind=${taxonomy.kind} retry=${taxonomy.retry} reason=${taxonomy.reason}` +
              (Array.isArray(taxonomy.files) && taxonomy.files.length > 0
                ? ` files=${taxonomy.files.join(",")}`
                : ""),
          );
        }
      }
      return code;
    }
    if (gone()) {
      // The unit writes its exit code just before it ends; read once more after a pause.
      await new Promise((resolve) => setTimeout(resolve, WATCH_INTERVAL_MS));
      if (gone() && !NodeFS.existsSync(exitFile)) {
        follow();
        throw new Error(`${unit} ended without a result; its log is ${logFile}`);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, WATCH_INTERVAL_MS));
  }
}

/**
 * Priority lane: a p0 build cancels queued (never running) fork jobs of lower
 * priority on the heavy host, so parity/photos builds are not stuck behind
 * ordinary revs. Best effort: an unreachable queue loses only the preemption.
 */
function preemptPendingReleaseJobs(host: string, priority: string): void {
  if (priority !== "p0") return;
  const listed = NodeChildProcess.spawnSync("ssh", [host, "heavy-queue ls --json"], {
    encoding: "utf8",
    timeout: 30_000,
  });
  if (listed.status !== 0) return;
  let jobs: unknown;
  try {
    jobs = JSON.parse(listed.stdout ?? "{}").jobs;
  } catch {
    return;
  }
  for (const id of pendingReleaseJobsToCancel(jobs, { newPriority: priority })) {
    log(`Preempting queued heavy-queue job ${id} on ${host} for p0 release`);
    NodeChildProcess.spawnSync("ssh", [host, `heavy-queue cancel --pending-only ${id}`], {
      encoding: "utf8",
      timeout: 30_000,
    });
  }
}

async function release(values: Map<string, string | true>, validationKey?: string): Promise<void> {
  const host = values.has("host") ? stringFlag(values, "host") : process.env.FORK_RELEASE_HOST;
  const profile = releaseProfile(values.get("profile"), values.has("full"));
  const priority = releasePriority(values.get("priority"));
  const mem = stringFlag(
    values,
    "mem",
    values.has("connector") ? "2" : profile === "fast" ? "4" : "8",
  );
  const asks = hostMemoryAsks(host, profile);
  const checkMem = checksWorkerMem({
    checkMem: values.has("check-mem") ? stringFlag(values, "check-mem") : undefined,
    mem: values.has("mem") ? mem : undefined,
    asksChecks: asks.checks,
  });
  const dryRun = values.get("dry-run") === true;
  if (values.has("skip-android") && values.get("skip-android") !== true) {
    throw new Error("--skip-android takes no value");
  }
  if (values.has("validate-only") && profile !== "safe") {
    throw new Error("Post-publication validation requires the safe profile");
  }
  const start = Date.now();
  const sha = resolveSha(stringFlag(values, "rev", "main"));
  if (values.has("connector")) return releaseConnector(host, sha, mem, dryRun);
  assertMigrationHistoryPreserved(sha, [
    ...(host ? [host] : []),
    ...(process.env.T3_RELEASE_PEER_HOSTS ?? "")
      .split(",")
      .map((n) => n.trim())
      .filter(Boolean),
  ]);
  if (!host) throw new Error("--host or FORK_RELEASE_HOST is required");
  const checkBase = values.has("validate-only")
    ? undefined
    : values.has("check-base")
      ? resolveSha(stringFlag(values, "check-base"))
      : previousCliCheckBase(sha);
  if (checkBase) log(`Affected checks use ${checkBase} as their base.`);
  // heavy-queue asks the job's owner about a job holding the queue, so it takes the session id.
  // --agent wins over the environment: a launcher whose shell carries only a
  // Paseo/native session id would otherwise attribute every ticket to that
  // opaque id, which capacity cannot map back to the owning T3 thread.
  const agent = stringFlag(
    values,
    "agent",
    process.env.T3CODE_THREAD_ID || process.env.PASEO_AGENT_ID || "",
  );
  if (!agent) throw new Error("Run this from an agent session: heavy-queue needs its id.");
  log(`Releasing ${sha} on ${host}${dryRun ? " (dry run)" : ""}`);
  if (host && !dryRun) preemptPendingReleaseJobs(host, priority);

  const node = heavyHostNode(host);
  // Browser tests miss their timeouts on a busy host's batch cores, so whenever workspace suites
  // run, the web browser project runs as a timing job on the cores heavy-queue keeps for one.
  const browserElsewhere = profile !== "fast" || values.has("validate-only");
  const running = new Set<NodeChildProcess.ChildProcess>();
  let stopped: unknown;
  const stopRunning = async (
    error: unknown,
    pending: ReadonlyArray<Promise<unknown>>,
  ): Promise<never> => {
    stopped = error;
    for (const child of running) child.kill("SIGTERM");
    await Promise.allSettled(pending);
    throw error;
  };
  const { probeSuperseded } = NodeModule.createRequire(import.meta.url)(
    "./android-admission.cjs",
  ) as {
    probeSuperseded(marker: string, options: { host: string; timeoutMs: number }): Promise<boolean>;
  };
  const supersededOnWorker = (workerHost: string): Promise<boolean> => {
    const marker = `/var/tmp/fork-release-superseded/${sha.slice(0, 7)}`;
    return probeSuperseded(marker, { host: workerHost, timeoutMs: SUPERSEDED_PROBE_TIMEOUT_MS });
  };
  // remote-run --quiet refuses (exit 2) on a host keeping no timing cores, so the
  // browser lane asks for quiet only where timing cpus are actually kept; elsewhere
  // it runs as a normal job instead of failing before it starts.
  const timingCpusOn = (workerHost: string): boolean => {
    const path = "/etc/heavy-queue/timing-cpus";
    if (workerHost === NodeOS.hostname()) {
      try {
        return NodeFS.statSync(path).size > 0;
      } catch {
        return false;
      }
    }
    const result = NodeChildProcess.spawnSync("ssh", [workerHost, `test -s ${path}`], {
      timeout: 15_000,
    });
    return result.status === 0;
  };
  const LANE_PROBE_CMD = [
    "NODEBIN=/etc/t3-build/bin/node",
    "[ -x $NODEBIN ] || NODEBIN=$(ls -d /nix/store/*-nodejs-*/bin/node /nix/store/*-nodejs-slim-*/bin/node 2>/dev/null | sort -V | tail -1)",
    "MAJOR=$($NODEBIN --version 2>/dev/null | sed -n 's/^v\\([0-9]*\\)\\..*/\\1/p')",
    "echo NODE_MAJOR=${MAJOR:-none}",
    "if [ -x /etc/t3-build/bin/podman ]; then echo PODMAN=/etc/t3-build/bin/podman",
    "elif command -v podman >/dev/null 2>&1; then echo PODMAN=$(command -v podman)",
    "else echo PODMAN=none; fi",
    'if [ -f "$HOME/scratch/fork-release/cache/full-suite-evidence.json" ]; then echo EVIDENCE=yes; else echo EVIDENCE=no; fi',
  ].join("; ");
  let laneEligibilityPromise: Promise<ReadonlyArray<string>> | undefined;
  const eligibleLaneHosts = (): Promise<ReadonlyArray<string>> => {
    laneEligibilityPromise ??= (async () => {
      const probes: Array<{ host: string; node24: boolean; podman: boolean; evidence: boolean }> =
        [];
      const peers = (process.env.T3_RELEASE_PEER_HOSTS ?? "")
        .split(",")
        .map((name) => name.trim())
        .filter((name) => name.length > 0);
      let probeFailed = false;
      for (const candidate of new Set(
        [host, ...peers].filter((name): name is string => name !== undefined),
      )) {
        try {
          const out = read(
            "ssh",
            ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", candidate, LANE_PROBE_CMD],
            undefined,
            undefined,
            30_000,
          );
          const parsed = parseLaneProbe(out);
          if (!parsed.node24 && !parsed.podman && !parsed.evidence) probeFailed = true;
          probes.push({ host: candidate, ...parsed });
        } catch (error) {
          probeFailed = true;
          log(
            `Lane probe failed for ${candidate}: ${error instanceof Error ? error.message : String(error)}`,
          );
          probes.push({ host: candidate, node24: false, podman: false, evidence: false });
        }
      }
      const eligible = laneEligibleHosts(probes);
      // A failed probe is transient (ssh under load); do not cache it for the
      // whole publish. The next lane submission re-probes.
      if (probeFailed) laneEligibilityPromise = undefined;
      log(`Lane hosts eligible (Node >= 24, podman, evidence): ${eligible.join(", ") || "none"}`);
      return eligible;
    })();
    return laneEligibilityPromise;
  };
  const worker = async (
    kind: "checks" | "archive" | "browser" | "android",
    workerHost = host,
    requiredImage?: string,
  ) => {
    const submission =
      !dryRun && (kind === "checks" || kind === "archive")
        ? laneSubmission({
            kind,
            preferredHost: workerHost,
            eligibleHosts: await eligibleLaneHosts(),
          })
        : { host: workerHost, stay: true };
    if (!dryRun && (await supersededOnWorker(submission.host))) {
      throw new Error(
        `release ${sha.slice(0, 7)} superseded on ${submission.host}; aborting remaining phases`,
      );
    }
    const archiveOnly = kind === "archive";
    const stage = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-release-"));
    return await (async () => {
      NodeFS.mkdirSync(NodePath.join(stage, "tool"));
      for (const name of [...TOOL_FILES, "../connect-config.cjs"]) {
        NodeFS.copyFileSync(NodePath.join(HERE, name), NodePath.join(stage, "tool", name));
      }
      const env: NodeJS.ProcessEnv = { ...process.env, T3CODE_THREAD_ID: agent };
      if (dryRun) delete env.REMOTE_RUN_PRIORITY;
      else env.REMOTE_RUN_PRIORITY = "release";
      const launch = (resolve: (text: string) => void, reject: (error: unknown) => void) => {
        if (stopped !== undefined) return reject(stopped);
        const child = NodeChildProcess.spawn(
          "remote-run",
          [
            "--host",
            submission.host,
            // Browser and Android lanes stay pinned (timing eligibility, SDK,
            // signing key, this host's outputs). Checks and archive lanes
            // submitted without --stay move to an eligible peer when the
            // preferred host has not started them; prerequisites were probed.
            ...(submission.stay ? ["--stay"] : []),
            "--mem",
            archiveOnly
              ? stringFlag(values, "mem", asks.archive)
              : kind === "browser"
                ? asks.browser
                : kind === "android"
                  ? asks.android
                  : (validationKey && validationKeyMem(validationKey)) || checkMem,
            "--cpu",
            String(kind === "checks" ? asks.checksCpu : WORKER_CPUS),
            // One label per step plus this rev: heavy-queue learns a step's peak across
            // revs by kind, and the rev suffix lets it serialize releasers per host
            // (defer other revs, cancel their pending jobs at admission).
            "--label",
            `fork-${kind === "checks" && values.has("validate-only") ? "validation" : kind}-${sha.slice(0, 7)}`,
            // A caller queue bound pins the job and disables remote-run
            // hopping, so movable lanes omit it (bounded hop wait instead);
            // pinned lanes keep their own bound.
            ...(() => {
              const bound = laneQueueMinutes(submission, MAX_QUEUE_MINUTES);
              return bound === null ? [] : ["--queue-minutes", String(bound)];
            })(),
            ...(kind === "browser" && timingCpusOn(submission.host) ? ["--quiet"] : []),
            "--",
            ...(requiredImage !== undefined
              ? [
                  "bash",
                  "-ec",
                  'export PATH=/etc/t3-build/bin:$PATH; exec "$@"',
                  "--",
                  "/etc/t3-build/bin/node",
                ]
              : [node]),
            "tool/release.ts",
            "build",
            "--sha",
            sha,
            ...(validationKey ? ["--validation-key", validationKey] : []),
            "--profile",
            profile,
            ...(checkBase ? ["--check-base", checkBase] : []),
            ...(archiveOnly ? ["--archive-only"] : []),
            ...(kind === "browser" ? ["--browser-only"] : []),
            ...(kind === "android" ? ["--android"] : []),
            ...(kind === "checks" && browserElsewhere ? ["--browser-elsewhere"] : []),
            ...(values.has("check-timeout")
              ? ["--check-timeout", stringFlag(values, "check-timeout")]
              : []),
            ...(requiredImage ? ["--required-image", requiredImage] : []),
            ...(values.has("validate-only") ? ["--validate-only"] : []),
            ...(values.has("control") ? ["--control", stringFlag(values, "control")] : []),
          ],
          { cwd: stage, env, stdio: ["ignore", "pipe", "inherit"] },
        );
        running.add(child);
        child.on("close", () => running.delete(child));
        let text = "";
        child.stdout.on("data", (chunk: Buffer) => {
          text += chunk.toString();
          process.stdout.write(chunk);
        });
        child.on("error", (error) =>
          reject(
            new Error(`remote-run ${kind} failed to start: ${error.message}`, { cause: error }),
          ),
        );
        child.on("close", (code) => {
          if (code === 0) {
            if (stopped !== undefined) reject(stopped);
            else resolve(text);
            return;
          }
          reject(
            Object.assign(
              new Error(
                code === QUEUE_GAVE_UP
                  ? `${submission.host}'s heavy-queue had no room for ${MAX_QUEUE_MINUTES} minutes; nothing was built`
                  : `remote-run ${kind} on ${submission.host} exited with ${code}`,
              ),
              { output: text },
            ),
          );
        });
      };
      const submit = () => new Promise<string>(launch);
      if (kind !== "android") return submit();
      const { androidAdmission } = NodeModule.createRequire(import.meta.url)(
        "./android-admission.cjs",
      );
      const tools = [...TOOL_FILES, "../connect-config.cjs"].map((name) =>
        sha256(NodePath.join(stage, "tool", name)),
      );
      return androidAdmission({
        directory: NodePath.join(NodeOS.homedir(), ".cache", "fork-release", "android-admission"),
        // The lease binds the effective worker identity: host, node actually spawned, CPU
        // ask, and requested variant, so distinct workers never share a generation.
        inputs: [
          workerHost,
          sha,
          requiredImage !== undefined ? "/etc/t3-build/bin/node" : node,
          dryRun,
          tools,
          String(WORKER_CPUS),
          process.env.APP_VARIANT ?? null,
        ],
        running,
        waitSeconds: MAX_QUEUE_MINUTES * 60,
        // Recheck after leader wait and before remote-run spawns or shares success:
        // a superseded follower must neither spawn nor share success; probe errors
        // fail closed rather than reading as marker absence.
        assertEligible: async () => {
          if (stopped !== undefined) throw stopped;
          if (!dryRun && (await supersededOnWorker(workerHost))) {
            throw new Error(
              `release ${sha.slice(0, 7)} superseded on ${workerHost}; aborting remaining phases`,
            );
          }
          if (stopped !== undefined) throw stopped;
        },
        submit,
      }) as Promise<string>;
    })().finally(() => NodeFS.rmSync(stage, { recursive: true, force: true }));
  };
  const browserTests = async (checks: Promise<string>) => {
    if (!browserElsewhere) return;
    const output = await worker("browser");
    const line = output.split("\n").find((entry) => entry.startsWith(BROWSER_PREFIX));
    if (!line) throw new Error(`Web browser tests on ${host} did not return a receipt`);
    const receipt: { sha: string; imageId: string } = JSON.parse(line.slice(BROWSER_PREFIX.length));
    // Same image-id shape the producer validates podman inspect output with.
    const validImageId = (value: unknown): value is string =>
      typeof value === "string" && /^(?:sha256:)?[a-f0-9]{64}$/.test(value);
    if (receipt.sha !== sha || !validImageId(receipt.imageId)) {
      throw new Error("Web browser tests ran on another commit or release image");
    }
    // Gate receipt cross-check: required and sha/image-matched when checks
    // succeeded; when checks failed, a parsed receipt is still matched but
    // its absence is tolerated so both deferred phases can report. The main
    // release flow still stops on the checks failure itself.
    let checksFailed = false;
    let checksOutput: string | undefined;
    try {
      checksOutput = await checks;
    } catch (error) {
      checksFailed = true;
      const failedOutput = (error as { output?: unknown })?.output;
      if (typeof failedOutput === "string") checksOutput = failedOutput;
    }
    let gate: { sha: string; imageId: string } | undefined;
    if (checksOutput !== undefined) {
      try {
        gate = gateImage(checksOutput);
      } catch (error) {
        if (!checksFailed) throw error;
      }
    } else if (!checksFailed) {
      throw new Error(`Release on ${host} did not return a gate receipt`);
    }
    if (gate !== undefined && (gate.sha !== sha || !validImageId(gate.imageId))) {
      throw new Error("Web browser tests ran on another commit or release image");
    }
    if (gate !== undefined && receipt.imageId !== gate.imageId) {
      throw new Error("Web browser tests ran on another commit or release image");
    }
    if (gate === undefined) {
      log(
        `Web browser receipt for ${sha} verified by commit; release-image cross-check unavailable (no gate receipt from the failed checks phase)`,
      );
    }
  };
  // The signed Android APKs of the commit, from the build host, as android.ts reported them.
  const androidApps = async () => {
    // No orchestrator-side reuse: a stored stamp cannot prove today's tooling. The worker
    // probes the current Java, SDK, and wrappers under the per-commit lock and verifies the
    // staged bytes before reusing; it builds whenever that verification cannot complete.
    const output = await worker("android");
    const line = output.split("\n").find((entry) => entry.startsWith(ANDROID_PREFIX));
    if (!line) throw new Error(`The Android build on ${host} did not return a receipt`);
    const receipt: { sha: string; outDir: string } = JSON.parse(line.slice(ANDROID_PREFIX.length));
    const built: Array<{
      name: string;
      sha: string;
      sha256: string;
      packageId: string;
      versionCode: number;
      nativeCode: string;
      certificateSha256: string;
    }> = output
      .split("\n")
      .filter((entry) => entry.startsWith(APK_PREFIX))
      .map((entry) => JSON.parse(entry.slice(APK_PREFIX.length)));
    if (
      receipt.sha !== sha ||
      built.length !== 2 ||
      built.some((apk) => apk.sha !== sha || !/^[a-f0-9]{64}$/.test(apk.sha256))
    ) {
      throw new Error("The Android build returned APKs of another commit or no checksums");
    }
    return {
      outDir: receipt.outDir,
      files: built.map(({ name, sha256 }) => ({ name, sha256 })),
      // What a host pin reads without opening the APKs.
      manifest: built.map((apk) => ({
        file: apk.name,
        package: apk.packageId,
        versionCode: apk.versionCode,
        abis: [...apk.nativeCode.matchAll(/'([^']+)'/g)].map((match) => match[1]),
        certSha256: apk.certificateSha256,
      })),
    };
  };
  const gateImage = (output: string) => {
    const line = output.split("\n").find((entry) => entry.startsWith(GATE_PREFIX));
    if (!line) throw new Error(`Release on ${host} did not return a gate receipt`);
    return JSON.parse(line.slice(GATE_PREFIX.length)) as {
      sha: string;
      imageId: string;
      validationKey?: string;
    };
  };
  if (values.has("validate-only")) {
    const checks = worker("checks");
    const browser = browserTests(checks);
    // Deferred phases are independent: both run to completion and both
    // report, even when one fails. Nothing is published from here, so
    // stopping the other phase would only lose its result.
    const [checksResult, browserResult] = await Promise.allSettled([checks, browser]);
    const describe = (reason: unknown): string =>
      reason instanceof Error ? reason.message : String(reason);
    const failures: string[] = [];
    if (browserResult.status === "rejected") {
      failures.push(`browser tests: ${describe(browserResult.reason)}`);
    }
    if (checksResult.status === "rejected") {
      failures.push(`validation checks: ${describe(checksResult.reason)}`);
    } else if (validationKey && checksResult.value.split("\n").includes(REQUEUE)) {
      if (failures.length === 0) {
        log("Validation inputs changed. Requeuing at full capacity.");
        await release(values);
        return;
      }
      failures.push("validation inputs changed; requeue deferred until the browser phase passes");
    } else if (!checksResult.value.includes(`Full validation passed for ${sha} in `)) {
      failures.push(`validation checks: missing validation result for ${sha}`);
    }
    if (failures.length > 0) {
      throw new Error(`Post-publication validation failed for ${sha}:\n${failures.join("\n")}`);
    }
    return;
  }
  const archiveCandidate = values.has("archive-host")
    ? stringFlag(values, "archive-host")
    : process.env.FORK_RELEASE_ARCHIVE_HOST;
  const repoRoot = NodePath.resolve(HERE, "../..");
  const archiveCacheIdentity = (): { key: string; version: string } | undefined => {
    try {
      const base = read(
        "git",
        [
          "describe",
          "--tags",
          "--abbrev=0",
          "--match",
          "v[0-9]*.[0-9]*.[0-9]*",
          "--exclude",
          "*-preview*",
          sha,
        ],
        repoRoot,
      );
      const version = base.slice(1);
      const parts = archiveCacheKeyParts({
        tree: read("git", ["rev-parse", `${sha}^{tree}`], repoRoot),
        lockfile: read("git", ["rev-parse", `${sha}:pnpm-lock.yaml`], repoRoot),
        version,
      });
      const key = NodeCrypto.createHash("sha256").update(parts).digest("hex");
      return { key, version };
    } catch {
      return undefined;
    }
  };
  const archiveCacheDir = (key: string) => `~/scratch/fork-release/cache/archive-cache/${key}`;
  const gateImageIdPending = "0".repeat(64);
  const readArchiveCache = (identity: {
    key: string;
    version: string;
  }): { output: string } | undefined => {
    try {
      const dir = archiveCacheDir(identity.key);
      const receipt = JSON.parse(
        read(
          "ssh",
          ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", host, `cat ${dir}/receipt.json`],
          undefined,
          undefined,
          30_000,
        ),
      ) as { key?: string; version?: string; sha256?: string; tag?: string };
      if (receipt.key !== identity.key || receipt.version !== identity.version) return undefined;
      if (typeof receipt.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(receipt.sha256))
        return undefined;
      const archiveName = `t3-${identity.version}-linux-x64.tar.gz`;
      const result: BuildResult = {
        imageId: gateImageIdPending,
        tag: `fork-v${identity.version}-${sha.slice(0, 7)}`,
        sha,
        version: identity.version,
        outDir: dir,
        files: ["SHA256SUMS", archiveName],
      };
      return { output: RESULT_PREFIX + JSON.stringify(result) };
    } catch {
      return undefined;
    }
  };
  const buildArchive = async () => {
    const identity = archiveCacheIdentity();
    if (identity && !values.has("no-archive-cache") && !values.has("validate-only")) {
      const cached = readArchiveCache(identity);
      if (cached) {
        log(
          `Reusing cached CLI archive for inputs ${identity.key.slice(0, 12)}; smoke test follows download.`,
        );
        return { archiveHost: host, output: cached.output, fromCache: true, identity };
      }
    }
    if (
      archiveCandidate &&
      archiveCandidate !== host &&
      profile === "fast" &&
      !values.has("keep-archive-on-host")
    ) {
      const image = await alternateArchiveImage(host, archiveCandidate, sha);
      if (image !== undefined) {
        log(`Trying the release archive on ${archiveCandidate} with the matching cached image.`);
        try {
          return {
            archiveHost: archiveCandidate,
            output: await worker("archive", archiveCandidate, image),
          };
        } catch (error) {
          log(
            `Archive on ${archiveCandidate} stopped: ${error instanceof Error ? error.message : String(error)}. Building on ${host}.`,
          );
        }
      } else {
        log(`No matching cached image on ${archiveCandidate}. Building the archive on ${host}.`);
      }
    }
    return { archiveHost: host, output: await worker("archive") };
  };
  const androidSkipReason = values.has("skip-android")
    ? "--skip-android"
    : findAndroidSkipReason(sha);
  if (androidSkipReason) log(`Skipping Android APKs (${androidSkipReason}).`);
  const checks = worker("checks");
  const androidPromise = androidSkipReason ? undefined : androidApps();
  // Suppress unhandled rejection if Android fails while the CLI gate is still running.
  androidPromise?.catch(() => undefined);
  const pendingAndroid = androidPromise ? [androidPromise] : [];
  const gateSteps = [checks, buildArchive(), browserTests(checks)] as const;
  const [checked, archived] = await Promise.all(gateSteps).catch((error) =>
    stopRunning(error, [...gateSteps, ...pendingAndroid]),
  );
  const local = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-release-"));
  let cliPublished = false;
  try {
    const gate = gateImage(checked);
    const readArchiveReceipt = (output: string): BuildResult => {
      const line = output.split("\n").find((entry) => entry.startsWith(RESULT_PREFIX));
      if (!line) throw new Error("Release worker did not return an archive receipt");
      return JSON.parse(line.slice(RESULT_PREFIX.length));
    };
    let { archiveHost } = archived;
    archiveHost = laneActualHost(archived.output, archiveHost);
    let result = readArchiveReceipt(archived.output);
    const fromCache = (archived as { fromCache?: boolean }).fromCache === true;
    if (fromCache) result = { ...result, imageId: gate.imageId };
    if (
      archiveHost !== host &&
      gate.sha === sha &&
      result.sha === sha &&
      gate.imageId !== result.imageId
    ) {
      log(`Release image changed on ${host}. Building the archive there.`);
      archiveHost = host;
      result = readArchiveReceipt(await worker("archive"));
    }
    const archiveName: string = archiveFromReceipts(sha, gate, result);
    const downloadHosts = archiveDownloadHosts(archiveHost, host, await eligibleLaneHosts());
    let scpHost: string | undefined;
    for (const candidate of downloadHosts) {
      try {
        run("ssh", [
          "-o",
          "BatchMode=yes",
          "-o",
          "ConnectTimeout=10",
          candidate,
          `test -f ${result.outDir}/${result.files[0]}`,
        ]);
        scpHost = candidate;
        break;
      } catch {
        log(`Archive not on ${candidate}; trying the next host.`);
      }
    }
    if (scpHost === undefined) {
      throw new Error(
        `Archive files not found on any download host (${downloadHosts.join(", ")}): ${result.outDir}`,
      );
    }
    archiveHost = scpHost;
    log(`Downloading ${archiveName} with scp from ${archiveHost}`);
    run("scp", [
      "-q",
      ...result.files.map((f) => `${archiveHost}:${result.outDir}/${f}`),
      `${local}/`,
    ]);
    log(`Verifying ${archiveName} against SHA256SUMS`);
    const sums = NodeFS.readFileSync(NodePath.join(local, "SHA256SUMS"), "utf8")
      .trim()
      .split("\n")
      .map((l) => l.split(/\s+/) as [string, string]);
    if (
      sums.length !== 1 ||
      sums[0]?.[1] !== archiveName ||
      sha256(NodePath.join(local, archiveName)) !== sums[0][0]
    ) {
      throw new Error(`${archiveName} does not match SHA256SUMS`);
    }
    const archiveSha256 = sums[0][0];
    log(`Verified ${archiveName}`);
    // The archive is built and verified locally; only the GitHub upload remains, and
    // fleet prepare needs the store build, not the published release. Emitting here
    // lets a driver start prepare while the upload runs instead of after it.
    console.log(
      CLI_BUILT_PREFIX +
        JSON.stringify({
          sha,
          tag: result.tag,
          archiveSha256,
          archiveHost,
          outDir: result.outDir,
          localDir: local,
        }),
    );
    if (fromCache) {
      const extractDir = NodeFS.mkdtempSync(
        NodePath.join(NodeOS.tmpdir(), "fork-release-cache-smoke-"),
      );
      try {
        run("tar", ["-xzf", NodePath.join(local, archiveName), "-C", extractDir]);
        run(
          process.execPath,
          [
            NodePath.join(repoRoot, "scripts/smoke-cli-archive.ts"),
            "--dir",
            extractedRoot(extractDir),
            "--expect-version",
            result.version,
          ],
          { cwd: repoRoot },
        );
        log("Cached archive smoke test passed.");
      } finally {
        NodeFS.rmSync(extractDir, { recursive: true, force: true });
      }
    }
    if (!fromCache && !values.has("no-archive-cache") && !values.has("validate-only")) {
      try {
        const identity = archiveCacheIdentity();
        if (identity && identity.version === result.version) {
          const dir = archiveCacheDir(identity.key);
          run("ssh", ["-o", "BatchMode=yes", host, `mkdir -p ${dir}`]);
          run("scp", [
            "-q",
            NodePath.join(local, archiveName),
            NodePath.join(local, "SHA256SUMS"),
            `${host}:${dir}/`,
          ]);
          const receiptPath = NodePath.join(local, "archive-cache-receipt.json");
          NodeFS.writeFileSync(
            receiptPath,
            JSON.stringify({
              key: identity.key,
              version: identity.version,
              sha256: archiveSha256,
              tag: result.tag,
            }) + "\n",
          );
          run("scp", ["-q", receiptPath, `${host}:${dir}/receipt.json`]);
          log(`Cached CLI archive under inputs ${identity.key.slice(0, 12)}.`);
        }
      } catch (error) {
        log(
          `Archive cache store failed (non-fatal): ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (dryRun) {
      log(`Dry run: ${result.tag} CLI archive built in ${elapsed(start)}, not published`);
    } else {
      // Same-tag reruns resume: verify target and archive digest, preserve
      // published bytes, attach only missing assets; never overwrite.
      const publishedReleaseMatches = (): boolean => {
        let parsed: {
          targetCommitish?: string;
          isDraft?: boolean;
          assets?: Array<{ name: string; digest?: string }>;
        };
        try {
          parsed = JSON.parse(
            read(
              "gh",
              [
                "release",
                "view",
                result.tag,
                "--repo",
                REPO,
                "--json",
                "tagName,targetCommitish,isDraft,assets",
              ],
              undefined,
              { ...process.env, GIT_TERMINAL_PROMPT: "0" },
            ),
          );
        } catch {
          return false;
        }
        const archiveAsset = parsed.assets?.find((assetItem) => assetItem.name === archiveName);
        const sumsAsset = parsed.assets?.find((assetItem) => assetItem.name === "SHA256SUMS");
        let sumsCoverArchive = false;
        if (sumsAsset) {
          try {
            const publishedSums = read(
              "gh",
              [
                "release",
                "download",
                result.tag,
                "--repo",
                REPO,
                "--pattern",
                "SHA256SUMS",
                "--output",
                "-",
              ],
              undefined,
              { ...process.env, GIT_TERMINAL_PROMPT: "0" },
            );
            sumsCoverArchive = publishedSums
              .split("\n")
              .some((lineItem) => lineItem.trim() === `${archiveSha256}  ${archiveName}`);
          } catch {
            sumsCoverArchive = false;
          }
        }
        if (
          parsed.isDraft ||
          parsed.targetCommitish !== result.sha ||
          archiveAsset?.digest !== `sha256:${archiveSha256}` ||
          !sumsCoverArchive
        ) {
          throw new Error(
            `Release ${result.tag} already exists but does not match the built archive ` +
              `(target ${parsed.targetCommitish ?? "unknown"}, archive digest ` +
              `${archiveAsset?.digest ?? "missing"}, SHA256SUMS covers archive: ${sumsCoverArchive}); ` +
              `refusing to reuse or overwrite published bytes`,
          );
        }
        return true;
      };
      if (publishedReleaseMatches()) {
        log(
          `Reusing published ${result.tag}: target and archive digest match; preserving published bytes and attaching only missing assets`,
        );
      } else {
        try {
          log(`Publishing ${result.tag} with gh release create`);
          run("gh", [
            "release",
            "create",
            result.tag,
            ...result.files.map((f) => NodePath.join(local, f)),
            "--repo",
            REPO,
            "--target",
            result.sha,
            "--title",
            result.tag,
            "--notes",
            "",
            "--latest",
          ]);
        } catch (error) {
          if (!publishedReleaseMatches()) throw error;
          log(
            `Reusing published ${result.tag}: created concurrently with matching target and archive digest; preserving published bytes`,
          );
        }
        log(`Published ${result.tag} in ${elapsed(start)}`);
      }
      console.log(
        RESULT_PREFIX +
          JSON.stringify({
            ...result,
            archive: archiveName,
            sha256: archiveSha256,
            published: true,
          }),
      );
    }
    cliPublished = true;

    const attachAndroid = async (): Promise<void> => {
      if (!androidPromise) {
        if (!dryRun) {
          console.log(
            ANDROID_PREFIX +
              JSON.stringify({
                tag: result.tag,
                sha: result.sha,
                skipped: true,
                reason: androidSkipReason,
              }),
          );
        }
        return;
      }
      const apks = await androidPromise;
      log(`Downloading Android assets for ${result.tag} with scp`);
      run("scp", [
        "-q",
        ...apks.files.map(({ name }) => `${host}:${apks.outDir}/${name}`),
        `${local}/`,
      ]);
      for (const { name, sha256: expected } of apks.files) {
        if (sha256(NodePath.join(local, name)) !== expected) {
          throw new Error(`${name} does not match the checksum its build reported`);
        }
      }
      const apkManifest = NodePath.join(local, "apks.json");
      NodeFS.writeFileSync(apkManifest, `${JSON.stringify(apks.manifest, null, 2)}\n`);
      log(`Verified ${apks.files.map(({ name }) => name).join(", ")}`);
      const expectedSumsEntries = [
        { name: archiveName, sha256: archiveSha256 },
        ...apks.files.map(({ name, sha256: fileSha }) => ({ name, sha256: fileSha })),
        { name: "apks.json", sha256: sha256(apkManifest) },
      ];
      if (dryRun) {
        NodeFS.writeFileSync(
          NodePath.join(local, "SHA256SUMS"),
          mergeSumsEntries("", expectedSumsEntries),
        );
        log(`Dry run: ${result.tag} Android apps verified in ${elapsed(start)}, not published`);
        return;
      }
      // Preflight published digests first: matching assets skipped,
      // mismatches throw before any write, missing upload without
      // --clobber, published SHA256SUMS entries merged (never dropped)
      // and updated last only when the merged digest differs.
      const existingDigests: Record<string, string> = Object.fromEntries(
        (
          JSON.parse(
            read(
              "gh",
              ["release", "view", result.tag, "--repo", REPO, "--json", "assets"],
              undefined,
              { ...process.env, GIT_TERMINAL_PROMPT: "0" },
            ),
          ) as { assets?: Array<{ name: string; digest?: string }> }
        ).assets?.map((assetItem) => [assetItem.name, assetItem.digest ?? ""]) ?? [],
      );
      const publishedSums =
        existingDigests.SHA256SUMS !== undefined
          ? read(
              "gh",
              [
                "release",
                "download",
                result.tag,
                "--repo",
                REPO,
                "--pattern",
                "SHA256SUMS",
                "--output",
                "-",
              ],
              undefined,
              { ...process.env, GIT_TERMINAL_PROMPT: "0" },
            )
          : "";
      NodeFS.writeFileSync(
        NodePath.join(local, "SHA256SUMS"),
        mergeSumsEntries(publishedSums, expectedSumsEntries),
      );
      const attachResult = await attachAndroidAssets({
        existingDigests,
        expectedDigests: {
          ...Object.fromEntries(apks.files.map(({ name, sha256: fileSha }) => [name, fileSha])),
          "apks.json": sha256(apkManifest),
        },
        sumsDigest: sha256(NodePath.join(local, "SHA256SUMS")),
        uploadAssets: async (names: string[]) => {
          log(`Publishing Android assets for ${result.tag} with gh release upload`);
          run("gh", [
            "release",
            "upload",
            result.tag,
            ...names.map((name) =>
              name === "apks.json" ? apkManifest : NodePath.join(local, name),
            ),
            "--repo",
            REPO,
          ]);
        },
        uploadSums: async () => {
          log(`Publishing SHA256SUMS for ${result.tag} with gh release upload`);
          run("gh", [
            "release",
            "upload",
            result.tag,
            NodePath.join(local, "SHA256SUMS"),
            "--clobber",
            "--repo",
            REPO,
          ]);
        },
      });
      log(
        `Attached Android APKs to ${result.tag} in ${elapsed(start)}: uploaded ` +
          `${attachResult.uploaded.join(", ") || "nothing"}, skipped ` +
          `${attachResult.skipped.join(", ") || "nothing"}, SHA256SUMS ` +
          (attachResult.sumsUpdated ? "updated" : "unchanged"),
      );
      console.log(
        ANDROID_PREFIX +
          JSON.stringify({ tag: result.tag, sha: result.sha, files: apks.files, skipped: false }),
      );
    };

    // Keep Gradle's memory peak separate from full validation on the same host.
    // attachAndroid reports any build failure alongside the validation result.
    await Promise.allSettled(pendingAndroid);
    const followUps: Array<Promise<void>> = [attachAndroid()];
    if (
      !dryRun &&
      (profile === "fast" || (profile === "medium" && checked.includes("] Reusing ")))
    ) {
      log("Starting separate full validation after publication.");
      followUps.push(
        release(
          new Map<string, string | true>([
            ...values,
            ["rev", sha],
            ["dry-run", true],
            ["profile", "safe"],
            ["validate-only", true],
          ]),
          values.has("check-mem") || values.has("mem") ? undefined : gate.validationKey,
        ),
      );
    }
    const outcomes = await Promise.allSettled(followUps);
    const errors = outcomes.flatMap((outcome) =>
      outcome.status === "rejected" ? [outcome.reason] : [],
    );
    if (errors.length > 1) {
      for (const error of errors.slice(1)) {
        console.error(`[fork-release] ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (errors.length > 0) throw errors[0];
  } catch (error) {
    if (!cliPublished) await stopRunning(error, pendingAndroid);
    throw error;
  } finally {
    NodeFS.rmSync(local, { recursive: true, force: true });
  }
}

const [mode, ...rest] = process.argv.slice(2);
const exitFile = process.env[EXIT_FILE_ENV];
let exitCode = 0;
try {
  if (mode === "bundle-connector") bundleConnector();
  else if (mode === "steps") await steps(flags(rest));
  else if (mode === "build") build(flags(rest));
  else if (mode === "ensure-image") ensureImage(flags(rest));
  else {
    const values = flags(mode === undefined ? [] : [mode, ...rest]);
    if (
      values.has("connector") &&
      (values.get("connector") !== true ||
        values.has("full") ||
        values.has("validate-only") ||
        (values.has("dry-run") && values.get("dry-run") !== true))
    ) {
      throw new Error("Invalid connector flags. Use --connector with optional --dry-run.");
    }
    if (exitFile || values.get("foreground") === true) await release(values);
    else exitCode = await releaseInUnit(values);
  }
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[fork-release] ${message}`);
  if (!releaserFailureReported) {
    await reportReleaserFailure({
      kind: "fork-release-failure",
      message: `Fork release failed: ${message}`,
      fingerprint: ["fork-release-failure"],
      tags: { mode: mode ?? "release" },
    });
  }
  exitCode = 1;
}
if (exitFile) NodeFS.writeFileSync(exitFile, `${exitCode}\n`);
process.exit(exitCode);
