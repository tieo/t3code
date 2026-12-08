import { assert, describe, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type ServerProvider,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import { limitRecoveryCommand } from "./usageLimitRecovery.ts";
import { seatMoveCommands } from "./UsageLimitRecoveryWorker.ts";

it.effect("idle sweeps skip SQL until the next wake time or a relevant event", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
    const startMs = Date.parse("2026-07-01T09:00:00.000Z");
    const queries = yield* Queue.unbounded<number>();
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const layer = UsageLimitRecoveryWorker.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Scheduler.layer,
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getLimitRecoveryCandidates: () =>
              Clock.currentTimeMillis.pipe(
                Effect.flatMap((nowMs) => Queue.offer(queries, nowMs - startMs)),
                Effect.as([]),
              ),
            // One armed thread resets at 60s.
            getLimitRecoveryWakeAt: (now) =>
              Effect.succeed(
                DateTime.toEpochMillis(now) < startMs + 60_000 ? startMs + 60_000 : null,
              ),
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({}),
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.fromQueue(events),
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({ streamChanges: Stream.never }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              autoResumeLimitedThreads: true,
              snoozeLimitedThreads: false,
            } as never),
            streamChanges: Stream.never,
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      assert.equal(yield* Queue.take(queries), 0);
      // Eleven idle ticks before the recorded wake time, then the wake tick itself.
      yield* TestClock.adjust("60 seconds");
      assert.equal(yield* Queue.take(queries), 60_000);
      yield* Queue.offer(events, {
        type: "turn-item.updated",
        payload: { type: "assistant_message" },
      } as never);
      yield* TestClock.adjust("30 seconds");
      yield* Queue.offer(events, { type: "run.updated", payload: { status: "failed" } } as never);
      yield* TestClock.adjust("5 seconds");
      // A streaming item at 90s does not wake it; the failed run does on the 95s tick.
      assert.equal(yield* Queue.take(queries), 95_000);
    }).pipe(Effect.provide(layer));
  }),
);

const HOUR_MS = 60 * 60 * 1000;
const nowMs = Date.parse("2026-10-19T12:00:00.000Z");

const failedThread = (failedAgoMs: number, resetAgoMs: number) => {
  const failedAt = DateTime.makeUnsafe(nowMs - failedAgoMs);
  const candidate: ProjectionStore.ProjectionLimitRecoveryCandidate = {
    id: ThreadId.make("thread:limited"),
    status: "failed",
    lastErrorClass: "usage_limit",
    usageLimitResetAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - resetAgoMs)),
    latestRunId: RunId.make("run:limited"),
    latestRunCompletedAt: failedAt,
    updatedAt: failedAt,
    archivedAt: null,
    settledOverride: null,
    pendingRuntimeRequest: null,
    limitRecovery: null,
    snoozedUntil: null,
  };
  return candidate;
};

describe("limitRecoveryCommand arming", () => {
  it("does not freshly arm a failure whose reset passed days ago", () => {
    const thread = failedThread(5 * 24 * HOUR_MS, 4 * 24 * HOUR_MS);
    assert.isNull(limitRecoveryCommand(thread, true, nowMs));
    assert.isNull(limitRecoveryCommand(thread, true, nowMs, true));
  });

  it("still arms a failure whose reset only just passed", () => {
    const thread = failedThread(6 * HOUR_MS, HOUR_MS);
    const arm = limitRecoveryCommand(thread, true, nowMs);
    assert.equal(arm?.type, "thread.metadata.update");
  });
});

