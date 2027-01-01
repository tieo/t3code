import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { describe } from "vite-plus/test";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as SeatUsageReadings from "./SeatUsageReadings.ts";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { limitedSendSelection } from "@t3tools/shared/usageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";

const nowMs = Date.parse("2026-12-09T06:00:00.000Z");
const resetsAt = "2026-12-14T00:34:56.000Z";

const seat = (usageLimits: ServerProvider["usageLimits"]) =>
  ({
    instanceId: ProviderInstanceId.make("antigravity"),
    displayName: "Antigravity",
    usageLimits,
  }) as ServerProvider;

const spentWindow = {
  id: "gemini-weekly",
  kind: "weekly" as const,
  label: "Gemini Models · Weekly",
  usedPercent: 100,
  resetsAt,
};

const readings = (overrides: Partial<NonNullable<ServerProvider["usageLimits"]>> = {}) => ({
  checkedAt: "2026-12-09T05:55:00.000Z",
  windows: [spentWindow],
  ...overrides,
});

describe("seatLimitReading", () => {
  it("proves a model spent from fresh readings with a reset ahead", () => {
    assert.deepEqual(SeatUsageReadings.seatLimitReading(seat(readings()), "gemini", nowMs), {
      _tag: "spent",
      resetAt: resetsAt,
      seatName: "Antigravity",
    });
  });

  // Review, 9 Dec: stale bars, a full window without a reset and a $0 cap after a raise all
  // read as spent and failed runs on a seat with room.
  it.each([
    ["readings older than 15 minutes", readings({ checkedAt: "2026-12-09T05:40:00.000Z" })],
  ])("asks again for %s", (_, limits) => {
    assert.deepEqual(SeatUsageReadings.seatLimitReading(seat(limits), "gemini", nowMs), {
      _tag: "stale",
    });
  });

  it.each([
    [
      "a full window without a reset",
      readings({ windows: [{ ...spentWindow, resetsAt: undefined }] }),
    ],
    ["a $0 spend cap", readings({ windows: [], zeroSpendCap: true })],
    ["a failed probe", readings({ unavailable: { reason: "probeFailed" } })],
    [
      "a reset already passed",
      readings({ windows: [{ ...spentWindow, resetsAt: "2026-12-09T05:59:00.000Z" }] }),
    ],
    [
      "a window for other models",
      readings({ windows: [{ ...spentWindow, modelIds: ["claude"] }] }),
    ],
  ])("cannot prove %s spent", (_, limits) => {
    assert.isUndefined(SeatUsageReadings.seatLimitReading(seat(limits), "gemini", nowMs));
  });
});

describe("seatLimitReading on Antigravity's separate buckets", () => {
  // `t3 providers --json` on 10 Dec: a delegated Claude task failed on "Gemini Models · Weekly"
  // while "Claude and GPT models · Weekly" had room; Antigravity was never asked.
  const live = {
    instanceId: ProviderInstanceId.make("antigravity"),
    driver: "antigravity",
    displayName: "Antigravity",
    models: [
      { slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null },
      { slug: "claude-opus-5-5", name: "Claude Opus 5.5", isCustom: false, capabilities: null },
    ],
    usageLimits: {
      checkedAt: "2026-12-09T05:55:00.000Z",
      windows: [
        { id: "3p-5h", kind: "session", label: "Claude and GPT models · 5-hour", usedPercent: 0 },
        { id: "gemini-5h", kind: "session", label: "Gemini Models · 5-hour", usedPercent: 0 },
        {
          id: "3p-weekly",
          kind: "weekly",
          label: "Claude and GPT models · Weekly",
          usedPercent: 78.52421551942825,
          resetsAt: "2026-12-15T16:26:41.000Z",
        },
        spentWindow,
      ],
    },
  } as unknown as ServerProvider;

  it("holds only Gemini models spent on the Gemini weekly limit", () => {
    assert.isUndefined(SeatUsageReadings.seatLimitReading(live, "claude-opus-5-5", nowMs));
    assert.deepEqual(SeatUsageReadings.seatLimitReading(live, "gemini-4-neon", nowMs), {
      _tag: "spent",
      resetAt: resetsAt,
      seatName: "Antigravity",
    });
  });

  it.effect("separates Antigravity quota buckets in sharesQuota", () =>
    Effect.gen(function* () {
      const readingsService = yield* SeatUsageReadings.SeatUsageReadings;
      const agy = ProviderInstanceId.make("antigravity");
      assert.isFalse(yield* readingsService.sharesQuota(agy, "claude-opus-5-5", "gemini-4-neon"));
      assert.isTrue(
        yield* readingsService.sharesQuota(agy, "claude-opus-5-5", "claude-sonnet-5-5"),
      );
      assert.isTrue(yield* readingsService.sharesQuota(agy, "gemini-4-neon", "gemini-4-carbon"));
    }).pipe(
      Effect.provide(
        SeatUsageReadings.layer.pipe(
          Layer.provide(
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([live]),
            }),
          ),
        ),
      ),
    ),
  );
});

