import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

import { withholdServerNodeOptions } from "./serverCommand.ts";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const printNodeOptions = (options?: ChildProcess.CommandOptions) =>
  ChildProcess.make("sh", ["-c", 'printf %s "$NODE_OPTIONS"'], options);

describe("server process environment", () => {
  it.live("children the server starts do not inherit its NODE_OPTIONS", () =>
    Effect.gen(function* () {
      vi.stubEnv("NODE_OPTIONS", "--max-old-space-size=4096 --perf-basic-prof");
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

      yield* withholdServerNodeOptions;

      expect(yield* spawner.string(printNodeOptions())).toBe("");
      expect(
        yield* spawner.string(
          printNodeOptions({ env: { NODE_OPTIONS: "--max-old-space-size=192" }, extendEnv: true }),
        ),
      ).toBe("--max-old-space-size=192");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