describe("seatMoveCommands", () => {
  const failedOn = ProviderInstanceId.make("claude-a");
  const window = (usedPercent: number, extra: Partial<ServerProviderUsageWindow> = {}) =>
    ({
      id: `w-${usedPercent}-${extra.windowDurationMins ?? 300}`,
      kind: "session",
      label: "Session",
      usedPercent,
      windowDurationMins: 300,
      ...extra,
    }) satisfies ServerProviderUsageWindow;
  const provider = (
    instanceId: string,
    windows: ReadonlyArray<ServerProviderUsageWindow> | null,
    extra: Partial<ServerProvider> = {},
  ) =>
    ({
      instanceId: ProviderInstanceId.make(instanceId),
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      status: "ready",
      models: [
        { slug: "claude-opus", name: "Opus", isCustom: false },
        { slug: "claude-haiku", name: "Haiku", isCustom: false, isDefault: true },
      ],
      ...(windows === null
        ? {}
        : { usageLimits: { checkedAt: "2026-10-19T11:59:00.000Z", windows } }),
      ...extra,
    }) as unknown as ServerProvider;
  // Failed an hour ago; its reset is three hours ahead, past the default wait window.
  const thread = failedThread(HOUR_MS, -3 * HOUR_MS);
  const moveOn = { move: true, waitForResetMs: HOUR_MS };
  const context = (
    extra: Partial<ProjectionStore.ProjectionSeatMoveContext> = {},
  ): ProjectionStore.ProjectionSeatMoveContext => ({
    failedInstanceId: failedOn,
    currentModelSelection: { instanceId: failedOn, model: "claude-opus" },
    limitedInstances: [{ instanceId: failedOn, resetAt: thread.usageLimitResetAt! }],
    ...extra,
  });
  const source = provider("claude-a", [window(100)]);
  const groups: ReadonlyMap<string, string> = new Map(
    ["claude-a", "claude-b", "claude-c", "claude-d"].map((id) => [id, "personal"] as const),
  );
  const switchTarget = (commands: ReadonlyArray<OrchestrationV2Command> | null) => {
    const command = commands?.[0];
    return command?.type === "provider.switch" ? command.modelSelection : undefined;
  };

  it("stays put without another instance", () => {
    assert.isNull(seatMoveCommands(thread, context(), [source], nowMs, groups, moveOn));
  });

  it("moves only between instances of the failed instance's group", () => {
    const providers = [source, provider("claude-b", [window(10)])];
    // A seat without a group never moves, nor takes a thread.
    assert.isNull(seatMoveCommands(thread, context(), providers, nowMs, new Map(), moveOn));
    assert.isNull(
      seatMoveCommands(
        thread,
        context(),
        providers,
        nowMs,
        new Map([["claude-a", "personal"]]),
        moveOn,
      ),
    );
    // A work seat with room never takes a personal thread.
    assert.isNull(
      seatMoveCommands(
        thread,
        context(),
        providers,
        nowMs,
        new Map([
          ["claude-a", "personal"],
          ["claude-b", "work"],
        ]),
        moveOn,
      ),
    );
    assert.isNotNull(seatMoveCommands(thread, context(), providers, nowMs, groups, moveOn));
  });

  it("never moves to an instance that is itself limited", () => {
    const providers = [
      source,
      provider("claude-b", [
        window(40),
        window(100, { kind: "weekly", windowDurationMins: 10080 }),
      ]),
    ];
    assert.isNull(seatMoveCommands(thread, context(), providers, nowMs, groups, moveOn));
  });

  it("treats unknown readings as no room", () => {
    for (const unknown of [
      provider("claude-b", null),
      provider("claude-b", []),
      provider("claude-b", [window(10)], {
        usageLimits: {
          checkedAt: "2026-10-19T11:59:00.000Z",
          windows: [window(10)],
          unavailable: { reason: "probeFailed" },
        },
      }),
    ]) {
      assert.isNull(seatMoveCommands(thread, context(), [source, unknown], nowMs, groups, moveOn));
    }
  });

  it("picks the instance with the most room in its shortest window, same model", () => {
    const providers = [
      source,
      // Little used weekly, but its shortest window is nearly full.
      provider("claude-b", [window(90), window(5, { kind: "weekly", windowDurationMins: 10080 })]),
      provider("claude-c", [window(30), window(80, { kind: "weekly", windowDurationMins: 10080 })]),
    ];
    const commands = seatMoveCommands(thread, context(), providers, nowMs, groups, moveOn);
    assert.deepStrictEqual(switchTarget(commands), {
      instanceId: ProviderInstanceId.make("claude-c"),
      model: "claude-opus",
    });
    // Planned from the failed selection: a pick the user made since refuses it.
    const move = commands?.[0];
    assert.deepStrictEqual(
      move?.type === "provider.switch" ? move.expectedModelSelection : undefined,
      context().currentModelSelection,
    );
    const resume = commands?.[1];
    assert.equal(resume?.type, "message.dispatch");
    if (resume?.type === "message.dispatch") {
      assert.equal(resume.manualContinuationOfRunId, thread.latestRunId);
      assert.equal(resume.text, "Continue where you left off.");
      assert.equal(resume.createdBy, "agent");
      assert.equal(resume.creationSource, "server");
    }
    // A re-sweep of the same failure issues the same command ids.
    assert.deepStrictEqual(
      seatMoveCommands(thread, context(), providers, nowMs, groups, moveOn),
      commands,
    );
  });

  it("reads a window of unnamed models as metering every model, and providerIds as scoping", () => {
    // An aggregate of per-model spend at 100 % may be the one model the thread uses.
    const aggregate = provider("claude-b", [window(10), window(100, { id: "agg", modelIds: [] })]);
    assert.isNull(seatMoveCommands(thread, context(), [source, aggregate], nowMs, groups, moveOn));
    // A full window for another upstream provider's models leaves this model room.
    const otherProvider = provider("claude-b", [
      window(10),
      window(100, { id: "other", providerIds: ["openai"] }),
    ]);
    assert.equal(
      switchTarget(
        seatMoveCommands(thread, context(), [source, otherProvider], nowMs, groups, moveOn),
      )?.instanceId,
      "claude-b",
    );
  });

  it("skips an instance the thread already hit its limit on until that reset", () => {
    const providers = [
      source,
      provider("claude-b", [window(10)]),
      provider("claude-c", [window(50)]),
    ];
    const limitedOnB = context({
      limitedInstances: [
        { instanceId: failedOn, resetAt: thread.usageLimitResetAt! },
        { instanceId: ProviderInstanceId.make("claude-b"), resetAt: thread.usageLimitResetAt! },
      ],
    });
    assert.equal(
      switchTarget(seatMoveCommands(thread, limitedOnB, providers, nowMs, groups, moveOn))
        ?.instanceId,
      "claude-c",
    );
    const passedOnB = context({
      limitedInstances: [
        { instanceId: ProviderInstanceId.make("claude-b"), resetAt: "2026-10-19T11:00:00.000Z" },
      ],
    });
    assert.equal(
      switchTarget(seatMoveCommands(thread, passedOnB, providers, nowMs, groups, moveOn))
        ?.instanceId,
      "claude-b",
    );
  });

  it("never chooses another driver or a disabled instance", () => {
    const providers = [
      source,
      provider("codex", [window(0)], { driver: ProviderDriverKind.make("codex") }),
      provider("claude-off", [window(0)], { enabled: false }),
    ];
    assert.isNull(seatMoveCommands(thread, context(), providers, nowMs, groups, moveOn));
  });

  it("only continues once the thread already sits on a seat with room", () => {
    const providers = [source, provider("claude-b", [window(10)])];
    const moved = context({
      currentModelSelection: {
        instanceId: ProviderInstanceId.make("claude-b"),
        model: "claude-opus",
      },
    });
    const commands = seatMoveCommands(thread, moved, providers, nowMs, groups, moveOn);
    assert.deepStrictEqual(
      commands?.map((command) => command.type),
      ["message.dispatch"],
    );
  });

  it("waits on its own seat while the reset is within the wait window", () => {
    const providers = [source, provider("claude-b", [window(10)])];
    for (const resetInMs of [HOUR_MS / 2, HOUR_MS]) {
      const soon = failedThread(HOUR_MS, -resetInMs);
      const soonContext = context({
        limitedInstances: [{ instanceId: failedOn, resetAt: soon.usageLimitResetAt! }],
      });
      assert.isNull(seatMoveCommands(soon, soonContext, providers, nowMs, groups, moveOn));
      // A window of 0 never waits.
      assert.equal(
        switchTarget(
          seatMoveCommands(soon, soonContext, providers, nowMs, groups, {
            move: true,
            waitForResetMs: 0,
          }),
        )?.instanceId,
        "claude-b",
      );
    }
  });

  it("waits past the window too while seat moves are off", () => {
    const providers = [source, provider("claude-b", [window(10)])];
    assert.isNull(
      seatMoveCommands(thread, context(), providers, nowMs, groups, {
        move: false,
        waitForResetMs: HOUR_MS,
      }),
    );
  });

  describe("a seat the user picked", () => {
    const picked = (instanceId: string) =>
      context({
        currentModelSelection: {
          instanceId: ProviderInstanceId.make(instanceId),
          model: "gpt-5",
        },
      });
    // Reset within the window, seat moves off, and the picked seat in no group of the failed one.
    const soon = failedThread(HOUR_MS, -HOUR_MS / 2);
    const moveOff = { move: false, waitForResetMs: HOUR_MS };
    const codex = (windows: ReadonlyArray<ServerProviderUsageWindow> | null, extra = {}) =>
      provider("codex-work", windows, { driver: ProviderDriverKind.make("codex"), ...extra });

    it("continues there at once in any group and driver", () => {
      const commands = seatMoveCommands(
        soon,
        picked("codex-work"),
        [source, codex([window(10)])],
        nowMs,
        groups,
        moveOff,
      );
      assert.deepStrictEqual(
        commands?.map((command) => command.type),
        ["message.dispatch"],
      );
    });

    it("continues on a seat that reports no usage readings", () => {
      for (const unread of [
        codex(null),
        codex([]),
        codex([window(10)], {
          usageLimits: {
            checkedAt: "2026-10-19T11:59:00.000Z",
            windows: [],
            unavailable: { reason: "probeFailed" },
          },
        }),
      ]) {
        assert.isNotNull(
          seatMoveCommands(soon, picked("codex-work"), [source, unread], nowMs, groups, moveOff),
        );
      }
    });

    it("waits when the picked seat is full, limited, disabled or not ready", () => {
      const limitedOnPicked = context({
        currentModelSelection: {
          instanceId: ProviderInstanceId.make("codex-work"),
          model: "gpt-5",
        },
        limitedInstances: [
          { instanceId: failedOn, resetAt: soon.usageLimitResetAt! },
          { instanceId: ProviderInstanceId.make("codex-work"), resetAt: soon.usageLimitResetAt! },
        ],
      });
      assert.isNull(
        seatMoveCommands(
          soon,
          limitedOnPicked,
          [source, codex([window(10)])],
          nowMs,
          groups,
          moveOff,
        ),
      );
      for (const blocked of [
        codex([window(100)]),
        codex([window(10), window(100, { kind: "weekly", windowDurationMins: 10080 })]),
        codex([window(10)], { enabled: false }),
        codex([window(10)], { status: "error" }),
        codex([window(10)], { availability: "unavailable" }),
      ]) {
        assert.isNull(
          seatMoveCommands(soon, picked("codex-work"), [source, blocked], nowMs, groups, moveOff),
        );
      }
      // A picked seat missing from the registry is not known to be ready.
      assert.isNull(seatMoveCommands(soon, picked("codex-work"), [source], nowMs, groups, moveOff));
    });
  });

  describe("the fallback model", () => {
    // One Antigravity seat meters Gemini and Claude apart; the thread hit the Gemini quota.
    const agy = ProviderInstanceId.make("agy-a");
    const gemini = (usedPercent: number, extra: Partial<ServerProviderUsageWindow> = {}) =>
      window(usedPercent, { id: `gemini-${usedPercent}`, modelIds: ["gemini-neon"], ...extra });
    const claude = (usedPercent: number, extra: Partial<ServerProviderUsageWindow> = {}) =>
      window(usedPercent, { id: `claude-${usedPercent}`, modelIds: ["claude-opus"], ...extra });
    const agySeat = (
      instanceId: string,
      windows: ReadonlyArray<ServerProviderUsageWindow>,
      extra: Partial<ServerProvider> = {},
    ) =>
      provider(instanceId, windows, {
        driver: ProviderDriverKind.make("antigravity"),
        models: [
          { slug: "gemini-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null },
          { slug: "claude-opus", name: "Claude Opus 5.5", isCustom: false, capabilities: null },
        ],
        ...extra,
      });
    const onGemini = context({
      failedInstanceId: agy,
      failedModel: "gemini-neon",
      currentModelSelection: { instanceId: agy, model: "gemini-neon" },
      limitedInstances: [
        { instanceId: agy, resetAt: thread.usageLimitResetAt!, model: "gemini-neon" },
      ],
    });
    const toClaude = { instanceId: agy, model: "claude-opus" };
    const fallbackOn = { move: false, waitForResetMs: HOUR_MS, fallback: toClaude };
    const agyGroups: ReadonlyMap<string, string> = new Map([
      ["agy-a", "personal"],
      ["agy-b", "personal"],
    ]);

    it("is off by default", () => {
      const providers = [agySeat("agy-a", [gemini(100), claude(20)])];
      for (const rule of [
        { move: true, waitForResetMs: HOUR_MS },
        { move: true, waitForResetMs: HOUR_MS, fallback: null },
      ]) {
        assert.isNull(seatMoveCommands(thread, onGemini, providers, nowMs, agyGroups, rule));
      }
    });

    it("continues on the fallback model of the same seat when its own quota has room", () => {
      const providers = [agySeat("agy-a", [gemini(100), claude(20)])];
      const commands = seatMoveCommands(thread, onGemini, providers, nowMs, agyGroups, fallbackOn);
      assert.deepStrictEqual(switchTarget(commands), toClaude);
      assert.deepStrictEqual(
        commands?.map((command) => command.type),
        ["provider.switch", "message.dispatch"],
      );
      assert.deepStrictEqual(
        seatMoveCommands(thread, onGemini, providers, nowMs, agyGroups, fallbackOn),
        commands,
      );
    });

    it("continues on a fallback model of another provider", () => {
      const codex = provider("codex-work", [window(10)], {
        driver: ProviderDriverKind.make("codex"),
        models: [{ slug: "gpt-5", name: "GPT-5", isCustom: false, capabilities: null }],
      });
      const toCodex = { instanceId: ProviderInstanceId.make("codex-work"), model: "gpt-5" };
      assert.deepStrictEqual(
        switchTarget(
          seatMoveCommands(
            thread,
            onGemini,
            [agySeat("agy-a", [gemini(100), claude(100)]), codex],
            nowMs,
            new Map([...agyGroups, ["codex-work", "personal"]]),
            { ...fallbackOn, fallback: toCodex },
          ),
        ),
        toCodex,
      );
    });

    it("comes after a move to another seat with room for the current model", () => {
      const providers = [
        agySeat("agy-a", [gemini(100), claude(20)]),
        agySeat("agy-b", [gemini(30), claude(100)]),
      ];
      assert.deepStrictEqual(
        switchTarget(
          seatMoveCommands(thread, onGemini, providers, nowMs, agyGroups, {
            ...fallbackOn,
            move: true,
          }),
        ),
        { instanceId: ProviderInstanceId.make("agy-b"), model: "gemini-neon" },
      );
    });

    it("waits while the reset is within the wait window", () => {
      const soon = failedThread(HOUR_MS, -HOUR_MS / 2);
      assert.isNull(
        seatMoveCommands(
          soon,
          onGemini,
          [agySeat("agy-a", [gemini(100), claude(20)])],
          nowMs,
          agyGroups,
          fallbackOn,
        ),
      );
    });

    it("waits when the fallback has no room of its own", () => {
      for (const windows of [
        [gemini(100), claude(100)],
        // A quota shared with the limited model may be spent past its reading.
        [gemini(100), window(20)],
        [gemini(100), claude(20, { modelIds: ["claude-opus", "gemini-neon"] })],
        // Readings that do not cover the fallback model.
        [gemini(100)],
      ]) {
        assert.isNull(
          seatMoveCommands(
            thread,
            onGemini,
            [agySeat("agy-a", windows)],
            nowMs,
            agyGroups,
            fallbackOn,
          ),
        );
      }
      // The thread already hit its limit on the fallback model too.
      const limitedOnClaude = context({
        ...onGemini,
        limitedInstances: [
          ...onGemini.limitedInstances,
          { instanceId: agy, resetAt: thread.usageLimitResetAt!, model: "claude-opus" },
        ],
      });
      assert.isNull(
        seatMoveCommands(
          thread,
          limitedOnClaude,
          [agySeat("agy-a", [gemini(100), claude(20)])],
          nowMs,
          agyGroups,
          fallbackOn,
        ),
      );
    });

    it("treats a limited model no window names as sharing every window of its seat", () => {
      // gpt-oss hit the Claude and GPT quota, whose model list does not name it.
      const onGptOss = context({
        failedInstanceId: agy,
        failedModel: "gpt-oss",
        currentModelSelection: { instanceId: agy, model: "gpt-oss" },
        limitedInstances: [
          { instanceId: agy, resetAt: thread.usageLimitResetAt!, model: "gpt-oss" },
        ],
      });
      const providers = [agySeat("agy-a", [gemini(30), claude(20)])];
      assert.isNull(seatMoveCommands(thread, onGptOss, providers, nowMs, agyGroups, fallbackOn));
      // Nor does a model picked on that seat since continue on such a reading.
      const pickedClaude = context({ ...onGptOss, currentModelSelection: toClaude });
      assert.isNull(
        seatMoveCommands(thread, pickedClaude, providers, nowMs, agyGroups, {
          move: false,
          waitForResetMs: HOUR_MS,
        }),
      );
    });

    it("waits when the fallback seat is disabled, not ready or lacks the model", () => {
      for (const seat of [
        agySeat("agy-a", [gemini(100), claude(20)], { enabled: false }),
        agySeat("agy-a", [gemini(100), claude(20)], { status: "error" }),
        agySeat("agy-a", [gemini(100), claude(20)], {
          models: [
            { slug: "gemini-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null },
          ],
        }),
      ]) {
        assert.isNull(seatMoveCommands(thread, onGemini, [seat], nowMs, agyGroups, fallbackOn));
      }
    });

    describe("on another seat of the fallback's driver", () => {
      // The thread's Antigravity seat is out of both quotas; the fallback names a Claude seat.
      const agyOut = agySeat("agy-a", [gemini(100), claude(100)]);
      const claudeSeat = (
        instanceId: string,
        windows: ReadonlyArray<ServerProviderUsageWindow> | null,
        extra: Partial<ServerProvider> = {},
      ) => provider(instanceId, windows, extra);
      const toAuto = { instanceId: ProviderInstanceId.make("claude-auto"), model: "claude-opus" };
      const rule = { move: false, waitForResetMs: HOUR_MS, fallback: toAuto };
      const seats: ReadonlyMap<string, string> = new Map([
        ["agy-a", "personal"],
        ["claude-auto", "personal"],
        ["claude-b", "personal"],
        ["claude-c", "personal"],
        ["claude-work", "work"],
      ]);

      it("takes the fallback's own seat while it has room", () => {
        const providers = [
          agyOut,
          claudeSeat("claude-auto", [window(40)]),
          claudeSeat("claude-b", [window(3)]),
        ];
        assert.deepStrictEqual(
          switchTarget(seatMoveCommands(thread, onGemini, providers, nowMs, seats, rule)),
          toAuto,
        );
      });

      it("moves to the seat of its driver and the thread's group with the most room", () => {
        const providers = [
          agyOut,
          claudeSeat("claude-auto", [window(100, { kind: "weekly", windowDurationMins: 10080 })]),
          claudeSeat("claude-b", [window(60)]),
          claudeSeat("claude-c", [window(3)]),
          claudeSeat("claude-work", [window(0)]),
        ];
        const commands = seatMoveCommands(thread, onGemini, providers, nowMs, seats, rule);
        assert.deepStrictEqual(switchTarget(commands), {
          instanceId: ProviderInstanceId.make("claude-c"),
          model: "claude-opus",
        });
        assert.deepStrictEqual(
          commands?.map((command) => command.type),
          ["provider.switch", "message.dispatch"],
        );
      });

      it("never takes the fallback's own seat from another group", () => {
        const workThread: ReadonlyMap<string, string> = new Map([
          ["agy-a", "work"],
          ["claude-auto", "personal"],
          ["claude-work", "work"],
        ]);
        const auto = claudeSeat("claude-auto", [window(10)]);
        assert.isNull(seatMoveCommands(thread, onGemini, [agyOut, auto], nowMs, workThread, rule));
        assert.deepStrictEqual(
          switchTarget(
            seatMoveCommands(
              thread,
              onGemini,
              [agyOut, auto, claudeSeat("claude-work", [window(50)])],
              nowMs,
              workThread,
              rule,
            ),
          ),
          { instanceId: ProviderInstanceId.make("claude-work"), model: "claude-opus" },
        );
      });

      it("never takes a seat whose readings cannot show room", () => {
        for (const unknown of [
          claudeSeat("claude-b", null),
          claudeSeat("claude-b", []),
          claudeSeat("claude-b", [window(10)], {
            usageLimits: {
              checkedAt: "2026-10-19T11:59:00.000Z",
              windows: [window(10)],
              unavailable: { reason: "probeFailed" },
            },
          }),
          claudeSeat("claude-b", [window(10)], { enabled: false }),
          claudeSeat("claude-work", [window(0)]),
        ]) {
          for (const fallbackSeat of [
            claudeSeat("claude-auto", [window(100)]),
            claudeSeat("claude-auto", null),
          ]) {
            assert.isNull(
              seatMoveCommands(
                thread,
                onGemini,
                [agyOut, fallbackSeat, unknown],
                nowMs,
                seats,
                rule,
              ),
            );
          }
        }
        // A seat group is needed to look past the fallback's own seat.
        assert.isNull(
          seatMoveCommands(
            thread,
            onGemini,
            [agyOut, claudeSeat("claude-auto", [window(100)]), claudeSeat("claude-b", [window(3)])],
            nowMs,
            new Map(),
            rule,
          ),
        );
      });
    });

    it("continues once the thread sits on the fallback model, never swaps a model the user picked", () => {
      const providers = [agySeat("agy-a", [gemini(100), claude(20)])];
      const onClaude = context({ ...onGemini, currentModelSelection: toClaude });
      assert.deepStrictEqual(
        seatMoveCommands(thread, onClaude, providers, nowMs, agyGroups, fallbackOn)?.map(
          (command) => command.type,
        ),
        ["message.dispatch"],
      );
      const pickedOther = context({
        ...onGemini,
        currentModelSelection: { instanceId: agy, model: "gemini-carbon" },
      });
      assert.isNull(
        seatMoveCommands(thread, pickedOther, providers, nowMs, agyGroups, {
          ...fallbackOn,
          fallback: toClaude,
        }),
      );
    });
  });

  it("leaves a failure whose reset passed to the plain resume", () => {
    const passed = failedThread(2 * HOUR_MS, HOUR_MS);
    const providers = [source, provider("claude-b", [window(10)])];
    assert.isNull(seatMoveCommands(passed, context(), providers, nowMs, groups, moveOn));
  });
});

it.effect("a sweep with moveLimitedThreads off never reads seats and arms as before", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(nowMs);
    const thread = failedThread(HOUR_MS, -HOUR_MS);
    const armed: Array<string> = [];
    let seatReads = 0;
    const layer = UsageLimitRecoveryWorker.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(Scheduler.Scheduler, {
            register: <E, R>(_name: string, work: Effect.Effect<void, E, R>) =>
              work.pipe(Effect.orDie),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getLimitRecoveryCandidates: () => Effect.succeed([thread]),
            getLimitRecoveryWakeAt: () => Effect.succeed(null),
            getSeatMoveContext: () => {
              seatReads++;
              return Effect.succeed(null);
            },
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({}),
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.never,
            autoArmLimitRecovery: (input) =>
              Effect.sync(() => {
                armed.push(input.commandId);
              }) as never,
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.sync(() => {
              seatReads++;
              return [];
            }),
            streamChanges: Stream.never,
          }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              autoResumeLimitedThreads: true,
              snoozeLimitedThreads: false,
              moveLimitedThreads: false,
            } as never),
            streamChanges: Stream.never,
          }),
        ),
      ),
    );
    yield* Layer.build(layer).pipe(Effect.scoped);
    assert.equal(seatReads, 0);
    assert.deepStrictEqual(armed, [
      `limit-arm:${thread.id}:${thread.latestRunId}:${Date.parse(thread.usageLimitResetAt!)}`,
    ]);
  }),
);

