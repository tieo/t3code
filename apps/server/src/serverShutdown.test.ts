import { afterEach, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";

import * as Shutdown from "./serverShutdown.ts";

afterEach(() => Shutdown.resetServerShutdownForTests());

const levelsOf = (run: Effect.Effect<void>) =>
  Effect.gen(function* () {
    const levels: Array<string> = [];
    yield* run.pipe(
      Effect.provide(
        Logger.layer([Logger.make<unknown, void>(({ logLevel }) => void levels.push(logLevel))]),
      ),
    );
    return levels;
  });

it.effect("a failure while the server is stopping logs at info, otherwise at its level", () =>
  Effect.gen(function* () {
    const failure = Shutdown.logFailure("Warning")("claude query failed");
    expect(yield* levelsOf(failure)).toEqual(["Warn"]);
    expect(yield* levelsOf(Shutdown.logFailure("Error")("start failed"))).toEqual(["Error"]);
    process.emit("SIGTERM");
    yield* Effect.scoped(
      Shutdown.watchServerShutdown.pipe(Effect.andThen(Effect.sync(() => process.emit("SIGINT")))),
    );
    expect(yield* levelsOf(failure)).toEqual(["Info"]);
    expect(yield* levelsOf(Shutdown.logFailure("Error")("start failed"))).toEqual(["Info"]);
  }),
);
