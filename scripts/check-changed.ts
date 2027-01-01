// oxlint-disable effecttsgo/node-builtin-import -- hashes inputs with node:crypto and sizes the budget with node:os.
// Runs CI's fast checks for this branch's changes: format of the
// changed files, knip, generated GraphQL operations, i18n catalogs, lint and type check of the
// affected packages and their dependents, the test files beside the changed files (and
// beside the files of other packages that import a changed packages/ module), the
// whole suites a changed test setup file reaches, and the cross-file checks those
// miss (agent context budget, React Compiler coverage of the changed client files).
// A dependency change also gets the unused-patch install check below. CI still
// runs the full test suites and the jobs listed in the summary.
//
//   vp run check:changed                  compare against the closest merge base with any remote main
//   vp run check:changed <ref>            compare against the merge base with <ref>
//   vp run check:changed --compact        only print failing/timed-out step output plus summary
//   vp run check:changed --format         format changed files before running checks (opt-in)
//   vp run check:changed --skip-tests     leave out the test steps, for a caller that runs every suite
//   vp run check:changed --concurrency 1  run the steps one at a time
//
// Uncommitted and untracked files count. Affected packages come from
// .github/scripts/ci-changes.cjs, the same mapping CI uses to gate its jobs.
// The steps run side by side within a budget derived from the machine's cores
// and available memory, and each prints its output when it finishes. A step
// running past the timeout is killed with its process group and reported as
// TIMEOUT. On Linux each step's peak memory and the run's peak are printed, so a
// caller can size a memory limit for the next run. A rerun on exactly the files of
// the last passing run prints that run's summary.
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import { directoryCandidateNames } from "@t3tools/shared/directoryEntries";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { decide, readWorkspace } from "../.github/scripts/ci-changes.cjs";
import { vitePlusCommand } from "./check-changed-command.ts";
import { availableMemory, memoryGate } from "./lib/memory-gate.ts";
import {
  dependentFiles,
  tsconfigAliases,
  type PathAlias,
  type WorkspacePackage,
} from "./lib/import-graph.ts";

const GiB = 1024 ** 3;

// A typecheck or test step can take several cores and gigabytes of memory, so
// allow one step per two cores and per 6 GiB of available memory.
export const defaultConcurrency = (cores: number, availableBytes: number) =>
  Math.max(1, Math.min(Math.floor(cores / 2), Math.floor(availableBytes / (6 * GiB))));

// Headroom over the estimated need, for peaks the history has not seen yet.
export const MEMORY_HEADROOM = 1.25;

// The most parallel slots, one per two cores, whose need with headroom fits the memory available
// or costs no more than one slot. Type-aware lint takes the same memory with one thread as with
// twelve, so memory is spent by running fewer steps side by side, never by starving one, and the
// steps after the lone lint run side by side within what it takes.
export const fitConcurrency = (
  cores: number,
  availableBytes: number,
  needAt: (slots: number) => number,
) => {
  const budget = Math.max(availableBytes, needAt(1) * MEMORY_HEADROOM);
  for (let slots = Math.max(1, Math.floor(cores / 2)); slots > 1; slots--) {
    if (needAt(slots) * MEMORY_HEADROOM <= budget) return slots;
  }
  return 1;
};

export type Outcome = "pass" | "FAIL" | "TIMEOUT" | "SKIP";

const formatGiB = (bytes: number) => `${(bytes / GiB).toFixed(1)} GiB`;
// The figure a caller sizing a job reads from --print-memory's last line; check:changed
// itself takes about 1 GiB even when it runs no step.
const printNeed = (bytes: number) =>
  Console.log(String(Math.max(1, Math.ceil((bytes * MEMORY_HEADROOM) / GiB))));

// Peak memory of a kind of step where this checkout has measured none yet, rounded up
// from measured runs. Type-aware lint loads a package's whole program however few of its
// files it checks, so a check counts per package: a few web files peaked at 6.4 GiB.
const DEFAULT_STEP_PEAK_GIB: Readonly<Record<string, number>> = {
  // A workspace-wide run peaked at 12.35 GiB, its lint alone at 12.0.
  "check (workspace)": 12.5,
  "check (apps/web)": 8,
  "check (apps/server)": 5,
  knip: 4.5,
  test: 2.5,
  // One browser test file peaked at 5.5 GiB.
  "test (browser)": 6,
  "test (whole suites)": 6,
  i18n: 1,
};
const defaultPeakGiB = (kind: string) =>
  DEFAULT_STEP_PEAK_GIB[kind] ??
  (/^check \((?:apps|evals|scripts|fork)\b/.test(kind)
    ? 5.5
    : kind.startsWith("check (")
      ? 2.5
      : 0.5);
// check:changed itself and the processes between it and each step.
const RUN_OVERHEAD_BYTES = 0.5 * GiB;
const PEAK_HISTORY = 5;

// The history is the user's, not the checkout's: a fresh worktree or a build host's fresh copy
// starts on the peaks other checkouts measured instead of the cautious defaults, which run a
// web change's steps one after another. T3_CHECK_PEAKS_FILE moves it, for tests of the defaults.
const peaksFile = Effect.fn("checkChanged.peaksFile")(function* () {
  const path = yield* Path.Path;
  const cacheHome = Option.getOrElse(yield* Config.option(Config.String("XDG_CACHE_HOME")), () =>
    path.join(NodeOS.homedir(), ".cache"),
  );
  return Option.getOrElse(yield* Config.option(Config.String("T3_CHECK_PEAKS_FILE")), () =>
    path.join(cacheHome, "t3code", "check-changed-peaks.json"),
  );
});

// The memory kind of a check over these paths: one Oxlint run loads the program of every
// package the paths fall in, where the paths may be the packages' folders themselves, so a
// check over several packages is a kind of its own.
export const checkKinds = (
  packages: ReadonlyArray<{ readonly dir: string }>,
  paths: ReadonlyArray<string>,
) => {
  const dirs = [
    ...new Set(
      paths.map((file) => {
        const owner = packages
          .filter((pkg) => file === pkg.dir || file.startsWith(`${pkg.dir}/`))
          .sort((a, b) => b.dir.length - a.dir.length)[0];
        return owner?.dir ?? ".";
      }),
    ),
  ].sort();
  return dirs.length === 0 ? [] : [`check (${dirs.join(" + ")})`];
};

// A check over several packages before it was measured: programs of one workspace share
// most of their types, so it needs its largest package plus a little per further one. A
// client-runtime change reaching web, mobile and desktop peaked at 9.3 GiB, web alone at 7.6.
const PER_FURTHER_PACKAGE_BYTES = 0.5 * GiB;

// The memory a run of these steps needs: a step that takes every slot runs alone, the
// others up to one per slot side by side. Each kind counts at the highest of its recent
// measured peaks, or its default before any.
export const memoryNeed = (
  steps: ReadonlyArray<{
    readonly memoryKinds?: ReadonlyArray<string> | undefined;
    readonly weight?: number | undefined;
  }>,
  peaks: Readonly<Record<string, ReadonlyArray<number>>>,
  concurrency: number,
) => {
  const estimateKind = (kind: string): number => {
    const measured = peaks[kind];
    if (measured && measured.length > 0) return Math.max(...measured);
    const parts = /^check \((.+)\)$/.exec(kind)?.[1]?.split(" + ") ?? [];
    if (parts.length < 2) return defaultPeakGiB(kind) * GiB;
    const largest = Math.max(...parts.map((dir) => estimateKind(`check (${dir})`)));
    // Shared types make the per-package increment overstate broad changes.
    // Bound only the extrapolation. A measured package or combination always wins.
    const workspace = Math.max(
      defaultPeakGiB("check (workspace)") * GiB,
      estimateKind("check (workspace)"),
    );
    return Math.min(
      largest + (parts.length - 1) * PER_FURTHER_PACKAGE_BYTES,
      Math.max(largest, workspace),
    );
  };
  // A step that spans several kinds, such as one check over two packages, needs the most.
  const estimate = (kinds: ReadonlyArray<string> | undefined) =>
    Math.max(defaultPeakGiB("") * GiB, ...(kinds ?? []).map(estimateKind));
  const alone = steps
    .filter((step) => (step.weight ?? 1) >= concurrency)
    .map((step) => estimate(step.memoryKinds));
  const sideBySide = steps
    .filter((step) => (step.weight ?? 1) < concurrency)
    .map((step) => estimate(step.memoryKinds))
    .sort((a, b) => b - a)
    .slice(0, concurrency)
    .reduce((sum, bytes) => sum + bytes, 0);
  return Math.max(sideBySide, ...alone) + RUN_OVERHEAD_BYTES;
};

const PeakHistory = Schema.fromJsonString(
  Schema.Record(Schema.String, Schema.Array(Schema.Number)),
);
const decodePeakHistory = Schema.decodeEffect(PeakHistory);
const encodePeakHistory = Schema.encodeEffect(PeakHistory);

// A missing or unreadable history means no measurements yet, so defaults apply.
export const readPeaks = Effect.fn("checkChanged.readPeaks")(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(yield* peaksFile()).pipe(
    Effect.flatMap(decodePeakHistory),
    Effect.orElseSucceed((): Readonly<Record<string, ReadonlyArray<number>>> => ({})),
  );
});