it.effect("a sweep with the fallback on and seat moves off switches to the fallback model", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(nowMs);
    const thread = failedThread(HOUR_MS, -3 * HOUR_MS);
    const agy = ProviderInstanceId.make("agy-a");
    const fallbackModelSelection = { instanceId: agy, model: "claude-opus" };
    const run = (fallbackLimitedThreads: boolean) =>
      Effect.gen(function* () {
        const dispatched: Array<unknown> = [];
        const moveFlags: Array<boolean | undefined> = [];
        const layer = UsageLimitRecoveryWorker.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(Scheduler.Scheduler, {
                register: <E, R>(_name: string, work: Effect.Effect<void, E, R>) =>
                  work.pipe(Effect.orDie),
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getLimitRecoveryCandidates: (options) => {
                  moveFlags.push(options.move);
                  return Effect.succeed([thread]);
                },
                getLimitRecoveryWakeAt: () => Effect.succeed(null),
                getSeatMoveContext: () =>
                  Effect.succeed({
                    failedInstanceId: agy,
                    failedModel: "gemini-neon",
                    currentModelSelection: { instanceId: agy, model: "gemini-neon" },
                    limitedInstances: [],
                  }),
              }),
              Layer.mock(ThreadManagement.ThreadManagementService)({
                dispatch: (command) =>
                  Effect.sync(() => {
                    dispatched.push(
                      command.type === "provider.switch" ? command.modelSelection : command.type,
                    );
                  }) as never,
              }),
              Layer.mock(Orchestrator.OrchestratorV2)({
                streamDomainEvents: Stream.never,
                autoArmLimitRecovery: () => Effect.void as never,
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([
                  {
                    instanceId: agy,
                    driver: ProviderDriverKind.make("antigravity"),
                    enabled: true,
                    status: "ready",
                    models: [
                      { slug: "gemini-neon", name: "Gemini 4 Neon", isCustom: false },
                      { slug: "claude-opus", name: "Claude Opus 5.5", isCustom: false },
                    ],
                    usageLimits: {
                      checkedAt: "2026-10-19T11:59:00.000Z",
                      windows: [
                        {
                          id: "gemini",
                          kind: "session",
                          label: "Gemini",
                          usedPercent: 100,
                          modelIds: ["gemini-neon"],
                        },
                        {
                          id: "claude",
                          kind: "session",
                          label: "Claude",
                          usedPercent: 10,
                          modelIds: ["claude-opus"],
                        },
                      ],
                    },
                  } as unknown as ServerProvider,
                ]),
                streamChanges: Stream.never,
              }),
              Layer.mock(ServerSettings.ServerSettingsService)({
                getSettings: Effect.succeed({
                  autoResumeLimitedThreads: false,
                  snoozeLimitedThreads: false,
                  moveLimitedThreads: false,
                  limitWaitForResetMinutes: 60,
                  fallbackModelSelection,
                  fallbackLimitedThreads,
                  providerInstances: {},
                } as never),
                streamChanges: Stream.never,
              }),
            ),
          ),
        );
        yield* Layer.build(layer).pipe(Effect.scoped);
        return { dispatched, moveFlags };
      });
    const off = yield* run(false);
    assert.deepStrictEqual(off.dispatched, []);
    assert.deepStrictEqual(off.moveFlags, [false]);
    const on = yield* run(true);
    assert.deepStrictEqual(on.moveFlags, [true]);
    assert.deepStrictEqual(on.dispatched, [fallbackModelSelection, "message.dispatch"]);
  }),
);

