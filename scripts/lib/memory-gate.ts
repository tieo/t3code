// Holds a check back on a host without the memory it needs, where it would push the host's
// services into swap or get killed. CI runners are sized for their jobs and always run.
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

const GiB = 1024 ** 3;

const onPath = Effect.fn("memoryGate.onPath")(function* (name: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dirs = Option.getOrElse(yield* Config.option(Config.String("PATH")), () => "");
  for (const dir of dirs.split(path.sep === "\\" ? ";" : ":")) {
    if (dir && (yield* fs.exists(path.join(dir, name)).pipe(Effect.orElseSucceed(() => false)))) {
      return true;
    }
  }
  return false;
});

// The room left under every cgroup above this process. Node reads only the process's own
// cgroup, but a job queued into a shared slice (heavy-queue's batch slice) is killed at the
// slice's limit, which its sibling jobs fill too. A level without a limit, or one the
// process cannot read, constrains nothing.
export const ancestorCgroupRoom = Effect.fn("memoryGate.ancestorCgroupRoom")(function* (
  procCgroup = "/proc/self/cgroup",
  root = "/sys/fs/cgroup",
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const own = yield* fs.readFileString(procCgroup).pipe(Effect.orElseSucceed(() => ""));
  const unified = own.split("\n").find((line) => line.startsWith("0::"));
  if (unified === undefined) return Infinity;
  const read = (file: string) =>
    fs.readFileString(file).pipe(
      Effect.map((text) => Number(text.trim())),
      Effect.orElseSucceed(() => Number.NaN),
    );
  let room = Infinity;
  let dir = path.join(root, unified.slice(3).trim());
  while (dir.startsWith(`${root}/`)) {
    const current = yield* read(path.join(dir, "memory.current"));
    for (const limitFile of ["memory.max", "memory.high"]) {
      const limit = yield* read(path.join(dir, limitFile));
      if (Number.isFinite(limit) && Number.isFinite(current)) {
        room = Math.min(room, Math.max(0, limit - current));
      }
    }
    dir = path.dirname(dir);
  }
  return room;
});

// The memory a check may still use, or undefined where the platform has no honest figure.
// T3_CHECK_AVAILABLE_MEMORY_GIB stands in for the host's figure, for tests.
export const availableMemory = Effect.fn("memoryGate.availableMemory")(function* (
  platform: NodeJS.Platform,
) {
  const override = yield* Config.option(Config.Number("T3_CHECK_AVAILABLE_MEMORY_GIB"));
  if (Option.isSome(override)) return override.value * GiB;
  // macOS counts its file cache as used, so it has no figure to hold a run against.
  if (platform !== "linux") return undefined;
  return Math.min(process.availableMemory(), yield* ancestorCgroupRoom());
});

export const memoryGate = Effect.fn("memoryGate")(function* (input: {
  // The command a caller would run elsewhere, such as "vp run check:changed".
  readonly command: string;
  readonly needBytes: number;
  readonly platform: NodeJS.Platform;
  readonly ignoreReason: Option.Option<string>;
  // An interactive terminal means a person is present to own the override. Agent and
  // CI-less unattended runs have no TTY on stdin and must not wave themselves through;
  // admitted heavy-queue runs pass on their memory figure instead.
  readonly interactive?: boolean;
}) {
  const ci = Option.getOrElse(yield* Config.option(Config.String("CI")), () => "");
  if (ci !== "" && ci !== "false") return;
  const available = yield* availableMemory(input.platform);
  if (available === undefined || available >= input.needBytes) return;
  const need = Math.ceil(input.needBytes / GiB);
  const has = `${(available / GiB).toFixed(1)} GiB`;
  const elsewhere = (yield* onPath("heavy-queue"))
    ? ` (heavy-queue run --mem ${need} -- ${input.command})`
    : "";
  if (Option.isSome(input.ignoreReason)) {
    const interactive = input.interactive ?? process.stdin.isTTY === true;
    if (interactive) {
      yield* Console.log(
        `${input.command}: needs about ${need} GiB, ${has} available; running anyway: ${input.ignoreReason.value}`,
      );
      return;
    }
    return yield* Effect.fail(
      `${input.command}: this run needs about ${need} GiB and this host has ${has} available. ` +
        `--ignore-memory is honored only from an interactive terminal; ` +
        `run it on a host with room${elsewhere}, or through an admitted heavy-queue run.`,
    );
  }
  return yield* Effect.fail(
    `${input.command}: this run needs about ${need} GiB and this host has ${has} available. ` +
      `Run it on a host with room${elsewhere}, or pass --ignore-memory <reason> from an interactive terminal.`,
  );
});