describe("SeatUsageReadings.spentUntil", () => {
  const withProviders = (answers: Array<ServerProvider>, refreshed: Array<string>) =>
    SeatUsageReadings.layer.pipe(
      Layer.provide(
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.sync(() => [answers[0]!]),
          refreshUsageLimits: (instanceId) =>
            Effect.sync(() => {
              refreshed.push(instanceId ?? "all");
              answers.shift();
            }),
        }),
      ),
    );

  it.effect.each([
    ["still spent", readings({ checkedAt: "2026-12-09T06:00:00.000Z" }), true],
    [
      "reset by a redeemed credit",
      readings({
        checkedAt: "2026-12-09T06:00:00.000Z",
        windows: [{ ...spentWindow, usedPercent: 40 }],
      }),
      false,
    ],
  ] as const)("reads stale readings again before trusting them: %s", ([, fresh, spent]) => {
    const refreshed: Array<string> = [];
    return Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const readingsService = yield* SeatUsageReadings.SeatUsageReadings;
      const limit = yield* readingsService.spentUntil(
        ProviderInstanceId.make("antigravity"),
        "gemini",
      );
      assert.deepEqual(refreshed, ["antigravity"]);
      assert.deepEqual(limit, spent ? { resetAt: resetsAt, seatName: "Antigravity" } : undefined);
    }).pipe(
      Effect.provide(
        withProviders(
          [seat(readings({ checkedAt: "2026-12-09T05:00:00.000Z" })), seat(fresh)],
          refreshed,
        ),
      ),
    );
  });

  // Review, 9 Dec: concurrent starts each read the seat again, and a failed read cost every
  // automatic start its 20 s timeout.
  it.effect(
    "shares one read between concurrent starts and backs off after a read that failed",
    () => {
      const refreshed: Array<string> = [];
      const stale = seat(readings({ checkedAt: "2026-12-09T05:00:00.000Z" }));
      return Effect.gen(function* () {
        yield* TestClock.setTime(nowMs);
        const readingsService = yield* SeatUsageReadings.SeatUsageReadings;
        const instanceId = ProviderInstanceId.make("antigravity");
        const results = yield* Effect.all(
          [
            readingsService.spentUntil(instanceId, "gemini"),
            readingsService.spentUntil(instanceId, "gemini"),
          ],
          { concurrency: "unbounded" },
        );
        assert.deepEqual(results, [undefined, undefined]);
        assert.deepEqual(refreshed, ["antigravity"]);
        yield* readingsService.spentUntil(instanceId, "gemini");
        assert.deepEqual(refreshed, ["antigravity"]);
        yield* TestClock.adjust("6 minutes");
        yield* readingsService.spentUntil(instanceId, "gemini");
        assert.deepEqual(refreshed, ["antigravity", "antigravity"]);
      }).pipe(
        Effect.provide(
          SeatUsageReadings.layer.pipe(
            Layer.provide(
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([stale]),
                // A read that fails leaves the old readings in place.
                refreshUsageLimits: (instanceId) =>
                  Effect.sync(() => void refreshed.push(instanceId ?? "all")).pipe(
                    Effect.andThen(Effect.yieldNow),
                  ),
              }),
            ),
          ),
        ),
      );
    },
  );
});