it.effect(
  "a sweep with moveLimitedThreads off continues a thread the user moved to a seat with room",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const thread = { ...failedThread(HOUR_MS, -HOUR_MS / 2), seatChanged: true };
      const dispatched: Array<string> = [];
      const armed: Array<string> = [];
      const picked = ProviderInstanceId.make("codex-work");
      const layer = UsageLimitRecoveryWorker.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(Scheduler.Scheduler, {
              register: <E, R>(_name: string, work: Effect.Effect<void, E, R>) =>
                work.pipe(Effect.orDie),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getLimitRecoveryCandidates: () => Effect.succeed([thread]),
              getLimitRecoveryWakeAt: () => Effect.succeed(null),
              getSeatMoveContext: () =>
                Effect.succeed({
                  failedInstanceId: ProviderInstanceId.make("claude-a"),
                  currentModelSelection: { instanceId: picked, model: "gpt-5" },
                  limitedInstances: [],
                }),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              dispatch: (command) =>
                Effect.sync(() => {
                  dispatched.push(command.commandId);
                }) as never,
            }),
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamDomainEvents: Stream.never,
              autoArmLimitRecovery: (input) =>
                Effect.sync(() => {
                  armed.push(input.commandId);
                }) as never,
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([
                {
                  instanceId: picked,
                  driver: ProviderDriverKind.make("codex"),
                  enabled: true,
                  status: "ready",
                  models: [],
                } as unknown as ServerProvider,
              ]),
              streamChanges: Stream.never,
            }),
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.succeed({
                autoResumeLimitedThreads: true,
                snoozeLimitedThreads: false,
                moveLimitedThreads: false,
                limitWaitForResetMinutes: 60,
                providerInstances: {},
              } as never),
              streamChanges: Stream.never,
            }),
          ),
        ),
      );
      yield* Layer.build(layer).pipe(Effect.scoped);
      assert.deepStrictEqual(armed, []);
      assert.deepStrictEqual(dispatched, [`seat-move-resume:${thread.id}:${thread.latestRunId}`]);
    }),
);
