// provider-specific: the Muse memory path below is the only Muse-specific code; other providers resolve through provider-core
import * as NodeOS from "node:os";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import type {
  NativeInstructionSources,
  UserInstructionFile,
} from "@t3tools/provider-core/server/userInstructions";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as PlatformError from "effect/PlatformError";
import * as Path from "effect/Path";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";

/** A listed file the session could not read; shown to the user in the thread. */
export interface UserInstructionProblem {
  readonly path: string;
  readonly reason: string;
}

export interface LoadedUserInstructions {
  readonly files: ReadonlyArray<UserInstructionFile>;
  /** Listed files left out because the provider already reads them. */
  readonly loadedNatively: ReadonlyArray<string>;
  readonly problems: ReadonlyArray<UserInstructionProblem>;
}

// Claude Code stops following imports five levels deep.
const MAX_IMPORT_DEPTH = 5;
const FENCE = /^\s*(```|~~~)/;
const IMPORT = /(?:^|\s)@([^\s`]+)/g;

/** `@path` imports in a Claude Code memory file, outside code blocks and code spans. */
export function claudeMemoryImports(text: string): Array<string> {
  const imports: Array<string> = [];
  let inFence = false;
  for (const line of text.split("\n")) {
    if (FENCE.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    for (const match of line.replaceAll(/`[^`]*`/g, " ").matchAll(IMPORT)) {
      imports.push(match[1]!);
    }
  }
  return imports;
}

const describeError = (error: PlatformError.PlatformError) => {
  const reason = error.reason;
  if (reason._tag === "NotFound") return "not found";
  if (reason._tag === "PermissionDenied") return "permission denied";
  return reason.message;
};

const projectDirectories = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  cwd: string,
  search: NonNullable<NativeInstructionSources["projectSearch"]>,
) {
  const directories: Array<string> = [];
  let directory = path.resolve(cwd);
  const stopAtGitRoot = search === "git-root";
  while (true) {
    directories.push(directory);
    if (search === "cwd") return directories;
    if (stopAtGitRoot) {
      const isGitRoot = yield* fileSystem
        .exists(path.join(directory, ".git"))
        .pipe(Effect.orElseSucceed(() => false));
      if (isGitRoot) return directories;
    }
    const parent = path.dirname(directory);
    // Without a Git root, Codex reads only the working directory.
    if (parent === directory) return stopAtGitRoot ? directories.slice(0, 1) : directories;
    directory = parent;
  }
});

const frontMatter = (text: string) => /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";

/** Real paths of every instruction file the provider reads by itself in this session. */
const nativeInstructionFiles = Effect.fn("UserInstructionFiles.nativeInstructionFiles")(function* (
  native: NativeInstructionSources,
  home: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // `~` means the seat user's home, not necessarily this server process's (a system server
  // runs as root while sessions run as the user); derive it from the cwd when it is in a home.
  const effectiveHome =
    native.cwd === null
      ? home
      : (/^(\/home\/[^/]+|\/Users\/[^/]+)(?:\/|$)/.exec(native.cwd)?.[1] ?? home);
  const expand = (file: string): string => expandHomePath(file, effectiveHome);
  const choices: Array<ReadonlyArray<string>> = native.globalFiles.map((choice) =>
    (typeof choice === "string" ? [choice] : choice).map(expand),
  );
  if (native.cwd !== null && native.projectFileNames.length > 0) {
    const directories = yield* projectDirectories(
      fileSystem,
      path,
      native.cwd,
      native.projectSearch ?? "filesystem-root",
    );
    for (const directory of directories) {
      for (const choice of native.projectFileNames) {
        choices.push(
          (typeof choice === "string" ? [choice] : choice).map((name) =>
            path.join(directory, name),
          ),
        );
      }
    }
    const whenAbsent = native.projectFileNamesWhenAbsent;
    if (whenAbsent !== undefined) {
      let suppressed = false;
      for (const directory of directories) {
        for (const name of whenAbsent.absentOf) {
          if (
            yield* fileSystem
              .exists(path.join(directory, name))
              .pipe(Effect.orElseSucceed(() => false))
          ) {
            suppressed = true;
            break;
          }
        }
        if (suppressed) break;
      }
      if (!suppressed) {
        for (const directory of directories) {
          for (const choice of whenAbsent.names) {
            choices.push(
              (typeof choice === "string" ? [choice] : choice).map((name) =>
                path.join(directory, name),
              ),
            );
          }
        }
      }
    }
  }
  if (native.cwd !== null && native.autoMemoryFiles !== undefined) {
    const encodedCwd = native.cwd.replaceAll("/", "-");
    for (const file of native.autoMemoryFiles) {
      let expanded = file
        .replaceAll("{encodedCwd}", encodedCwd)
        .replaceAll("{encodedCwdNoDash}", encodedCwd.replace(/^-/, ""))
        .replaceAll("{fnvCwd}", fnv1a64(native.cwd));
      if (expanded.includes("{canonicalMemory}")) {
        expanded = expanded.replaceAll(
          "{canonicalMemory}",
          canonicalMemoryFile(effectiveHome, yield* repoRootOf(native.cwd)),
        );
      }
      choices.push([expand(expanded)]);
    }
  }
  const candidates: Array<string> = [];
  for (const choice of choices) {
    for (const file of choice) {
      if (yield* fileSystem.exists(file).pipe(Effect.orElseSucceed(() => false))) {
        candidates.push(file);
        break;
      }
    }
  }
  if (native.ruleDirectories !== undefined) {
    const rules = native.ruleDirectories;
    const directories = [
      ...rules.global.map((directory) => expand(directory)),
      ...(native.cwd === null
        ? []
        : rules.project.map((directory) => path.resolve(native.cwd!, directory))),
    ];
    for (const directory of directories) {
      const entries = yield* fileSystem
        .readDirectory(directory, { recursive: true })
        .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
      for (const entry of entries) {
        if (!entry.endsWith(".md")) continue;
        const file = path.join(directory, entry);
        const text = yield* fileSystem
          .readFileString(file)
          .pipe(Effect.orElseSucceed(() => undefined));
        if (text === undefined || rules.conditional.test(frontMatter(text))) continue;
        candidates.push(file);
      }
    }
  }
  const loaded = new Set<string>();
  const visit = Effect.fnUntraced(function* (
    file: string,
    depth: number,
  ): Effect.fn.Return<void, never, never> {
    const real = yield* fileSystem.realPath(file).pipe(Effect.orElseSucceed(() => undefined));
    if (real === undefined || loaded.has(real)) return;
    loaded.add(real);
    if (native.followsImports !== true || depth >= MAX_IMPORT_DEPTH) return;
    const text = yield* fileSystem.readFileString(real).pipe(Effect.orElseSucceed(() => undefined));
    if (text === undefined) return;
    for (const imported of claudeMemoryImports(text)) {
      // Relative imports resolve from the file's own folder, a symlink's included.
      yield* visit(path.resolve(path.dirname(file), expandHomePath(imported, home)), depth + 1);
    }
  });
  for (const candidate of candidates) yield* visit(candidate, 0);
  return loaded;
});

const fnv1a64 = (value: string): string => {
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(value)) {
    hash ^= BigInt(byte);
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, "0");
};

/** The git repo's main checkout directory for a cwd inside it (worktrees resolve to the main path). */
const repoRootOf = Effect.fnUntraced(function* (cwd: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let directory = path.resolve(cwd);
  while (true) {
    const gitPath = path.join(directory, ".git");
    const info = yield* fileSystem.stat(gitPath).pipe(Effect.option);
    if (Option.isSome(info)) {
      if (info.value.type === "Directory") return directory;
      const text = yield* fileSystem.readFileString(gitPath).pipe(Effect.orElseSucceed(() => ""));
      const gitDir = /^gitdir:\s*(.+)$/m.exec(text)?.[1];
      return gitDir === undefined
        ? directory
        : path.dirname(path.dirname(path.dirname(path.resolve(directory, gitDir))));
    }
    const parent = path.dirname(directory);
    if (parent === directory) return path.resolve(cwd);
    directory = parent;
  }
});

/** The shared canonical per-project memory file every provider session gets (see delivery below). */
const canonicalMemoryFile = (home: string, repoRoot: string): string =>
  `${home}/.local/share/muse/memory/projects/${repoRoot.replaceAll("/", "-").replace(/^-/, "")}-${fnv1a64(repoRoot)}/MEMORY.md`;

/** Mirrors Claude auto-memory loading: first 200 lines, at most 25KiB. */
const capMemoryText = (text: string): string => {
  const lines = text.split("\n").slice(0, 200).join("\n");
  const encoded = new TextEncoder().encode(lines);
  return encoded.byteLength <= 25_600
    ? lines
    : new TextDecoder().decode(encoded.subarray(0, 25_600));
};

/**
 * Reads the files in `agentInstructionFiles` for one provider session, leaving out the ones the
 * provider reads by itself. A file is read fresh every time, so an edit reaches the next session.
 */
export const loadUserInstructionFiles = Effect.fn("UserInstructionFiles.load")(function* (
  paths: ReadonlyArray<string>,
  native: NativeInstructionSources,
  home: string = NodeOS.homedir(),
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const pathApi = yield* Path.Path;
  const nativeFiles = yield* nativeInstructionFiles(native, home);
  const blocked = native.deliveryBlocked;
  const files: Array<UserInstructionFile> = [];
  const loadedNatively: Array<string> = [];
  const problems: Array<UserInstructionProblem> = [];
  const seen = new Set<string>();
  for (const path of paths) {
    const expanded = expandHomePath(path, home);
    if (!pathApi.isAbsolute(expanded)) {
      problems.push({ path, reason: "not an absolute path" });
      continue;
    }
    const real = yield* fileSystem.realPath(expanded).pipe(
      Effect.map((value) => ({ value })),
      Effect.catch((error) => Effect.succeed({ error: describeError(error) })),
    );
    if ("error" in real) {
      problems.push({ path, reason: real.error });
      continue;
    }
    if (seen.has(real.value)) continue;
    seen.add(real.value);
    if (nativeFiles.has(real.value)) {
      loadedNatively.push(path);
      continue;
    }
    const text = yield* fileSystem.readFileString(real.value).pipe(
      Effect.map((value) => ({ value })),
      Effect.catch((error) => Effect.succeed({ error: describeError(error) })),
    );
    if ("error" in text) {
      problems.push({ path, reason: text.error });
      continue;
    }
    if (text.value.trim() === "") continue;
    if (blocked !== undefined) problems.push({ path, reason: blocked });
    else files.push({ path, text: text.value });
  }
  // The shared canonical memory for this repo: one store every provider reads, in whatever
  // native shape it has. Left out when this provider already loads that file itself.
  if (native.cwd !== null) {
    const repoRoot = yield* repoRootOf(native.cwd);
    const userHome = /^(\/home\/[^/]+|\/Users\/[^/]+)(?:\/|$)/.exec(repoRoot)?.[1] ?? home;
    const canonical = canonicalMemoryFile(userHome, repoRoot);
    const real = yield* fileSystem.realPath(canonical).pipe(
      Effect.asSome,
      Effect.orElseSucceed(() => Option.none<string>()),
    );
    if (Option.isSome(real) && !seen.has(real.value) && !nativeFiles.has(real.value)) {
      seen.add(real.value);
      const text = yield* fileSystem.readFileString(real.value).pipe(
        Effect.asSome,
        Effect.orElseSucceed(() => Option.none<string>()),
      );
      if (Option.isSome(text) && text.value.trim() !== "") {
        if (blocked !== undefined) problems.push({ path: canonical, reason: blocked });
        else files.push({ path: canonical, text: capMemoryText(text.value) });
      }
    }
  }
  return { files, loadedNatively, problems } satisfies LoadedUserInstructions;
});

/** Shows the thread's running turn which listed instruction files its agent did not get. */
export const announceUserInstructionProblems = Effect.fn("UserInstructionFiles.announceProblems")(
  function* (
    services: {
      readonly projections: ProjectionStore.ProjectionStoreV2["Service"];
      readonly eventSink: EventSink.EventSinkV2["Service"];
      readonly ids: IdAllocator.IdAllocatorV2["Service"];
    },
    threadId: ThreadId,
    problems: ReadonlyArray<UserInstructionProblem>,
  ) {
    const records = yield* services.projections.getThreadRecords(threadId, ["runs"]);
    // Most providers read the files while their session opens, before the run reports running.
    const run = records.runs.findLast(
      (candidate) =>
        candidate.status === "preparing" ||
        candidate.status === "queued" ||
        candidate.status === "starting" ||
        candidate.status === "running" ||
        candidate.status === "waiting",
    );
    if (run === undefined) {
      return yield* Effect.logWarning("user-instruction-files.unread-without-run", {
        threadId,
        problems,
      });
    }
    const now = yield* DateTime.now;
    const signal = "user-instruction-files";
    const commandId = CommandId.make(`command:${signal}:${run.id}`);
    yield* services.eventSink.write({
      events: [
        {
          id: yield* services.ids.allocate.event({ threadId, commandId }),
          type: "turn-item.updated",
          threadId,
          runId: run.id,
          ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: {
            id: services.ids.derive.runSignalTurnItem({ runId: run.id, signal }),
            threadId,
            runId: run.id,
            nodeId: run.rootNodeId,
            providerThreadId: run.providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            // EventSink allocates the real position.
            ordinal: 0,
            status: "completed",
            title:
              problems.length === 1
                ? "An instruction file was not added"
                : `${problems.length} instruction files were not added`,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "system_notice",
            level: "warning",
            message: problems.map((problem) => `${problem.path}: ${problem.reason}`).join("\n"),
          },
        },
      ],
    });
  },
  (effect, _services, threadId: ThreadId) =>
    effect.pipe(
      Effect.catch((cause) =>
        Effect.logWarning("user-instruction-files.notice-failed", { threadId, cause }),
      ),
    ),
);
