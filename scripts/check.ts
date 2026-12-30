#!/usr/bin/env node
// `vp run check [paths...]`: the marketing site's Astro check, then format, lint, type errors
// and the Effect rules in one pass, held back where the host lacks the memory they need.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { vitePlusCommand } from "./check-changed-command.ts";
import { readWorkspace } from "../.github/scripts/ci-changes.cjs";
import {
  checkKinds,
  makeMemoryMonitor,
  memoryNeed,
  readPeaks,
  recordPeaks,
} from "./check-changed.ts";
import { memoryGate } from "./lib/memory-gate.ts";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const vp = Effect.fn("check.vp")(function* (
  args: ReadonlyArray<string>,
  track: (pid: number) => void,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const [command, commandArgs] = vitePlusCommand(args, yield* HostProcess.Platform);
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make(command, commandArgs, { stdout: "inherit", stderr: "inherit" }),
      );
      track(child.pid);
      return { code: Number(yield* child.exitCode), pid: child.pid };
    }),
  );
});

export const check = Effect.fn("check")(function* (input: {
  readonly paths: ReadonlyArray<string>;
  readonly ignoreMemory: Option.Option<string>;
}) {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const root = yield* path.fromFileUrl(new URL("..", import.meta.url));
  // Peaks are kept with check:changed's, per package the paths fall in; a run without
  // paths reads the whole workspace.
  const kinds =
    input.paths.length === 0
      ? ["check (workspace)"]
      : checkKinds(
          readWorkspace(),
          input.paths.map((file) =>
            path.relative(root, path.resolve(file)).replaceAll("\\", "/").replace(/\/$/, ""),
          ),
        );
  const peaks = yield* readPeaks();
  yield* memoryGate({
    command: "vp run check",
    needBytes: memoryNeed([{ memoryKinds: kinds }], peaks, 1),
    platform,
    ignoreReason: input.ignoreMemory,
  });
  const memory = yield* makeMemoryMonitor(platform);
  const astro = yield* vp(["run", "--filter", "@t3tools/marketing", "typecheck"], memory.track);
  if (astro.code !== 0) return astro.code;
  // Only the Effect build of Oxlint knows the Effect rules.
  const lint = yield* vp(["exec", "effect-tsgo", "vp", "check", ...input.paths], memory.track);
  const peak = Math.max(memory.peakOf(astro.pid) ?? 0, memory.peakOf(lint.pid) ?? 0);
  if (lint.code === 0 && peak > 0) {
    yield* recordPeaks(
      peaks,
      kinds.map((kind) => ({ kind, bytes: peak })),
    );
    yield* Console.log(`vp run check: peak memory ${(peak / 1024 ** 3).toFixed(1)} GiB`);
  }
  return lint.code;
});

export const checkCommand = Command.make(
  "check",
  {
    paths: Argument.String("paths").pipe(
      Argument.withDescription("Files or folders to check; the whole workspace without any."),
      Argument.variadic(),
    ),
    ignoreMemory: Flag.String("ignore-memory").pipe(
      Flag.withDescription(
        "Run even where less memory is available than the check needs; give the reason. Honored only from an interactive terminal.",
      ),
      Flag.optional,
    ),
  },
  (input) =>
    check(input).pipe(
      Effect.scoped,
      Effect.catch((message) => Console.error(String(message)).pipe(Effect.as(1))),
      Effect.flatMap((code) =>
        Effect.sync(() => {
          process.exitCode = code;
        }),
      ),
    ),
).pipe(Command.withDescription("Format, lint and type check the workspace or the given paths."));

if (import.meta.main) {
  Command.run(checkCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