// Adds measured peaks to each kind's recent history. Losing them only leaves the next run
// on older figures or defaults, so a failed write is a warning.
export const recordPeaks = Effect.fn("checkChanged.recordPeaks")(function* (
  peaks: Readonly<Record<string, ReadonlyArray<number>>>,
  measured: ReadonlyArray<{ readonly kind: string; readonly bytes: number }>,
) {
  if (measured.length === 0) return;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const next: Record<string, ReadonlyArray<number>> = { ...peaks };
  for (const { kind, bytes } of measured) {
    next[kind] = [...(next[kind] ?? []), bytes].slice(-PEAK_HISTORY);
  }
  const file = yield* peaksFile();
  yield* Effect.gen(function* () {
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}`;
    yield* fs.writeFileString(temp, yield* encodePeakHistory(next));
    yield* fs.rename(temp, file);
  }).pipe(Effect.catch((error) => Console.warn(`  could not keep step peaks: ${String(error)}`)));
});

export interface ProcessEntry {
  readonly parent: number;
  readonly bytes: number;
}

// Resident memory of a process and every descendant. Shared pages count once per
// process, so the sum errs high, which is the safe side for sizing a memory limit.
export const treeBytes = (table: ReadonlyMap<number, ProcessEntry>, root: number) => {
  const children = new Map<number, Array<number>>();
  for (const [pid, entry] of table) {
    const siblings = children.get(entry.parent);
    if (siblings) siblings.push(pid);
    else children.set(entry.parent, [pid]);
  }
  let total = 0;
  const pending = [root];
  while (pending.length > 0) {
    const pid = pending.pop()!;
    total += table.get(pid)?.bytes ?? 0;
    pending.push(...(children.get(pid) ?? []));
  }
  return total;
};

export const parseProcStatus = (status: string): ProcessEntry | undefined => {
  const parent = /^PPid:\s+(\d+)/m.exec(status);
  if (!parent) return undefined;
  // Kernel threads have no VmRSS line.
  const rss = /^VmRSS:\s+(\d+) kB/m.exec(status);
  return { parent: Number(parent[1]), bytes: rss ? Number(rss[1]) * 1024 : 0 };
};

const readProcessTable = Effect.fn("checkChanged.readProcessTable")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const table = new Map<number, ProcessEntry>();
  for (const name of yield* fs.readDirectory("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    // A process can exit between the listing and the read.
    const status = yield* Effect.option(fs.readFileString(`/proc/${name}/status`));
    const entry = Option.isSome(status) ? parseProcStatus(status.value) : undefined;
    if (entry) table.set(Number(name), entry);
  }
  return table;
});

// Samples the memory of each step's process tree and of the whole run, so the
// summary can say how much memory a run of this change needs. Linux only: other
// platforms report no figure rather than a guessed one.
export const makeMemoryMonitor = Effect.fn("checkChanged.makeMemoryMonitor")(function* (
  platform: NodeJS.Platform,
) {
  const roots = new Map<number, number>();
  let runPeak = 0;
  const enabled = platform === "linux";
  if (enabled) {
    const sample = readProcessTable().pipe(
      Effect.map((table) => {
        runPeak = Math.max(runPeak, treeBytes(table, process.pid));
        for (const [pid, peak] of roots) roots.set(pid, Math.max(peak, treeBytes(table, pid)));
      }),
      Effect.ignore,
    );
    yield* sample.pipe(
      Effect.andThen(Effect.sleep("500 millis")),
      Effect.forever,
      Effect.forkScoped,
    );
  }
  return {
    enabled,
    track: (pid: number) => {
      if (enabled) roots.set(pid, -1);
    },
    // Undefined where nothing was measured (another platform, or a step that ended
    // before the first sample), never a zero that reads as "no memory".
    peakOf: (pid: number) => {
      const peak = roots.get(pid);
      return peak !== undefined && peak > 0 ? peak : undefined;
    },
    runPeak: () => (enabled ? runPeak : undefined),
  };
});

// Matches ANSI CSI sequences so diagnostic detection works when FORCE_COLOR=1.
const ANSI_ESCAPE = /\u001b\[[0-9;]*m/g;
const PRIMARY_DIAGNOSTIC_LINE = /(?:^|\s)(?:FAIL\b|×\s|✕\s|✗\s|error\s+TS\d+:)/;
const FALLBACK_DIAGNOSTIC_LINE =
  /(?:^|\s)(?:Error:|AssertionError|SyntaxError|TypeError|ReferenceError|ERR_[A-Z0-9_]+|error:)/;

export const compactStepOutput = (output: string, maxLines = 40): string => {
  const raw = output.trimEnd().split(/\r?\n/);
  let first = 0;
  while (first < raw.length && raw[first]!.trim() === "") first += 1;
  const lines = raw.slice(first);
  if (lines.length <= maxLines) return lines.join("\n");
  let firstDiag = -1;
  for (let index = 0; index < lines.length; index++) {
    const rawLine = lines[index]!;
    const line = rawLine.includes("\u001b[") ? rawLine.replace(ANSI_ESCAPE, "") : rawLine;
    if (PRIMARY_DIAGNOSTIC_LINE.test(line)) {
      firstDiag = index;
      break;
    }
    if (firstDiag < 0 && FALLBACK_DIAGNOSTIC_LINE.test(line)) firstDiag = index;
  }
  if (firstDiag >= 0) {
    const start = Math.min(Math.max(0, firstDiag - 2), Math.max(0, lines.length - maxLines));
    const end = Math.min(lines.length, start + maxLines);
    const out: Array<string> = [];
    if (start > 0) out.push(`... (${start} earlier lines omitted)`);
    out.push(...lines.slice(start, end));
    if (end < lines.length) {
      out.push(
        `... (${lines.length - end} more lines omitted; rerun without --compact for full output)`,
      );
    }
    return out.join("\n");
  }
  const head = Math.floor(maxLines / 2);
  const tail = maxLines - head;
  return [
    ...lines.slice(0, head),
    `... (${lines.length - maxLines} lines omitted; rerun without --compact for full output)`,
    ...lines.slice(lines.length - tail),
  ].join("\n");
};

const FAILED_TEST_LINE = /^\s*FAIL\s+(.+?)\s*$/;
const FAILED_TEST_MARK = /^\s*[×✕✗]\s+(.+?)\s*$/;

// What a summary keeps of a failing step: the failing tests Vitest names (its
// "FAIL <project> <file> > <test>" lines, else its "×" marks) and the first
// diagnostic with the lines after it, so the end of a log names the failure.
export const failureDigest = (output: string, maxNames = 20, errorLines = 8) => {
  const lines = output.replace(ANSI_ESCAPE, "").split(/\r?\n/);
  const pick = (pattern: RegExp) => [
    ...new Set(lines.flatMap((line) => pattern.exec(line)?.[1] ?? [])),
  ];
  const failLines = pick(FAILED_TEST_LINE);
  const named = failLines.length > 0 ? failLines : pick(FAILED_TEST_MARK);
  let first = lines.findIndex(
    (line) => PRIMARY_DIAGNOSTIC_LINE.test(line) && !FAILED_TEST_LINE.test(line),
  );
  if (first < 0) first = lines.findIndex((line) => FALLBACK_DIAGNOSTIC_LINE.test(line));
  const error =
    first < 0
      ? []
      : lines
          .slice(first, first + errorLines)
          .filter((line) => line.trim() !== "")
          .map((line) => line.trimEnd());
  return {
    tests: named.slice(0, maxNames),
    more: Math.max(0, named.length - maxNames),
    error,
  };
};

export interface Step<R> {
  readonly name: string;
  readonly run: Effect.Effect<
    {
      readonly ok: boolean;
      readonly output: string;
      readonly cached?: true;
      readonly peakBytes?: number | undefined;
    },
    never,
    R
  >;
  // Budget slots the step holds: one per worker it runs in parallel.
  readonly weight?: number;
  // Groups the step's measured peak memory with earlier runs of the same kind of step.
  readonly memoryKinds?: ReadonlyArray<string>;
  // Vitest runs started together race to rebuild node_modules/.vitest-cache (ENOTEMPTY).
  readonly serial?: boolean;
  // Resume scope: input categories whose digests key this step's checkpoint, so fixing
  // another step's inputs leaves this step's pass reusable. Unset keys on every category.
  readonly inputCategories?: ReadonlyArray<InputCategory>;
  // Resume scope for a step reading named files rather than a category: a digest over
  // exactly those files, so an unrelated source edit leaves the pass reusable.
  readonly checkpointInputs?: Effect.Effect<string, never, R>;
}

// Interrupting a step at its timeout closes the scopes of the processes it
// spawned, which kills each one's process group.
export const runSteps = Effect.fn("checkChanged.runSteps")(function* <R>(
  steps: ReadonlyArray<Step<R>>,
  options: {
    readonly concurrency: number;
    readonly timeoutSeconds: number;
    readonly compact?: boolean;
    // Stop scheduling steps that have not started once one fails or times out. Steps
    // already running finish; with one slot the steps behind a failure never start.
    readonly stopOnFailure?: boolean;
  },
) {
  let failed = false;
  const budget = yield* Semaphore.make(options.concurrency);
  // Steps claim budget one at a time, in order: Semaphore lets a light request
  // take free slots ahead of a waiting heavier one, which would delay typecheck.
  const admission = yield* Semaphore.make(1);
  const serial = yield* Semaphore.make(1);
  return yield* Effect.forEach(
    steps,
    (step) => {
      const timed = Effect.gen(function* () {
        if (options.stopOnFailure && failed) {
          yield* Console.log(`\n> vp ${step.name}  SKIP  not run`);
          return {
            name: step.name,
            outcome: "SKIP" as Outcome,
            time: "not run",
            output: undefined,
            peakBytes: undefined,
            memoryKinds: step.memoryKinds,
          };
        }
        const started = yield* Clock.currentTimeMillis;
        const result = yield* Effect.timeoutOption(step.run, `${options.timeoutSeconds} seconds`);
        const seconds = ((yield* Clock.currentTimeMillis) - started) / 1000;
        const outcome: Outcome = Option.match(result, {
          onNone: () => "TIMEOUT",
          onSome: ({ ok }) => (ok ? "pass" : "FAIL"),
        });
        const peakBytes = Option.getOrUndefined(result)?.peakBytes;
        const time = Option.getOrUndefined(result)?.cached
          ? "cached"
          : outcome === "TIMEOUT"
            ? `killed after ${options.timeoutSeconds}s`
            : `${seconds.toFixed(1)}s` +
              (peakBytes === undefined ? "" : `  peak ${formatGiB(peakBytes)}`);
        if (!options.compact || outcome !== "pass") {
          yield* Console.log(`\n> vp ${step.name}  ${outcome}  ${time}`);
          const output = Option.getOrUndefined(result)?.output.trimEnd();
          if (output) {
            yield* Console.log(options.compact ? compactStepOutput(output) : output);
          }
        }
        if (outcome !== "pass") failed = true;
        const output = outcome === "FAIL" ? Option.getOrUndefined(result)?.output : undefined;
        return { name: step.name, outcome, time, output, peakBytes, memoryKinds: step.memoryKinds };
      });
      const slots = Math.min(step.weight ?? 1, options.concurrency);
      const limited = Effect.acquireUseRelease(
        admission.withPermit(budget.take(slots)),
        () => timed,
        () => budget.release(slots),
      );
      return step.serial ? serial.withPermit(limited) : limited;
    },
    { concurrency: "unbounded" },
  );
});

const CacheEntry = Schema.fromJsonString(
  Schema.Struct({ key: Schema.String, summary: Schema.Array(Schema.String) }),
);
const decodeCacheEntry = Schema.decodeEffect(CacheEntry);
const encodeCacheEntry = Schema.encodeEffect(CacheEntry);

const collectBytes = (stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>) =>
  Stream.runCollect(stream).pipe(Effect.map((chunks) => Buffer.concat(chunks)));

// Fails on a nonzero exit: an empty file list from a broken index would
// otherwise pass as "no changes". quotePath=false keeps non-ASCII paths as real
// paths instead of quoted escapes.
export const git = Effect.fn("checkChanged.git")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make("git", ["-c", "core.quotePath=false", ...args], { cwd }),
      );
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [collectBytes(handle.stdout), collectBytes(handle.stderr), handle.exitCode],
        { concurrency: "unbounded" },
      );
      if (exitCode !== 0) {
        return yield* Effect.fail(
          `check:changed: git ${args.join(" ")} exited with ${exitCode}: ${stderr.toString().trim()}`,
        );
      }
      return stdout;
    }),
  );
});
export const gitLines = (cwd: string, args: ReadonlyArray<string>) =>
  git(cwd, args).pipe(Effect.map((stdout) => stdout.toString().split("\n").filter(Boolean)));

const gitPaths = (cwd: string, command: "diff" | "ls-files", args: ReadonlyArray<string>) =>
  git(cwd, [command, "-z", ...args]).pipe(
    Effect.map((stdout) => stdout.toString().split("\0").filter(Boolean)),
  );

// Ignored files that checks read: generated sources, declarations, and env files.
const generatedInput = /(^|\/)\.(generated|astro)\//;
const declarationInput = /\.d\.ts$/;
const envInput = /(^|\/)\.env[^/]*$/;
const checkInput = new RegExp(
  `${generatedInput.source}|${declarationInput.source}|${envInput.source}`,
);
const inNodeModules = /(^|\/)node_modules\//;
// Astro regenerates these declarations before checking them. Counting its own
// outputs as inputs prevents a fresh worktree's first pass from being cached.
const astroOutputs = new Set([
  "apps/marketing/.astro/content.d.ts",
  "apps/marketing/.astro/types.d.ts",
]);

const INPUT_CATEGORY_LABELS = {
  tracked: "tracked files",
  untracked: "untracked files",
  generated: "generated files",
  declarations: "declarations",
  env: "env files",
  install: "install metadata",
} as const;

type InputCategory = keyof typeof INPUT_CATEGORY_LABELS;
export type InputCategoryDigests = Readonly<Record<InputCategory, string>>;

const classifyIgnoredInput = (file: string) => {
  if (file.endsWith("/")) return "untracked" as const;
  if (generatedInput.test(file)) return "generated" as const;
  if (declarationInput.test(file)) return "declarations" as const;
  return "env" as const;
};

export const changedInputCategories = (
  before: InputCategoryDigests,
  after: InputCategoryDigests,
): ReadonlyArray<string> =>
  (Object.keys(INPUT_CATEGORY_LABELS) as ReadonlyArray<InputCategory>)
    .filter((category) => before[category] !== after[category])
    .map((category) => INPUT_CATEGORY_LABELS[category]);

// Pathspecs don't stop git from walking an ignored directory, and on Windows it follows pnpm's
// junctions in node_modules until MAX_PATH. `--directory` lists one without entering it.
export const ignoredCheckInputs = Effect.fn("checkChanged.ignoredCheckInputs")(function* (
  root: string,
) {
  const list = (args: ReadonlyArray<string>) => gitPaths(root, "ls-files", args);
  const ignored = ["--others", "--ignored", "--exclude-standard"];
  // `--directory` hides a directory where the index has a file; `-k` lists those.
  const [listed, replaced] = yield* Effect.all(
    [list([...ignored, "--directory"]), list(["-k", "--directory"])],
    { concurrency: 2 },
  );
  const entries = [...new Set([...listed, ...replaced])].sort();
  // git lists an untracked directory whose contents are all ignored together with them;
  // listing it again would walk its node_modules.
  const directories = entries.filter(
    (entry, index) =>
      entry.endsWith("/") && !inNodeModules.test(entry) && !entries[index + 1]?.startsWith(entry),
  );
  const files = entries.filter((entry) => !entry.endsWith("/"));
  // Calls fit Windows' 32,767-character command line: 16 covers `:(literal)`, quotes, a space.
  // `.git/` matches nothing; it stops git starting its walk inside a nested repository.
  const longest = directories.reduce((max, dir) => Math.max(max, dir.length), 0);
  const size = Math.max(1, Math.floor(30_000 / (longest + 16)));
  for (let start = 0; start < directories.length; start += size) {
    const batch = directories.slice(start, start + size).map((dir) => `:(literal)${dir}`);
    files.push(...(yield* list([...ignored, "--", ":(literal).git/", ...batch])));
  }
  // A nested repository is listed by its directory, as the old pathspecs listed it.
  return files
    .filter((file) => !astroOutputs.has(file))
    .filter((file) => !inNodeModules.test(file) && (file.endsWith("/") || checkInput.test(file)))
    .sort();
});

export const comparisonBase = Effect.fn("checkChanged.comparisonBase")(function* (
  root: string,
  explicitRef: Option.Option<string>,
) {
  const candidates = Option.isSome(explicitRef)
    ? [{ ref: explicitRef.value, rev: explicitRef.value }]
    : (yield* gitLines(root, ["remote"])).map((name) => ({
        ref: name + "/main",
        rev: "refs/remotes/" + name + "/main",
      }));
  let closest: { ref: string; base: string; ahead: number } | undefined;
  for (const { ref, rev } of candidates) {
    const base = yield* git(root, ["merge-base", "HEAD", rev]).pipe(
      Effect.map((stdout) => stdout.toString().trim()),
      Effect.orElseSucceed(() => undefined),
    );
    if (!base) continue;
    const ahead = Number((yield* git(root, ["rev-list", "--count", base + "..HEAD"])).toString());
    if (!closest || ahead < closest.ahead) closest = { ref, base, ahead };
    // A zero distance is optimal; later ties never replace the first candidate.
    if (ahead === 0) break;
  }
  if (!closest) {
    const tried = candidates.map(({ ref }) => ref).join(", ") || "a remote main";
    return yield* Effect.fail(
      "check:changed: no merge base with " + tried + ". Run git fetch or pass a ref.",
    );
  }
  return closest;
});

// Files that change what the lint and type check report for files that do not import them.
const CHECK_CONFIG_INPUT =
  /(^|\/)(tsconfig[^/]*\.json|package\.json|vite\.config\.[cm]?ts|vitest\.config\.[cm]?ts)$|^oxlint-plugin-t3code\/|\.d\.[cm]?ts$|^pnpm-lock\.yaml$|^pnpm-workspace\.yaml$|^patches\//;
const AMBIENT_DECLARATION = /\bdeclare\s+(?:global\b|module\s+["'])/;

// CI's lint and knip also read Astro components' frontmatter.
const CODE = /\.(?:[cm]?[jt]sx?|astro)$/;
const TEST = /\.(?:test|spec|story)\.[cm]?[jt]sx?$/;
// Standalone tooling tests use node:test. The release selector uses Vitest.
const NODE_TEST =
  /^(?:\.github\/scripts\/|fork\/(?:sync\.test\.ts$|connect-config\.test\.cjs$|relay\/|tools\/))/;
export const splitTests = (tests: Iterable<string>, platform: NodeJS.Platform) => {
  const paths =
    platform === "win32" ? Array.from(tests, (file) => file.replaceAll("\\", "/")) : tests;
  const all = [...new Set(paths)];
  return {
    vitestTests: all.filter((file) => !NODE_TEST.test(file)),
    nodeTests: all.filter((file) => NODE_TEST.test(file)),
  };
};
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// A flag wins over its environment variable; either must be a positive integer.
const override = Effect.fn("checkChanged.override")(function* (
  flagName: string,
  flag: Option.Option<number>,
  envName: string,
) {
  const [name, value] = Option.isSome(flag)
    ? [`--${flagName}`, flag]
    : [envName, yield* Config.option(Config.Int(envName))];
  if (Option.isSome(value) && value.value < 1) {
    return yield* Effect.fail(`check:changed: ${name} must be a positive integer.`);
  }
  return value;
});

// Tests that read a doc or the CLI command tree; the changed file has no test beside it to
// select them. The feedback subjects list every t3 command, so a new command must reach it.
export const docReaderTests = (files: ReadonlyArray<string>) => [
  ...(files.includes("docs/user/t3-connect-troubleshooting.md")
    ? ["apps/server/src/cloud/ConnectReachability.test.ts"]
    : []),
  ...(files.some((file) => file.startsWith("apps/server/src/cli/"))
    ? ["apps/server/src/feedback/FeedbackReport.test.ts"]
    : []),
];

// The test files beside source files (foo.ts -> foo.test.ts, foo.browser.test.tsx).
export const adjacentTests = Effect.fn("checkChanged.adjacentTests")(function* (
  root: string,
  files: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const found = new Set<string>();
  for (const file of files) {
    const dir = path.dirname(file);
    const prefix = `${path.basename(file).replace(CODE, "")}.`;
    for (const entry of yield* fs.readDirectory(path.join(root, dir))) {
      if (entry.startsWith(prefix) && TEST.test(entry)) {
        found.add(path.join(dir, entry).replaceAll("\\", "/"));
      }
    }
  }
  return found;
});

const decodeManifest = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      name: Schema.optional(Schema.String),
      exports: Schema.optional(Schema.Unknown),
    }),
  ),
);

const decodeEngines = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      engines: Schema.optional(Schema.Struct({ node: Schema.optional(Schema.String) })),
    }),
  ),
);

// Import specifiers other packages use for a changed file under packages/: the
// subpath exports that resolve to it. The bare "." barrel is skipped, since
// everything imports it.
export const exportSpecifiers = (
  manifest: { readonly name?: string | undefined; readonly exports?: unknown },
  relativeFile: string,
) => {
  if (!manifest.name || typeof manifest.exports !== "object" || manifest.exports === null) {
    return [];
  }
  const target = `./${relativeFile.replaceAll("\\", "/")}`;
  return Object.entries(manifest.exports as Record<string, unknown>).flatMap(([key, value]) => {
    if (key === ".") return [];
    const resolved =
      typeof value === "string"
        ? [value]
        : typeof value === "object" && value !== null
          ? Object.values(value).filter((entry) => typeof entry === "string")
          : [];
    return resolved.includes(target) ? [manifest.name + key.slice(1)] : [];
  });
};

// Relative paths a config or module names: setupFiles entries and import specifiers.
const RELATIVE_SPECIFIER = /["'](\.\.?\/[^"'\n]+)["']/g;
const SOURCE_EXTENSIONS = ["", ".ts", ".tsx", ".js", ".mjs", "/index.ts", "/index.tsx"];

// Files every test of a suite loads, mapped to the suites that load them: the
// setupFiles of each Vite config with everything they import relatively, and a
// package's own config. "." is the repo root config, whose setup files reach the
// root project and so every package without a config of its own.
const suiteWideInputs = Effect.fn("checkChanged.suiteWideInputs")(function* (
  root: string,
  packageDirs: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const resolve = Effect.fnUntraced(function* (from: string, specifier: string) {
    const base = path.join(path.dirname(from), specifier);
    for (const extension of SOURCE_EXTENSIONS) {
      const candidate = base + extension;
      const info = yield* Effect.option(fs.stat(path.join(root, candidate)));
      if (Option.isSome(info) && info.value.type === "File") return candidate.replaceAll("\\", "/");
    }
    return undefined;
  });
  const owners = new Map<string, Set<string>>();
  for (const dir of [".", ...packageDirs]) {
    const config = path.join(dir, "vite.config.ts").replaceAll("\\", "/");
    if (!(yield* fs.exists(path.join(root, config)))) continue;
    const text = yield* fs.readFileString(path.join(root, config));
    const setup = /setupFiles\s*:\s*\[([\s\S]*?)\]/g;
    const pending: Array<string> = dir === "." ? [] : [config];
    for (const block of text.matchAll(setup)) {
      for (const [, specifier] of block[1]!.matchAll(RELATIVE_SPECIFIER)) {
        const file = yield* resolve(config, specifier!);
        if (file) pending.push(file);
      }
    }
    const seen = new Set<string>();
    while (pending.length > 0) {
      const file = pending.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      const set = owners.get(file) ?? new Set<string>();
      set.add(dir);
      owners.set(file, set);
      if (file === config) continue;
      const source = yield* fs.readFileString(path.join(root, file));
      for (const [, specifier] of source.matchAll(RELATIVE_SPECIFIER)) {
        const imported = yield* resolve(file, specifier!);
        if (imported && CODE.test(imported)) pending.push(imported);
      }
    }
  }
  return owners;
});

// What the Vitest step runs: the selected test files, except where a changed file is
// loaded by every test of a suite. Then that whole suite runs (its directory as the
// filter), and a setup file of the root config runs every suite, since its root
// project holds every package without a config of its own.
const vitestSelection = (
  files: ReadonlyArray<string>,
  tests: ReadonlyArray<string>,
  suiteInputs: ReadonlyMap<string, ReadonlySet<string>>,
) => {
  const suites = new Map<string, Array<string>>();
  for (const file of files) {
    for (const dir of suiteInputs.get(file) ?? []) {
      suites.set(dir, [...(suites.get(dir) ?? []), file]);
    }
  }
  if (suites.has(".")) return { filters: [], suites, every: true };
  const dirs = [...suites.keys()].sort();
  const filters = [
    ...dirs.map((dir) => `${dir}/`),
    ...tests.filter((test) => !dirs.some((dir) => test.startsWith(`${dir}/`))),
  ];
  return { filters, suites, every: false };
};

// Tests import the code that imports a shared package (ChatView.logic.test.ts
// -> ChatView.logic.ts -> @t3tools/shared/...), so this selects the importing
// files' own tests, one hop: vitest's `related` would pull in most of a package.
export const dependentTests = Effect.fn("checkChanged.dependentTests")(function* (
  root: string,
  files: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const importers = new Set<string>();
  for (const file of files) {
    const match = /^(packages\/[^/]+)\/(.+)$/.exec(file);
    if (!match || TEST.test(file)) continue;
    const manifestPath = path.join(root, match[1]!, "package.json");
    if (!(yield* fs.exists(manifestPath))) continue;
    const manifest = yield* decodeManifest(yield* fs.readFileString(manifestPath));
    for (const specifier of exportSpecifiers(manifest, match[2]!)) {
      // git grep exits 1 on no match.
      const hits = yield* gitLines(root, [
        "grep",
        "-lF",
        "-e",
        `"${specifier}"`,
        "-e",
        `'${specifier}'`,
        "--",
        "apps",
        "packages",
      ]).pipe(Effect.orElseSucceed(() => [] as Array<string>));
      for (const hit of hits) {
        if (CODE.test(hit) && !hit.startsWith(`${match[1]}/`)) importers.add(hit);
      }
    }
  }
  const tests = yield* adjacentTests(
    root,
    [...importers].filter((file) => !TEST.test(file)),
  );
  for (const importer of importers) if (TEST.test(importer)) tests.add(importer);
  return tests;
});

const checkChanged = Effect.fn("checkChanged")(function* (input: {
  readonly ref: Option.Option<string>;
  readonly concurrency: Option.Option<number>;
  readonly timeout: Option.Option<number>;
  readonly compact: boolean;
  readonly format: boolean;
  readonly skipTests: boolean;
  readonly skipReactCompiler: boolean;
  readonly resume: boolean;
  readonly exhaustive: boolean;
  readonly ignoreMemory: Option.Option<string>;
  readonly printMemory: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const root = yield* path.fromFileUrl(new URL("..", import.meta.url));
  const inRoot = (file: string) => path.join(root, file);

  // Another Node major fails in ways that read as code defects: Node 22 does not list
  // node:sea as a built-in, so Vite tries to bundle it for jsdom suites.
  const wantNode = (yield* decodeEngines(yield* fs.readFileString(inRoot("package.json")))).engines
    ?.node;
  const wantMajor = wantNode?.split(".")[0];
  if (wantNode !== undefined && process.versions.node.split(".")[0] !== wantMajor) {
    return yield* Effect.fail(
      `check:changed: runs on Node ${process.versions.node}, but package.json engines asks for ${wantNode}. Run it with Node ${wantMajor}.`,
    );
  }

  // macOS counts its file cache as used, so available memory there would
  // starve a large Mac. Elsewhere availableMemory() honors every cgroup limit above the run.
  const platform = yield* HostProcess.Platform;
  const concurrencyOverride = yield* override(
    "concurrency",
    input.concurrency,
    "CHECK_CHANGED_CONCURRENCY",
  );
  const timeoutSeconds = Option.getOrElse(
    yield* override("timeout", input.timeout, "CHECK_CHANGED_TIMEOUT"),
    () => 900,
  );

  const { ref, base } = yield* comparisonBase(root, input.ref);
  // --no-renames lists a rename as its old and new path, as CI does.
  const changedFiles = gitPaths(root, "diff", ["--name-only", "--no-renames", base, "--"]);
  const untrackedFiles = gitPaths(root, "ls-files", ["--others", "--exclude-standard"]);
  const listChangedFiles = Effect.gen(function* () {
    return [...new Set([...(yield* changedFiles), ...(yield* untrackedFiles)])].sort();
  });
  let files = yield* listChangedFiles;

  if (files.length === 0) {
    yield* Console.log(`check:changed: no changes since ${base.slice(0, 12)} (${ref}).`);
    if (input.printMemory) yield* printNeed(0);
    return true;
  }
  yield* Console.log(`check:changed: ${files.length} files since ${base.slice(0, 12)} (${ref})`);

  // Ignored generated sources, declarations, env files, and install state affect check results.
  // Hash each category separately so a post-run mismatch names which kind of input changed.
  const ci = Option.getOrElse(yield* Config.option(Config.String("CI")), () => "");
  const hashFiles = Effect.fn("checkChanged.hashFiles")(function* (
    fileList: ReadonlyArray<string>,
    prefix?: Uint8Array,
  ) {
    const hash = NodeCrypto.createHash("sha256");
    if (prefix) hash.update(prefix);
    for (const file of fileList) {
      hash.update(`\0${file}\0`);
      // Untracked nested repositories are listed as directories.
      const info = yield* Effect.option(fs.stat(inRoot(file)));
      if (Option.isSome(info) && info.value.type === "File") {
        const bytes = yield* fs.readFile(inRoot(file));
        hash.update(`${bytes.length}\0`).update(bytes);
      }
    }
    return hash.digest("hex");
  });
  const inputSnapshot = Effect.gen(function* () {
    const flags = ["--no-renames", "--no-ext-diff", "--no-textconv", base, "--"];
    const raw = yield* git(root, ["diff", "--raw", "-z", "--no-abbrev", ...flags]);
    // `-z` output is "<meta>\0<path>\0" per file, so splitting leaves one trailing "".
    const records = raw.toString().split("\0");
    const trailing = records.pop();
    const paths = records.filter((_, i) => i % 2);
    // Staging replaces Git's zero destination ID with a blob ID. Hash the modes
    // and worktree bytes so staging an unchanged edit keeps the passing result.
    const regular =
      /^:((?:100644|100755|000000) (?:100644|100755|000000)) [a-f0-9]+ [a-f0-9]+ [AMD]$/;
    const modes = records.filter((_, i) => i % 2 === 0).map((meta) => regular.exec(meta)?.[1]);
    // Links, submodules, unmerged records and non-UTF8 paths still need the full patch.
    const needsPatch =
      trailing !== "" ||
      records.length % 2 !== 0 ||
      modes.includes(undefined) ||
      paths.some((file) => file.includes("\uFFFD"));
    const tracked = needsPatch
      ? yield* hashFiles(yield* changedFiles, yield* git(root, ["diff", "--binary", ...flags]))
      : yield* hashFiles(paths, Buffer.from(modes.join("\0")));
    const ignored = yield* ignoredCheckInputs(root);
    const byCategory = {
      untracked: [...(yield* untrackedFiles)],
      generated: [] as Array<string>,
      declarations: [] as Array<string>,
      env: [] as Array<string>,
    };
    for (const file of ignored) {
      byCategory[classifyIgnoredInput(file)].push(file);
    }
    const categories: InputCategoryDigests = {
      tracked,
      untracked: yield* hashFiles(byCategory.untracked),
      generated: yield* hashFiles(byCategory.generated),
      declarations: yield* hashFiles(byCategory.declarations),
      env: yield* hashFiles(byCategory.env),
      install: yield* hashFiles(["node_modules/.modules.yaml", "node_modules/.pnpm/lock.yaml"]),
    };
    const keyHash = NodeCrypto.createHash("sha256");
    // CI changes test behavior (vite.config.ts rejects .only under CI).
    keyHash.update(
      `${process.version}\0${base}\0${ci}\0${input.skipTests}\0${input.skipReactCompiler}\0`,
    );
    for (const category of Object.keys(INPUT_CATEGORY_LABELS) as ReadonlyArray<InputCategory>) {
      keyHash.update(`${category}:${categories[category]}\0`);
    }
    return { key: keyHash.digest("hex"), categories };
  });
  let snapshot = yield* inputSnapshot;
  const cachePath = inRoot("node_modules/.cache/check-changed.json");
  // A missing or unreadable cache is a miss, never a failure.
  const cached = yield* fs
    .readFileString(cachePath)
    .pipe(Effect.flatMap(decodeCacheEntry), Effect.option);
  if (Option.isSome(cached) && cached.value.key === snapshot.key) {
    yield* Console.log("Nothing changed since the last passing run.\n");
    for (const line of cached.value.summary) yield* Console.log(line);
    yield* Console.log("  cache: hit");
    if (input.printMemory) yield* printNeed(0);
    return true;
  }

  const memory = yield* makeMemoryMonitor(platform);
  // Output is piped, so keep the colors a terminal would get.
  const env = process.stdout.isTTY ? { FORCE_COLOR: "1" } : {};
  const vp = (args: ReadonlyArray<string>, cwd = root) =>
    Effect.scoped(
      Effect.gen(function* () {
        const [command, commandArgs] = vitePlusCommand(args, platform);
        const handle = yield* spawner.spawn(
          ChildProcess.make(command, commandArgs, {
            cwd,
            env,
            extendEnv: true,
            forceKillAfter: "5 seconds",
          }),
        );
        memory.track(handle.pid);
        const [output, exitCode] = yield* Effect.all(
          [Stream.mkString(Stream.decodeText(handle.all)), handle.exitCode],
          { concurrency: 2 },
        );
        return { ok: exitCode === 0, output, peakBytes: memory.peakOf(handle.pid) };
      }),
    ).pipe(Effect.catch((error) => Effect.succeed({ ok: false, output: error.message })));
  const command = (name: string, args: ReadonlyArray<string>) => ({ name, run: vp(args) });

  // Format changed files before taking the cache baseline and building the check plan so any
  // concurrent edit during formatting is still checked by every step before caching.
  let preResults: Array<{
    readonly name: string;
    readonly outcome: Outcome;
    readonly time: string;
    readonly output?: string | undefined;
    readonly peakBytes?: number | undefined;
    readonly memoryKinds?: ReadonlyArray<string> | undefined;
  }> = [];
  if (input.format && !input.printMemory) {
    const initialPresent = yield* Effect.filter(files, (file) => fs.exists(inRoot(file)));
    if (initialPresent.length > 0) {
      const formatted = yield* runSteps(
        [command("format", ["fmt", "--no-error-on-unmatched-pattern", ...initialPresent])],
        { concurrency: 1, timeoutSeconds, compact: input.compact },
      );
      if (formatted.every((result) => result.outcome === "pass")) {
        snapshot = yield* inputSnapshot;
        files = yield* listChangedFiles;
        if (files.length === 0) {
          yield* Console.log(`check:changed: no changes since ${base.slice(0, 12)} (${ref}).`);
          return true;
        }
      } else {
        preResults = [...formatted];
      }
    }
  }

  const present = yield* Effect.filter(files, (file) => fs.exists(inRoot(file)));
  const code = present.filter((file) => CODE.test(file));
  const packages = readWorkspace();
  // Node runs the fork launcher outside every workspace tsconfig. Keep CI and
  // release-suite selection conservative, including for any new sibling file.
  const launcher = "fork/releaser/release.ts";
  const selectionTest = "fork/releaser/selection.test.mjs";
  const checkLauncher = present.includes(launcher) && (yield* fs.exists(inRoot(selectionTest)));
  const workspaceFiles = files.filter(
    (file) => file !== "fork/README.md" && !(checkLauncher && file === launcher),
  );
  const { affected, outputs } = decide(workspaceFiles, packages, false);

  // Changed test files, and the test files beside a changed source file
  // (foo.ts -> foo.test.ts, foo.browser.test.tsx). Vitest's import-graph
  // `related` reaches most of a package: one leaf server file pulled in 252 of
  // 406 server test files and took 7 minutes. CI runs the rest.
  const tests = new Set(code.filter((file) => TEST.test(file)));
  if (checkLauncher) tests.add(selectionTest);
  const listings = new Map<string, ReadonlyArray<string>>();
  const presentCode = new Set(code);
  const deletedSources = files.filter(
    (file) => CODE.test(file) && !TEST.test(file) && !presentCode.has(file),
  );
  for (const file of [...code, ...deletedSources]) {
    const dir = path.dirname(file);
    if (!presentCode.has(file) && !listings.has(dir)) {
      // A removed source can have a surviving sibling test, but the parent
      // may have been deleted or replaced by a non-directory in the same diff.
      const absoluteDir = inRoot(dir);
      if (!(yield* fs.exists(absoluteDir))) continue;
      if ((yield* fs.stat(absoluteDir)).type !== "Directory") continue;
    }
    const prefix = `${path.basename(file).replace(CODE, "")}.`;
    const entries = listings.get(dir) ?? (yield* fs.readDirectory(inRoot(dir)));
    listings.set(dir, entries);
    for (const entry of entries) {
      if (entry.startsWith(prefix) && TEST.test(entry)) {
        tests.add(path.join(dir, entry));
      }
    }
  }
  for (const test of yield* dependentTests(root, code)) tests.add(test);
  for (const test of docReaderTests(files)) tests.add(test);
  // It reads files other than the ones beside it, so no changed file selects it.
  if (affected.includes("t3")) tests.add("apps/server/src/provider/AgentContextBudget.test.ts");
  const { vitestTests, nodeTests } = splitTests(tests, platform);
  const vitest = vitestSelection(
    files,
    vitestTests,
    yield* suiteWideInputs(
      root,
      packages.map((pkg) => pkg.dir),
    ),
  );
  const vitestName = vitest.every
    ? "test (every suite)"
    : vitest.suites.size > 0
      ? `test (${[...vitest.suites.keys()].sort().join(", ")} whole, ${
          vitest.filters.length - vitest.suites.size
        } more files)`
      : `test (${vitestTests.length} files)`;

  // React Compiler coverage compiles every client source file, so run only the
  // changed files' cases, in one extra step: a -t filter in the main test step
  // would drop every other test. An app is skipped when the main step already
  // runs its coverage file unfiltered. File filters mirror each coverage test.
  const compilerApps = [
    {
      test: "apps/web/src/reactCompilerCoverage.test.ts",
      root: "apps/web/src/",
      // Test names keep the repo-relative path.
      name: (file: string) => file,
      compiled: (file: string) =>
        /\.tsx?$/.test(file) && !/\.(test|browser)\.tsx?$/.test(file) && !file.endsWith(".gen.ts"),
      // Web has only per-file cases.
      always: [],
    },
    {
      test: "apps/mobile/src/reactCompilerCoverage.test.ts",
      root: "apps/mobile/src/",
      name: (file: string) => file.slice("apps/mobile/".length),
      compiled: (file: string) => /\.tsx?$/.test(file) && !/\.(test\.tsx?|d\.ts)$/.test(file),
      // The Metro, cache, and stale-allowlist cases check more than one file, deletions included.
      always: ["^(?!.*compiles )"],
    },
  ].flatMap(({ test, root: appRoot, name, compiled, always }) => {
    const changed = files.filter((file) => file.startsWith(appRoot) && compiled(file));
    if (changed.length === 0 || tests.has(test)) return [];
    const names = changed
      .filter((file) => present.includes(file))
      .map((file) => `compiles ${escapeRegExp(name(file))}$`);
    const pattern = [...names, ...always];
    return pattern.length > 0 ? [{ test, names, pattern }] : [];
  });

  // knip:check cannot be scoped to a package. Any code change can leave a file,
  // export, or dependency unused (removing the last import of a helper does), so
  // it runs whenever code or a manifest changes. It reparses only what changed
  // since its last run in this checkout.
  const runKnip = files.some(
    (file) => CODE.test(file) || path.basename(file) === "package.json" || file === "knip.jsonc",
  );

  // A version bump can leave a patch unused, causing pnpm to reject the install
  // with ERR_PNPM_UNUSED_PATCH. Check it here as Release Smoke does in CI.
  const runPatchCheck = files.some(
    (file) =>
      file === "pnpm-workspace.yaml" ||
      file === "pnpm-lock.yaml" ||
      file === ".pnpmfile.cjs" ||
      file.startsWith("patches/") ||
      file.startsWith("apps/mobile/deps/") ||
      file.startsWith("apps/web/deps/") ||
      path.basename(file) === "package.json",
  );

  // Resolve without the lockfile in a temp copy to preserve the working tree and lockfile.
  // Copy mobile modules too: they are file: dependencies, not workspace packages.
  // Cached registry metadata limits this to patches stranded by local changes, not registry drift.
  const checkPatches = Effect.scoped(
    Effect.gen(function* () {
      const temp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-patch-check-" });
      const copy = Effect.fnUntraced(function* (relative: string) {
        const dest = path.join(temp, relative);
        yield* fs.makeDirectory(path.dirname(dest), { recursive: true });
        yield* fs.copy(inRoot(relative), dest);
      });
      yield* copy("package.json");
      yield* copy("pnpm-workspace.yaml");
      for (const pkg of packages) yield* copy(`${pkg.dir}/package.json`);
      const modulesDir = "apps/mobile/modules";
      if (yield* fs.exists(inRoot(modulesDir))) {
        for (const entry of directoryCandidateNames(
          yield* fs.readDirectoryEntries(inRoot(modulesDir)),
        )) {
          const manifest = `${modulesDir}/${entry}/package.json`;
          if (yield* fs.exists(inRoot(manifest))) yield* copy(manifest);
        }
      }
      for (const extra of ["apps/mobile/deps", "apps/web/deps", "patches", ".pnpmfile.cjs"]) {
        if (yield* fs.exists(inRoot(extra))) yield* copy(extra);
      }
      const result = yield* vp(["install", "--lockfile-only", "--ignore-scripts"], temp);
      // A fresh resolve can trip over a registry release that wants newer peers than the lockfile
      // holds; that says nothing about patches, and the frozen install in CI covers the lockfile.
      if (
        !result.ok &&
        result.output.includes("ERR_PNPM_PEER_DEP_ISSUES") &&
        !result.output.includes("ERR_PNPM_UNUSED_PATCH")
      ) {
        return { ...result, ok: true };
      }
      if (result.ok || !result.output.includes("ERR_PNPM_UNUSED_PATCH")) return result;
      return {
        ok: false,
        output:
          `${result.output}\nUnused dependency patches: remove each patch named above from ` +
          "patchedDependencies in pnpm-workspace.yaml and from patches/, " +
          "update it to the version the install resolves, " +
          "or pin the dependency that pulls it in to the patched version.",
      };
    }),
  ).pipe(Effect.catch((error) => Effect.succeed({ ok: false, output: error.message })));

  // CI's Lint job checks that generated GraphQL operations match their sources.
  const graphql = [
    "apps/server",
    "packages/issue-tracker-linear",
    "packages/source-control-github",
  ].filter((dir) => files.some((file) => file.startsWith(`${dir}/`)));
  // CI's Lint job checks the GT catalogs, which gt generates from these apps and the
  // packages they depend on.
  const i18nApps = [
    { dir: "apps/web", sources: ["@t3tools/web"] },
    // Nitro's strings live in mobile's catalogs: apps/mobile/gt.config.json scans its source.
    { dir: "apps/mobile", sources: ["@t3tools/mobile", "@t3tools/mobile-nitro"] },
    { dir: "apps/desktop", sources: ["@t3tools/desktop"] },
  ].flatMap(({ dir, sources }) => (sources.some((name) => affected.includes(name)) ? [dir] : []));
  // The affected packages include dependents, so a change is checked against its callers too.
  // A change that affects every package checks the whole workspace, root files included.
  const affectedDirs = packages.filter((pkg) => affected.includes(pkg.name)).map((pkg) => pkg.dir);
  const wholeDirs = [
    ...affectedDirs,
    ...code.filter((file) => !affectedDirs.some((dir) => file.startsWith(`${dir}/`))),
  ];
  // Lint and type check read only the changed files and the files that import them, which
  // is all a change can alter the results of. A change to what configures the check, or to
  // declarations that reach files without an import, checks the affected packages whole.
  const selectCheckPaths = Effect.fn("checkChanged.selectCheckPaths")(function* () {
    if (affectedDirs.length === packages.length) {
      return { paths: [] as Array<string>, why: "the change reaches every package" };
    }
    const configInput = files.find((file) => CHECK_CONFIG_INPUT.test(file));
    if (configInput) return { paths: wholeDirs, why: `${configInput} configures the check` };
    for (const file of code) {
      if (AMBIENT_DECLARATION.test(yield* fs.readFileString(inRoot(file)))) {
        return { paths: wholeDirs, why: `${file} declares global or module types` };
      }
    }
    const listed = yield* gitLines(root, [
      "ls-files",
      "-co",
      "--exclude-standard",
      "--",
      ...affectedDirs,
    ]);
    const existing = new Set([...listed, ...present]);
    const sources = new Map<string, string>();
    for (const file of existing) {
      if (!CODE.test(file)) continue;
      const text = yield* Effect.option(fs.readFileString(inRoot(file)));
      if (Option.isSome(text)) sources.set(file, text.value);
    }
    const aliases: Array<PathAlias> = [];
    for (const dir of affectedDirs) {
      const tsconfig = yield* Effect.option(fs.readFileString(inRoot(`${dir}/tsconfig.json`)));
      if (Option.isSome(tsconfig)) aliases.push(...tsconfigAliases(dir, tsconfig.value));
    }
    const manifests: Array<WorkspacePackage> = [];
    for (const pkg of packages) {
      const manifest = yield* decodeManifest(
        yield* fs.readFileString(inRoot(`${pkg.dir}/package.json`)),
      );
      manifests.push({ name: pkg.name, dir: pkg.dir, exports: manifest.exports });
    }
    const reached = dependentFiles({
      sources,
      packages: manifests,
      aliases,
      exists: (file) => existing.has(file) || files.includes(file),
      changed: files,
    });
    return {
      paths: [...reached].filter((file) => CODE.test(file) && existing.has(file)).sort(),
      why: undefined,
    };
  });
  const checkSelection = yield* selectCheckPaths();
  const checkPaths = checkSelection.paths;
  const runCheck =
    checkSelection.why !== undefined
      ? code.length > 0 || affected.length > 0
      : checkPaths.length > 0;
  const compilerFiles = compilerApps.reduce((count, app) => count + app.names.length, 0);

  const planSteps = (concurrency: number): Array<Step<never>> => [
    ...(runPatchCheck
      ? [
          {
            name: "unused patches",
            run: checkPatches,
            // Reads only manifests, the lockfile, patches and file dependencies, so a
            // source edit fixing another step leaves this pass reusable on resume.
            checkpointInputs: Effect.gen(function* () {
              const extra = yield* gitLines(root, [
                "ls-files",
                "--cached",
                "--others",
                "--exclude-standard",
                "patches",
                "apps/mobile/deps",
                "apps/web/deps",
              ]).pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
              const modulesDir = "apps/mobile/modules";
              const moduleManifests: Array<string> = [];
              const modules = yield* fs
                .readDirectoryEntries(inRoot(modulesDir))
                .pipe(Effect.option);
              if (Option.isSome(modules)) {
                for (const entry of directoryCandidateNames(modules.value)) {
                  moduleManifests.push(`${modulesDir}/${entry}/package.json`);
                }
              }
              return yield* hashFiles([
                "package.json",
                "pnpm-workspace.yaml",
                "pnpm-lock.yaml",
                ".pnpmfile.cjs",
                ...packages.map((pkg) => `${pkg.dir}/package.json`),
                ...moduleManifests,
                ...extra,
              ]);
            }).pipe(
              // Self-contained like the step's own run: the spawner comes from the layer,
              // and a read failure keys the checkpoint on the empty material.
              Effect.provide(NodeServices.layer),
              Effect.orElseSucceed(() => ""),
            ),
          },
        ]
      : []),
    ...(preResults.length === 0 && present.length > 0
      ? [
          {
            ...command("format", ["fmt", "--check", "--no-error-on-unmatched-pattern", ...present]),
            // Formats only the changed files: generated, declaration, env and install
            // drift cannot change its verdict.
            inputCategories: ["tracked", "untracked"] as const,
          },
        ]
      : []),
    ...(runCheck
      ? [
          {
            // Lint rules, type errors and the Effect rules, which only this build of Oxlint has.
            ...command("check", [
              "exec",
              "effect-tsgo",
              "vp",
              "check",
              "--no-fmt",
              "--no-error-on-unmatched-pattern",
              ...checkPaths,
            ]),
            weight: concurrency,
            memoryKinds:
              checkPaths.length === 0 ? ["check (workspace)"] : checkKinds(packages, checkPaths),
          },
        ]
      : []),
    ...(runKnip ? [{ ...command("knip", ["run", "knip:check"]), memoryKinds: ["knip"] }] : []),
    ...graphql.map((dir) =>
      command(`graphql (${dir})`, ["run", "--filter", `./${dir}`, "generate", "--check"]),
    ),
    ...(affected.includes("@t3tools/shared") || files.includes("scripts/generate-html-render.ts")
      ? [command("HTML preview assets", ["run", "html-render:generate", "--check"])]
      : []),
    // i18n-check runs the named apps side by side, so each counts towards the memory needed.
    ...(i18nApps.length > 0
      ? [
          {
            ...command("i18n", ["run", "i18n:check", ...i18nApps]),
            memoryKinds: i18nApps.map(() => "i18n"),
          },
        ]
      : []),
    ...(affected.includes("@t3tools/marketing")
      ? [command("astro check", ["run", "--filter", "@t3tools/marketing", "typecheck"])]
      : []),
    // From the repo root, the root vite.config.ts hands each file to its package's config.
    // apps/server sets fileParallelism: false to avoid in-process sqlite/git races; when several
    // server test files are selected, run them through test:cached so each file gets its own
    // isolated process and runs in parallel instead of serially on one worker.
    ...((vitestTests.length > 0 || vitest.suites.size > 0) && !input.skipTests
      ? (() => {
          const isServerFilter = (filter: string) =>
            filter === "apps/server/" || filter.startsWith("apps/server/");
          const serverFilters = vitest.every ? [] : vitest.filters.filter(isServerFilter);
          const splitServer =
            concurrency > 1 &&
            (serverFilters.includes("apps/server/") || serverFilters.length >= 4);
          if (!splitServer) {
            return [
              {
                ...command(vitestName, [
                  "test",
                  "run",
                  "--passWithNoTests",
                  // Each worker holds a module graph, a browser worker a browser page too.
                  `--maxWorkers=${concurrency}`,
                  ...vitest.filters,
                ]),
                // A whole suite starts as many workers as the machine has cores.
                ...(vitest.suites.size > 0
                  ? { weight: concurrency, memoryKinds: ["test (whole suites)"] }
                  : {
                      memoryKinds: [
                        vitest.filters.some((file) => /\.browser\.test\./.test(file))
                          ? "test (browser)"
                          : "test",
                      ],
                    }),
                serial: true,
              },
            ];
          }
          const otherFilters = vitest.filters.filter((filter) => !isServerFilter(filter));
          const serverStepName = serverFilters.includes("apps/server/")
            ? "test (apps/server whole)"
            : `test (apps/server ${serverFilters.length} files)`;
          const otherSuites = [...vitest.suites.keys()]
            .filter((dir) => dir !== "apps/server")
            .sort();
          const otherStepName =
            otherSuites.length > 0
              ? `test (${otherSuites.join(", ")} whole, ${otherFilters.length - otherSuites.length} more files)`
              : `test (${otherFilters.length} files)`;
          return [
            ...(otherFilters.length > 0
              ? [
                  {
                    ...command(otherStepName, [
                      "test",
                      "run",
                      "--passWithNoTests",
                      `--maxWorkers=${concurrency}`,
                      ...otherFilters,
                    ]),
                    ...(otherSuites.length > 0
                      ? { weight: concurrency, memoryKinds: ["test (whole suites)"] }
                      : {
                          memoryKinds: [
                            otherFilters.some((file) => /\.browser\.test\./.test(file))
                              ? "test (browser)"
                              : "test",
                          ],
                        }),
                    serial: true,
                  },
                ]
              : []),
            {
              ...command(serverStepName, [
                "run",
                "test:cached",
                "--",
                "--concurrency",
                String(concurrency),
                ...serverFilters,
              ]),
              weight: concurrency,
              memoryKinds: ["test (whole suites)"],
              serial: true,
            },
          ];
        })()
      : []),
    ...(nodeTests.length > 0 && !input.skipTests
      ? [
          command(`node --test (${nodeTests.length} files)`, [
            "exec",
            "node",
            "--test",
            ...nodeTests,
          ]),
        ]
      : []),
    ...(compilerApps.length > 0 && !input.skipReactCompiler
      ? [
          {
            ...command(`react compiler (${compilerFiles} files)`, [
              "test",
              "run",
              ...compilerApps.map((app) => app.test),
              "-t",
              compilerApps.flatMap((app) => app.pattern).join("|"),
            ]),
            serial: true,
          },
        ]
      : []),
  ];

  const withCheckpoint = (step: Step<never>): Step<ChildProcessSpawner.ChildProcessSpawner> => ({
    ...step,
    run: Effect.gen(function* () {
      const stepId = NodeCrypto.createHash("sha256").update(step.name).digest("hex");
      const checkpoint = inRoot(`node_modules/.cache/check-changed-steps/${stepId}`);
      // A step that declares its resume scope keys only on that scope, so fixing a later
      // step's inputs (the usual lint fix) leaves this step's pass reusable. Unscoped
      // steps keep the whole-input key, exactly as before.
      const scopeHash = (material: string) =>
        NodeCrypto.createHash("sha256")
          .update(
            `${process.version}\0${base}\0${ci}\0${input.skipTests}\0${input.skipReactCompiler}\0${material}`,
          )
          .digest("hex");
      const key = step.checkpointInputs
        ? scopeHash(yield* step.checkpointInputs)
        : step.inputCategories
          ? scopeHash(
              step.inputCategories
                .map((category) => `${category}:${snapshot.categories[category]}\0`)
                .join(""),
            )
          : snapshot.key;
      const stored = yield* fs.readFileString(checkpoint).pipe(Effect.option);
      if (Option.contains(stored, key)) {
        return { ok: true, output: "", cached: true } as const;
      }
      const result = yield* step.run;
      if (result.ok) {
        yield* Effect.gen(function* () {
          if ((yield* inputSnapshot).key !== snapshot.key) return;
          yield* fs.makeDirectory(path.dirname(checkpoint), { recursive: true });
          const temp = `${checkpoint}.${process.pid}`;
          yield* fs
            .writeFileString(temp, key, { flag: "wx" })
            .pipe(
              Effect.andThen(fs.rename(temp, checkpoint)),
              Effect.ensuring(fs.remove(temp, { force: true }).pipe(Effect.ignore)),
            );
        }).pipe(
          Effect.catch((error) =>
            Console.warn(`  could not checkpoint ${step.name}: ${String(error)}`),
          ),
        );
      }
      return result;
    }),
  });
  const peaks = yield* readPeaks();
  const available = yield* availableMemory(platform);
  const cores = NodeOS.availableParallelism();
  const concurrency = Option.getOrElse(concurrencyOverride, () =>
    available === undefined
      ? defaultConcurrency(cores, NodeOS.totalmem())
      : fitConcurrency(cores, available, (slots) => memoryNeed(planSteps(slots), peaks, slots)),
  );
  if (input.printMemory) {
    // Given one slot's need, fitConcurrency still runs every step that fits beside the others.
    const need = memoryNeed(planSteps(1), peaks, 1);
    yield* Console.log(`check:changed: ${formatGiB(need)} before headroom`);
    yield* printNeed(need);
    return true;
  }
  const steps = planSteps(concurrency);
  yield* memoryGate({
    command: "vp run check:changed",
    // One slot is the least a run can take.
    needBytes: memoryNeed(planSteps(1), peaks, 1),
    platform,
    ignoreReason: input.ignoreMemory,
  });
  const results = [
    ...preResults,
    ...(yield* runSteps(input.resume ? steps.map(withCheckpoint) : steps, {
      concurrency,
      timeoutSeconds,
      compact: input.compact,
      stopOnFailure: !input.exhaustive,
    })),
  ];

  yield* recordPeaks(
    peaks,
    results.flatMap((result) =>
      result.peakBytes === undefined
        ? []
        : (result.memoryKinds ?? []).map((kind) => ({ kind, bytes: result.peakBytes! })),
    ),
  );
  const summary = ["check:changed summary"];
  const logDir = inRoot("node_modules/.cache/check-changed/logs");
  for (const result of results) {
    summary.push(`  ${result.outcome}  ${result.name}  ${result.time}`);
    if (!result.output) continue;
    const digest = failureDigest(result.output);
    for (const test of digest.tests) summary.push(`      failed: ${test}`);
    if (digest.more > 0) summary.push(`      and ${digest.more} more failing tests`);
    for (const line of digest.error) summary.push(`      | ${line}`);
    const log = path.join(
      logDir,
      `${result.name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-|-$/g, "")}.log`,
    );
    const written = yield* fs.makeDirectory(logDir, { recursive: true }).pipe(
      Effect.andThen(fs.writeFileString(log, result.output)),
      Effect.as(true),
      Effect.catch((error) =>
        Console.warn(`  could not keep the ${result.name} log: ${error.message}`).pipe(
          Effect.as(false),
        ),
      ),
    );
    if (written) summary.push(`      full log: ${log}`);
  }
  const runPeak = memory.runPeak();
  if (runPeak !== undefined) {
    // With headroom: the sample interval can miss a short spike.
    summary.push(
      `  peak memory ${formatGiB(runPeak)} with ${concurrency} parallel slots; ` +
        `give a run of this change at least ${Math.ceil((runPeak * MEMORY_HEADROOM) / GiB)} GiB`,
    );
  }
  if (results.some((result) => result.outcome === "SKIP")) {
    summary.push(
      "  SKIP: steps behind the first failure were not run. Rerun with --exhaustive for full diagnostics.",
    );
  }
  if (results.some((result) => result.outcome === "TIMEOUT")) {
    summary.push(
      `  TIMEOUT: ran past ${timeoutSeconds}s and was killed; this is not a check failure. ` +
        "Raise --timeout or lower --concurrency.",
    );
  }
  const ciOnly = Object.entries({
    "full test suites": outputs.test || outputs.test_web || outputs.test_server,
    build: outputs.build,
    rust: outputs.rust,
    "mobile native lint": outputs.mobile_native,
    "release smoke": outputs.release_smoke,
  }).flatMap(([job, runs]) => (runs ? [job] : []));
  if (runCheck) {
    summary.push(
      checkSelection.why === undefined
        ? `  check read ${checkPaths.length} files: the changed files and the files that import them`
        : `  check read the affected packages whole: ${checkSelection.why}`,
    );
  }
  const wholeSuites = vitest.every
    ? [[".", vitest.suites.get(".")!] as const]
    : [...vitest.suites].sort(([a], [b]) => a.localeCompare(b));
  for (const [dir, causes] of input.skipTests ? [] : wholeSuites) {
    summary.push(
      `  ${dir === "." ? "every suite" : `whole ${dir} suite`} ran: every test loads ${causes.join(", ")}`,
    );
  }
  if (ciOnly.length > 0) summary.push(`  CI also runs: ${ciOnly.join(", ")}`);
  if (!runPatchCheck) summary.push("  unused patch check skipped: no dependency files changed");
  if (!runKnip) summary.push("  knip skipped: no code or manifest changed");
  yield* Console.log(`\n${summary.join("\n")}`);

  if (results.some((result) => result.outcome !== "pass")) return false;
  // Recompute after a passing run so edits made during it are never cached as passing.
  const after = yield* inputSnapshot;
  if (after.key !== snapshot.key) {
    const changed = changedInputCategories(snapshot.categories, after.categories);
    yield* Console.log(`  pass not cached: ${changed.join(", ")} changed during the run`);
    return true;
  }
  // Write then rename, so a concurrent run never reads half a file.
  const temp = `${cachePath}.${process.pid}`;
  const cachedOk = yield* Effect.gen(function* () {
    yield* fs.makeDirectory(path.dirname(cachePath), { recursive: true });
    yield* fs.writeFileString(temp, yield* encodeCacheEntry({ key: snapshot.key, summary }));
    yield* fs.rename(temp, cachePath);
    return true;
  }).pipe(
    Effect.catch((error) =>
      Console.warn(`  pass not cached: ${error.message}`).pipe(Effect.as(false)),
    ),
  );
  if (cachedOk) yield* Console.log("  cache: updated");
  return true;
});

export const checkChangedCommand = Command.make(
  "check-changed",
  {
    ref: Argument.String("ref").pipe(
      Argument.withDescription("Compare against the merge base with this ref."),
      Argument.optional,
    ),
    concurrency: Flag.Int("concurrency").pipe(
      Flag.withDescription(
        "Budget of parallel steps and test workers; also CHECK_CHANGED_CONCURRENCY. Defaults to the most, up to one per two cores, whose estimated memory with headroom fits what is available.",
      ),
      Flag.optional,
    ),
    timeout: Flag.Int("timeout").pipe(
      Flag.withDescription(
        "Seconds before a step is killed; also CHECK_CHANGED_TIMEOUT. Defaults to 900.",
      ),
      Flag.optional,
    ),
    compact: Flag.Boolean("compact").pipe(
      Flag.withDescription(
        "Print step output only for failing or timed-out steps, plus the summary and cache status.",
      ),
      Flag.withDefault(false),
    ),
    format: Flag.Boolean("format").pipe(
      Flag.withDescription(
        "Format changed files before running checks (opt-in; default is read-only).",
      ),
      Flag.withDefault(false),
    ),
    skipTests: Flag.Boolean("skip-tests").pipe(
      Flag.withDescription("Leave out the test steps, for a caller that runs every suite itself."),
      Flag.withDefault(false),
    ),
    skipReactCompiler: Flag.Boolean("skip-react-compiler").pipe(
      Flag.withDescription("Leave out the compiler subset when both full client suites cover it."),
      Flag.withDefault(false),
    ),
    resume: Flag.Boolean("resume").pipe(
      Flag.withDescription(
        "Reuse completed checks from the same inputs after a failure or interruption.",
      ),
      Flag.withDefault(false),
    ),
    exhaustive: Flag.Boolean("exhaustive").pipe(
      Flag.withDescription(
        "Run every step even after a failure, for full diagnostics. By default scheduling stops at the first failure.",
      ),
      Flag.withDefault(false),
    ),
    printMemory: Flag.Boolean("print-memory").pipe(
      Flag.withDescription(
        "Run nothing; end with a line holding only the GiB a run of this change needs, headroom included.",
      ),
      Flag.withDefault(false),
    ),
    ignoreMemory: Flag.String("ignore-memory").pipe(
      Flag.withDescription(
        "Run even where less memory is available than the run needs; give the reason. Honored only from an interactive terminal.",
      ),
      Flag.optional,
    ),
  },
  (input) =>
    checkChanged(input).pipe(
      Effect.scoped,
      Effect.catch((message) => Console.error(message).pipe(Effect.as(false))),
      // exitCode, not a failed exit: runMain calls process.exit() on failure, and
      // piped stdout is asynchronous on macOS, so it would cut off step output.
      Effect.flatMap((ok) =>
        Effect.sync(() => {
          if (!ok) process.exitCode = 1;
        }),
      ),
    ),
).pipe(Command.withDescription("Run CI's fast checks for this branch's changes."));

if (import.meta.main) {
  Command.run(checkChangedCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
