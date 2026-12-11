import { it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect } from "vite-plus/test";

import { makeSnapshotWindowCache, snapshotWindowCacheKey } from "./ThreadSnapshotWindowCache.ts";

type Window = { readonly label: string };

const counter = () => {
  let builds = 0;
  return {
    builds: () => builds,
    build: () =>
      Effect.sync(() => {
        builds += 1;
        return { label: `build-${builds}` } satisfies Window;
      }),
  };
};

describe("ThreadSnapshotWindowCache", () => {
  it.effect(
    "reuses a window until its version moves, and builds a version-less one every time",
    () =>
      Effect.gen(function* () {
        const cache = makeSnapshotWindowCache<Window, never>({});
        const source = counter();
        const first = yield* cache.get("a", Effect.succeed("v5"), source.build());
        const second = yield* cache.get("a", Effect.succeed("v5"), source.build());
        expect(second).toBe(first);
        const afterEvent = yield* cache.get("a", Effect.succeed("v6"), source.build());
        expect(afterEvent.label).toBe("build-2");
        yield* cache.get("n", Effect.succeed(null), source.build());
        yield* cache.get("n", Effect.succeed(null), source.build());
        expect(source.builds()).toBe(4);
      }),
  );

  it.effect("shares one build between concurrent askers, even when the first one leaves", () =>
    Effect.gen(function* () {
      const cache = makeSnapshotWindowCache<Window, never>({});
      const release = yield* Deferred.make<void>();
      let builds = 0;
      const slow = Effect.gen(function* () {
        builds += 1;
        yield* Deferred.await(release);
        return { label: "slow" } satisfies Window;
      });
      const leaving = yield* Effect.forkChild(cache.get("a", Effect.succeed("v1"), slow));
      yield* Effect.yieldNow;
      const staying = yield* Effect.forkChild(cache.get("a", Effect.succeed("v1"), slow));
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(leaving);
      yield* Deferred.succeed(release, undefined);
      expect((yield* Fiber.join(staying)).label).toBe("slow");
      expect(builds).toBe(1);
    }),
  );

  it.effect("evicts the oldest entries beyond the entry and byte bounds, and skips oversized", () =>
    Effect.gen(function* () {
      const cache = makeSnapshotWindowCache<Window, never>({
        maxEntries: 2,
        maxBytes: 100,
        maxEntryBytes: 60,
        sizeOf: (value) => (value.label === "huge" ? 61 : 40),
      });
      const source = counter();
      yield* cache.get("a", Effect.succeed("v1"), source.build());
      yield* cache.get("b", Effect.succeed("v1"), source.build());
      yield* cache.get("c", Effect.succeed("v1"), source.build());
      expect(cache.stats()).toEqual({ entries: 2, bytes: 80 });
      yield* cache.get("a", Effect.succeed("v1"), source.build());
      expect(source.builds()).toBe(4);
      const huge = { label: "huge" } satisfies Window;
      yield* cache.get("h", Effect.succeed("v1"), Effect.succeed(huge));
      expect(cache.stats()).toEqual({ entries: 2, bytes: 80 });
    }),
  );

  it.effect("rebuilds a window older than the time limit and never stores a failure", () =>
    Effect.gen(function* () {
      const cache = makeSnapshotWindowCache<Window, string>({ ttlMs: 1000 });
      const source = counter();
      yield* cache.get("a", Effect.succeed("v1"), source.build());
      yield* TestClock.adjust(1001);
      yield* cache.get("a", Effect.succeed("v1"), source.build());
      expect(source.builds()).toBe(2);
      const failed = yield* cache
        .get("b", Effect.succeed("v1"), Effect.fail("boom"))
        .pipe(Effect.flip);
      expect(failed).toBe("boom");
      expect((yield* cache.get("b", Effect.succeed("v1"), source.build())).label).toBe("build-3");
    }),
  );

  it("keys every window option", () => {
    const base = { rowLimit: 75 };
    const keys = new Set([
      snapshotWindowCacheKey("t", base),
      snapshotWindowCacheKey("u", base),
      snapshotWindowCacheKey("t", { ...base, rowLimit: 1 }),
      snapshotWindowCacheKey("t", { ...base, userTurnLimit: 10 }),
      snapshotWindowCacheKey("t", { ...base, deferWork: true }),
      snapshotWindowCacheKey("t", { ...base, deferWork: "turn" }),
      snapshotWindowCacheKey("t", { ...base, pruneOffWindowMessages: true }),
      snapshotWindowCacheKey("t", { ...base, anchorItemId: "i" }),
      snapshotWindowCacheKey("t", { ...base, anchorThreadId: "x" }),
      snapshotWindowCacheKey("t", { ...base, requiredRunId: "r" }),
    ]);
    expect(keys.size).toBe(10);
  });
});
