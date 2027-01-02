import { describe, expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import {
  deleteOnInterrupt,
  probeTimeoutScale,
  scaledTimeouts,
  sweepLeftovers,
} from "./probe.ts";

// state:svc.lifecycle=running,killed
const projectId = ProjectId.make("probe-project");
const threadId = ThreadId.make("5b72c88d-424b-4e05-b533-7690d1ba70ed");

const shellThread = (id: string, over: Record<string, unknown>) => ({
  id: ThreadId.make(id),
  projectId,
  creationSource: "server",
  title: "T3 Code probe 2027-01-02T00:25:36.921Z",
  ...over,
});

/** A server whose shell holds one old probe thread among rows the sweep must leave alone. */
const sweep = Effect.gen(function* () {
  yield* TestClock.setTime(Date.parse("2027-01-02T02:00:00Z"));
  const now = yield* DateTime.now;
  const old = DateTime.subtractDuration(now, "1 hour");
  const threads = [
    shellThread(threadId, { createdAt: old }),
    shellThread("young", { createdAt: DateTime.subtractDuration(now, "1 minute") }),
    shellThread("mention", { createdAt: old, title: "Why does T3 Code probe fail" }),
    shellThread("by-hand", { createdAt: old, creationSource: "web" }),
    shellThread("elsewhere", { createdAt: old, projectId: ProjectId.make("other-project") }),
  ];
  const deleted: Array<string> = [];
  const http = {
    orchestration: { shellSnapshot: () => Effect.succeed({ threads }) },
  } as never;
  const rpc = {
    "orchestration.dispatchCommand": (command: { threadId: string }) =>
      Effect.sync(() => {
        deleted.push(command.threadId);
        return { sequence: 1 };
      }),
  } as never;
  const removed = yield* sweepLeftovers(http, rpc, projectId);
  return { removed, deleted };
}).pipe(Effect.provide(SecureRandom.layerWebCrypto));

describe("probe thread cleanup", () => {
  it.effect("removes the old probe thread and nothing else in the shell", () =>
    Effect.gen(function* () {
      expect(yield* sweep).toEqual({ removed: 1, deleted: [threadId] });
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
