import { describe, expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import {
  deleteOnInterrupt,
  probeTimeoutScale,
  scaledTimeouts,
  sweepLeftovers,
} from "./probe.ts";

// state:svc.lifecycle=running,killed
const projectId = ProjectId.make("probe-project");
const threadId = ThreadId.make("5b72c88d-424b-4e05-b533-7690d1ba70ed");

/** A server that answers searches through the real handler, holding one old probe thread. */
const serverWithLeftover = (createdAt: DateTime.Utc, deleted: Array<string>) =>
  ({
    "orchestration.searchThreads": (request: Record<string, unknown>) =>
      ThreadSearch.searchThreadsWithOlderSettledRows({
        request: request as never,
        search: () =>
          Effect.succeed({
            matches: [
              { threadId, projectId, title: "T3 Code probe 2027-01-02T00:25:36.921Z", source: "title" },
            ],
          } as never),
        searchOlderSettled: () => Effect.succeed([]),
        sql: undefined as never,
        readThreads: () => Effect.die("not read"),
        latestSequence: Effect.succeed(0),
      }),
    "orchestration.getThreadProjection": () => Effect.succeed({ thread: { createdAt } }),
    "orchestration.dispatchCommand": (command: { threadId: string }) =>
      Effect.sync(() => {
        deleted.push(command.threadId);
        return { sequence: 1 };
      }),
  }) as never;

const sweepAfter = (age: "1 hour" | "1 minute") =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2027-01-02T02:00:00Z"));
    const deleted: Array<string> = [];
    const createdAt = DateTime.subtractDuration(yield* DateTime.now, age);
    const removed = yield* sweepLeftovers(serverWithLeftover(createdAt, deleted), projectId);
    return { removed, deleted };
  }).pipe(Effect.provide(SecureRandom.layerWebCrypto));

describe("probe thread cleanup", () => {
  it.effect("removes an old leftover that the server only returns with message matches", () =>
    Effect.gen(function* () {
      expect(yield* sweepAfter("1 hour")).toEqual({ removed: 1, deleted: [threadId] });
    }),
  );

  it.effect("leaves a young probe thread that another probe may own", () =>
    Effect.gen(function* () {
      expect(yield* sweepAfter("1 minute")).toEqual({ removed: 0, deleted: [] });
    }),
  );

  it.effect("deletes its thread when the deploy guard ends a slower probe", () =>
    Effect.gen(function* () {
      const waiting = yield* Deferred.make<void>();
      let removals = 0;
      const probe = yield* Deferred.succeed(waiting, undefined).pipe(
        Effect.andThen(Effect.never),
        deleteOnInterrupt(Effect.sync(() => void (removals += 1))),
        Effect.forkChild,
      );
      yield* Deferred.await(waiting);
      yield* Fiber.interrupt(probe);
      expect(removals).toBe(1);
    }),
  );

  it.effect("deletes nothing extra when the probe ends on its own", () =>
    Effect.gen(function* () {
      let removals = 0;
      yield* Effect.void.pipe(deleteOnInterrupt(Effect.sync(() => void (removals += 1))));
      expect(removals).toBe(0);
    }),
  );
});

describe("probeTimeoutScale", () => {
  it("is idle at or below one load per core", () => {
    expect(probeTimeoutScale(0)).toBe(1);
    expect(probeTimeoutScale(0.5)).toBe(1);
    expect(probeTimeoutScale(1)).toBe(1);
  });

  it("follows load per core and caps at fourfold", () => {
    expect(probeTimeoutScale(2.5)).toBe(2.5);
    expect(probeTimeoutScale(4)).toBe(4);
    expect(probeTimeoutScale(9)).toBe(4);
  });
});

describe("scaledTimeouts", () => {
  it("keeps the idle bounds when the host is quiet", () => {
    const timeouts = scaledTimeouts(0.5);
    expect(Duration.toMillis(timeouts.connect)).toBe(10_000);
    expect(Duration.toMillis(timeouts["turn start"])).toBe(30_000);
    expect(Duration.toMillis(timeouts.reply)).toBe(60_000);
  });

  it("stretches every step by the load scale", () => {
    const timeouts = scaledTimeouts(4);
    expect(Duration.toMillis(timeouts.connect)).toBe(40_000);
    expect(Duration.toMillis(timeouts["turn start"])).toBe(120_000);
    expect(Duration.toMillis(timeouts.reply)).toBe(240_000);
  });

  it("never stretches past the fourfold cap", () => {
    const timeouts = scaledTimeouts(12);
    expect(Duration.toMillis(timeouts["turn start"])).toBe(120_000);
    expect(Duration.toMillis(timeouts.reply)).toBe(240_000);
    expect(Duration.toMillis(timeouts.cleanup)).toBe(60_000);
  });
});