describe("SeatUsageReadings.supersedes", () => {
  // Review, 1 Jan: the dispatch gate asked only cached readings whether a recorded limit
  // was overtaken. A 74-minute-old room snapshot kept the recorded reset holding, and only
  // a forced refresh showed the room the next send used.
  const instanceId = ProviderInstanceId.make("codex");
  const driver = ProviderDriverKind.make("codex");
  const model = "gpt-6.3-astra";
  const dispatchAt = Date.parse("2026-12-30T13:27:59.308Z");
  const limit = {
    instanceId,
    model,
    failedAt: "2026-12-30T12:00:00.000Z",
    resetAt: "2027-01-04T00:33:00.000Z",
  };
  const meter = {
    id: "weekly",
    kind: "weekly" as const,
    label: "Weekly",
    modelIds: [model],
    resetsAt: "2027-01-06T02:57:46.000Z",
  };
  const providerWith = (checkedAt: string, usedPercent: number) =>
    ({
      ...seat(readings({ checkedAt, windows: [{ ...meter, usedPercent }] })),
      instanceId,
      driver,
      status: "ready",
      availability: "available",
      enabled: true,
      installed: true,
      auth: { status: "authenticated" },
      models: [],
    }) as ServerProvider;
  const staleRoom = providerWith("2026-12-30T12:50:37.000Z", 30);
  const freshAt = "2026-12-30T13:27:59.308Z";

  const withQueue = (answers: Array<ServerProvider>, refreshed: Array<string>) =>
    SeatUsageReadings.layer.pipe(
      Layer.provide(
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.sync(() => [answers[0]!]),
          refreshUsageLimits: (id) =>
            Effect.sync(() => {
              refreshed.push(id ?? "all");
              answers.shift();
            }),
        }),
      ),
    );

  it.effect.each([
    ["room after a refresh of stale readings", providerWith(freshAt, 31), true, 1],
    ["still full after a refresh of stale readings", providerWith(freshAt, 100), false, 1],
    ["fresh room readings need no refresh", providerWith(freshAt, 30), true, 0],
  ] as const)(
    "reads stale readings again before trusting them: %s",
    ([, fresh, expected, expectedRefreshes]) => {
      const refreshed: Array<string> = [];
      const answers = expectedRefreshes === 0 ? [fresh] : [staleRoom, fresh];
      return Effect.gen(function* () {
        yield* TestClock.setTime(dispatchAt);
        const readingsService = yield* SeatUsageReadings.SeatUsageReadings;
        const first = yield* readingsService.supersedes(limit);
        assert.strictEqual(first, expected);
        assert.strictEqual(refreshed.length, expectedRefreshes);
        if (expectedRefreshes === 1) {
          // A second ask on the refreshed readings releases again without reading again.
          const second = yield* readingsService.supersedes(limit);
          assert.strictEqual(second, expected);
          assert.strictEqual(refreshed.length, 1);
        }
      }).pipe(Effect.provide(withQueue(answers, refreshed)));
    },
  );

  it.effect("stays held when a refresh brings no newer reading, and backs off", () => {
    const refreshed: Array<string> = [];
    return Effect.gen(function* () {
      yield* TestClock.setTime(dispatchAt);
      const readingsService = yield* SeatUsageReadings.SeatUsageReadings;
      assert.isFalse(yield* readingsService.supersedes(limit));
      assert.deepEqual(refreshed, [instanceId]);
      assert.isFalse(yield* readingsService.supersedes(limit));
      assert.deepEqual(refreshed, [instanceId]);
      yield* TestClock.adjust("6 minutes");
      assert.isFalse(yield* readingsService.supersedes(limit));
      assert.deepEqual(refreshed, [instanceId, instanceId]);
    }).pipe(
      Effect.provide(
        SeatUsageReadings.layer.pipe(
          Layer.provide(
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([staleRoom]),
              refreshUsageLimits: (id) =>
                Effect.sync(() => void refreshed.push(id ?? "all")).pipe(
                  Effect.andThen(Effect.yieldNow),
                ),
            }),
          ),
        ),
      ),
    );
  });
});

