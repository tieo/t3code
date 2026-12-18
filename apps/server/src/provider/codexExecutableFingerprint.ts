import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { localBinaryFingerprint } from "./localBinaryProbe.ts";

/**
 * Identifies the program a spawn of `command` would start now: its resolved real path, size,
 * modification time and inode. It changes when an update swaps the file or repoints a link such
 * as a Nix profile entry. Null when the program cannot be found or read, which says nothing
 * about whether it changed.
 */
export const codexExecutableFingerprint = Effect.fn("codexExecutableFingerprint")(
  function* (command: string, env: NodeJS.ProcessEnv) {
    const fs = yield* FileSystem.FileSystem;
    const executablePath = yield* resolveCommandPath(command, { env });
    if (executablePath === null) return null;
    const realExecutablePath = yield* fs.realPath(executablePath);
    const info = yield* fs.stat(realExecutablePath);
    return localBinaryFingerprint({ realExecutablePath, info });
  },
  Effect.orElseSucceed(() => null),
);
