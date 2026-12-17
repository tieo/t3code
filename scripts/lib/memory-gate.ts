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

// The memory a check may still use, or undefined where the platform has no honest figure.
// T3_CHECK_AVAILABLE_MEMORY_GIB stands in for the host's figure, for tests.
export const availableMemory = Effect.fn("memoryGate.availableMemory")(function* (
  platform: NodeJS.Platform,
) {
  const override = yield* Config.option(Config.Number("T3_CHECK_AVAILABLE_MEMORY_GIB"));
  // Linux reports what the process may still use, its cgroup's limit included. macOS counts
  // its file cache as used, so it has no figure to hold a run against.
  return Option.isSome(override)
    ? override.value * GiB
    : platform === "linux"
      ? process.availableMemory()
      : undefined;
});

export const memoryGate = Effect.fn("memoryGate")(function* (input: {
  // The command a caller would run elsewhere, such as "vp run check:changed".
  readonly command: string;
  readonly needBytes: number;
  readonly platform: NodeJS.Platform;
  readonly ignoreReason: Option.Option<string>;
}) {
  const ci = Option.getOrElse(yield* Config.option(Config.String("CI")), () => "");
  if (ci !== "" && ci !== "false") return;
  const available = yield* availableMemory(input.platform);
  if (available === undefined || available >= input.needBytes) return;
  const need = Math.ceil(input.needBytes / GiB);
  const has = `${(available / GiB).toFixed(1)} GiB`;
  if (Option.isSome(input.ignoreReason)) {
    yield* Console.log(
      `${input.command}: needs about ${need} GiB, ${has} available; running anyway: ${input.ignoreReason.value}`,
    );
    return;
  }
  const elsewhere = (yield* onPath("heavy-queue"))
    ? ` (heavy-queue run --mem ${need} -- ${input.command})`
    : "";
  return yield* Effect.fail(
    `${input.command}: this run needs about ${need} GiB and this host has ${has} available. ` +
      `Run it on a host with room${elsewhere}, or pass --ignore-memory <reason>.`,
  );
});