describe("dispatch with a recorded model limit", () => {
  // state:svc.time=stale,fresh
  const instanceId = ProviderInstanceId.make("codex");
  const driver = ProviderDriverKind.make("codex");
  const current = {
    instanceId,
    model: "gpt-6.3-astra",
    options: [{ id: "reasoningEffort", value: "medium" }],
  };
  const fallback = { instanceId, model: "gpt-6.2-sol" };
  const dispatchAt = Date.parse("2026-12-30T13:27:59.308Z");
  const limit = {
    instanceId,
    model: current.model,
    failedAt: "2026-12-28T22:20:20.000Z",
    resetAt: "2027-01-04T00:33:00.000Z",
  };
  const meter = {
    id: "weekly",
    kind: "weekly" as const,
    label: "Weekly",
    modelIds: [current.model],
    resetsAt: "2027-01-06T02:57:46.000Z",
  };
  const providerWith = (checkedAt: string, usedPercent: number) =>
    ({
      ...seat(readings({ checkedAt, windows: [{ ...meter, usedPercent }] })),
      instanceId,
      driver,
      status: "ready",
      availability: "available",
      enabled: true,
      installed: true,
      auth: { status: "authenticated" },
      models: [],
    }) as ServerProvider;

  it.effect.each([
    ["room last read 37 minutes before dispatch", "2026-12-30T12:50:37.000Z", 30, false, 1],
    ["room refreshed at dispatch", "2026-12-30T13:27:59.308Z", 31, false, 0],
    ["fresh model exhaustion", "2026-12-30T13:27:59.308Z", 100, true, 0],
    ["refresh yields no newer reading", "2026-12-30T12:50:37.000Z", 30, true, 1, true],
  ] as const)(
    "replays %s with an older recorded limit",
    ([, checkedAt, percent, routes, expectedRefreshes, unchanged]) => {
      const initial = providerWith(checkedAt, percent);
      const refresh = unchanged ? initial : providerWith("2026-12-30T13:27:59.308Z", 31);
      let provider = initial;
      let refreshes = 0;
      return Effect.gen(function* () {
        yield* TestClock.setTime(dispatchAt);
        const usage = yield* SeatUsageReadings.SeatUsageReadings;
        yield* usage.spentUntil(instanceId, current.model, limit);
        const selected = limitedSendSelection({
          current,
          requested: undefined,
          modelChain: [
            { ...current, driver },
            { ...fallback, driver },
          ],
          providers: [provider],
          now: dispatchAt,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            continueLimitedThreadsDownModelChain: true,
            providerInstances: { [instanceId]: { driver } },
          },
          projectId: null,
          limited: [limit],
        });
        if (unchanged) yield* usage.spentUntil(instanceId, current.model, limit);
        assert.strictEqual(refreshes, expectedRefreshes);
        assert.deepEqual(selected, routes ? fallback : null);
      }).pipe(
        Effect.provide(
          SeatUsageReadings.layer.pipe(
            Layer.provide(
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.sync(() => [provider]),
                refreshUsageLimits: () =>
                  Effect.sync(() => {
                    refreshes += 1;
                    provider = refresh;
                  }),
              }),
            ),
          ),
        ),
      );
    },
  );
});
