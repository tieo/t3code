import * as NodeAssert from "node:assert/strict";
import { describe, it } from "@effect/vitest";
import { EnvironmentId, ScheduledTaskId, ThreadId } from "@t3tools/contracts/baseSchemas";

import { classifyHostHealth } from "./hostHealth.ts";
import {
  AGED_WAKE_PRIORITY_MS,
  DEFAULT_WAKE_BURST_LIMITER_CONFIG,
  evaluateWakeBurstAdmission,
  HUMAN_ACTIVE_WAKE_PRIORITY_WINDOW_MS,
  initialWakeBurstLimiterState,
  isAgedWakePriorityTarget,
  isAutomaticWakeMessage,
  isPriorityWakeTarget,
  releaseWakeBurstSlot,
  wakeBurstPressureExempt,
  wakeBurstTargetForMessage,
} from "./wakeBurstLimiter.ts";

const calm12Core = classifyHostHealth(6, 12); // 0.5 load/core (<= 1.0)
const boundary12Core = classifyHostHealth(12, 12); // 1.0 load/core (not above 1.0)
const elevated12Core = classifyHostHealth(15, 12); // 1.25 load/core (> 1.0)
const orchestratorThreadId = ThreadId.make("mcp:c357b71b-34a7-4ae1-96df-8319a87ea3f1");

describe("wakeBurstLimiter", () => {
  it("exempts direct human user messages and classifies agent, scheduled, and system wakes", () => {
    NodeAssert.equal(
      isAutomaticWakeMessage({ createdBy: "user", scheduledTaskId: undefined }),
      false,
    );
    NodeAssert.equal(isAutomaticWakeMessage(undefined), false);
    NodeAssert.equal(
      isAutomaticWakeMessage({ createdBy: "agent", scheduledTaskId: undefined }),
      true,
    );
    NodeAssert.equal(
      isAutomaticWakeMessage({
        createdBy: "user",
        scheduledTaskId: ScheduledTaskId.make("sched:1"),
      }),
      true,
    );
    NodeAssert.equal(
      isAutomaticWakeMessage({ createdBy: "system", scheduledTaskId: undefined }),
      true,
    );
  });

  it("admits all automatic wakes immediately when host load per core is at or below 1.0", () => {
    for (const health of [calm12Core, boundary12Core]) {
      let state = initialWakeBurstLimiterState;
      const nowMs = Date.parse("2026-12-25T19:41:17Z");
      for (let i = 1; i <= 10; i++) {
        const target = wakeBurstTargetForMessage(ThreadId.make(`thread:target-${i}`), {
          createdBy: "agent",
          senderThreadId: orchestratorThreadId,
        });
        const admission = evaluateWakeBurstAdmission(state, health, nowMs, target);
        NodeAssert.equal(admission.allowed, true);
        state = releaseWakeBurstSlot(admission.nextState);
      }
    }
  });

  it("caps one thread to at most 3 other threads per host within 60s when load/core > 1.0", () => {
    let state = initialWakeBurstLimiterState;
    const t0 = Date.parse("2026-12-25T19:41:17Z");

    for (let i = 1; i <= 3; i++) {
      const target = wakeBurstTargetForMessage(ThreadId.make(`thread:other-${i}`), {
        createdBy: "agent",
        senderThreadId: orchestratorThreadId,
      });
      const admission = evaluateWakeBurstAdmission(state, elevated12Core, t0 + i * 1_000, target);
      NodeAssert.equal(admission.allowed, true);
      state = releaseWakeBurstSlot(admission.nextState);
    }

    // A 4th distinct other thread within 60s is queued (deferred), never dropped.
    const fourth = wakeBurstTargetForMessage(ThreadId.make("thread:other-4"), {
      createdBy: "agent",
      senderThreadId: orchestratorThreadId,
    });
    const fourthDecision = evaluateWakeBurstAdmission(state, elevated12Core, t0 + 10_000, fourth);
    NodeAssert.equal(fourthDecision.allowed, false);
    if (!fourthDecision.allowed) {
      NodeAssert.equal(fourthDecision.reason, "sender_thread_cap");
      NodeAssert.ok(
        fourthDecision.retryDelayMs >= DEFAULT_WAKE_BURST_LIMITER_CONFIG.paceIntervalMs,
      );
    }
    state = fourthDecision.nextState;

    // Waking an already-started target thread does not consume a new distinct-target slot.
    const repeatFirst = wakeBurstTargetForMessage(ThreadId.make("thread:other-1"), {
      createdBy: "agent",
      senderThreadId: orchestratorThreadId,
    });
    const repeatDecision = evaluateWakeBurstAdmission(
      state,
      elevated12Core,
      t0 + 11_000,
      repeatFirst,
    );
    NodeAssert.equal(repeatDecision.allowed, true);
    state = releaseWakeBurstSlot(repeatDecision.nextState);

    // Self-wake does not count toward the 3-other-threads cap.
    const selfWake = wakeBurstTargetForMessage(orchestratorThreadId, {
      createdBy: "agent",
      senderThreadId: orchestratorThreadId,
    });
    const selfDecision = evaluateWakeBurstAdmission(state, elevated12Core, t0 + 12_000, selfWake);
    NodeAssert.equal(selfDecision.allowed, true);
    state = releaseWakeBurstSlot(selfDecision.nextState);

    // Once the 60s window slides past the oldest target (other-2 at t0 + 2s, since other-1 was refreshed at t0 + 11s),
    // the 4th distinct target thread is admitted.
    const afterWindow = evaluateWakeBurstAdmission(state, elevated12Core, t0 + 62_001, fourth);
    NodeAssert.equal(afterWindow.allowed, true);
  });

  it("tracks cross-host linkedSender threads under the same 3-other-threads cap", () => {
    let state = initialWakeBurstLimiterState;
    const t0 = Date.parse("2026-12-25T19:41:17Z");
    const linkedSender = {
      environmentId: EnvironmentId.make("env:remote-sender"),
      threadId: ThreadId.make("b96dca9a-0000-0000-0000-000000000000"),
      title: "Orchestrator",
    };

    for (let i = 1; i <= 3; i++) {
      const target = wakeBurstTargetForMessage(ThreadId.make(`thread:target-host-${i}`), {
        createdBy: "agent",
        linkedSender,
      });
      const admission = evaluateWakeBurstAdmission(state, elevated12Core, t0, target);
      NodeAssert.equal(admission.allowed, true);
      state = releaseWakeBurstSlot(admission.nextState);
    }

    const fourth = wakeBurstTargetForMessage(ThreadId.make("thread:target-host-4"), {
      createdBy: "agent",
      linkedSender,
    });
    const decision = evaluateWakeBurstAdmission(state, elevated12Core, t0 + 5_000, fourth);
    NodeAssert.equal(decision.allowed, false);
    if (!decision.allowed) {
      NodeAssert.equal(decision.reason, "sender_thread_cap");
    }
  });

  it("admits a priority target past every cap while the same wake without priority is paced", () => {
    const t0 = Date.parse("2026-12-26T00:30:00Z");
    // Sender cap, concurrency cap, and rate cap all tripped at once.
    const primed = {
      inFlight: 99,
      recentWakeTimestampsMs: Array.from({ length: 10 }, () => t0),
      recentBySender: new Map([
        [
          `thread:${orchestratorThreadId}`,
          [1, 2, 3].map((index) => ({
            targetThreadId: ThreadId.make(`thread:primed-${index}`),
            timestampMs: t0,
          })),
        ],
      ]),
      nextPacedSlotMs: 0,
    };
    const message = { createdBy: "system" as const };
    const targetThreadId = ThreadId.make("thread:priority-target");

    const paced = evaluateWakeBurstAdmission(primed, elevated12Core, t0 + 1_000, {
      ...wakeBurstTargetForMessage(targetThreadId, message),
      senderKey: `thread:${orchestratorThreadId}`,
    });
    NodeAssert.equal(paced.allowed, false);

    const priorityTarget = wakeBurstTargetForMessage(targetThreadId, message, {
      priority: true,
    });
    NodeAssert.equal(priorityTarget.priority, true);
    const admitted = evaluateWakeBurstAdmission(primed, elevated12Core, t0 + 1_000, {
      ...priorityTarget,
      senderKey: `thread:${orchestratorThreadId}`,
    });
    NodeAssert.equal(admitted.allowed, true);
    if (admitted.allowed) {
      // Priority wakes still record, so they count against later discretionary wakes.
      NodeAssert.equal(admitted.nextState.inFlight, 100);
      NodeAssert.equal(admitted.nextState.recentWakeTimestampsMs.length, 11);
    }
  });

  // state:listed=false,true
  it("counts pinned and recently human-driven threads as priority wake targets", () => {
    const nowMs = Date.parse("2026-12-26T00:30:00Z");
    NodeAssert.equal(
      isPriorityWakeTarget({ pinned: true, latestUserAuthoredAtMs: null, nowMs }),
      true,
    );
    NodeAssert.equal(
      isPriorityWakeTarget({
        pinned: false,
        latestUserAuthoredAtMs: nowMs - 5 * 60_000,
        nowMs,
      }),
      true,
    );
    NodeAssert.equal(
      isPriorityWakeTarget({
        pinned: false,
        latestUserAuthoredAtMs: nowMs - HUMAN_ACTIVE_WAKE_PRIORITY_WINDOW_MS - 1,
        nowMs,
      }),
      false,
    );
    NodeAssert.equal(
      isPriorityWakeTarget({ pinned: false, latestUserAuthoredAtMs: null, nowMs }),
      false,
    );
    NodeAssert.equal(
      isPriorityWakeTarget({
        pinned: false,
        listed: true,
        latestUserAuthoredAtMs: null,
        nowMs,
      }),
      true,
    );
    NodeAssert.equal(
      isPriorityWakeTarget({
        pinned: false,
        listed: false,
        latestUserAuthoredAtMs: nowMs - 2 * 60 * 60_000,
        nowMs,
      }),
      true,
    );
    NodeAssert.equal(
      isPriorityWakeTarget({
        pinned: false,
        listed: false,
        latestUserAuthoredAtMs: nowMs - 13 * 60 * 60_000,
        nowMs,
      }),
      false,
    );
    NodeAssert.equal(
      isPriorityWakeTarget({
        pinned: false,
        latestUserAuthoredAtMs: nowMs + 60_000,
        nowMs,
      }),
      false,
    );
  });

  it("counts a starting run waiting past the aged threshold as an aged wake target", () => {
    const nowMs = Date.parse("2026-12-26T01:58:00Z");
    NodeAssert.equal(isAgedWakePriorityTarget({ runRequestedAtMs: null, nowMs }), false);
    NodeAssert.equal(isAgedWakePriorityTarget({ runRequestedAtMs: nowMs + 60_000, nowMs }), false);
    NodeAssert.equal(
      isAgedWakePriorityTarget({ runRequestedAtMs: nowMs - AGED_WAKE_PRIORITY_MS + 1, nowMs }),
      false,
    );
    NodeAssert.equal(
      isAgedWakePriorityTarget({ runRequestedAtMs: nowMs - AGED_WAKE_PRIORITY_MS, nowMs }),
      true,
    );
    NodeAssert.equal(
      isAgedWakePriorityTarget({ runRequestedAtMs: nowMs - 66 * 60_000, nowMs }),
      true,
    );
  });

  it("admits an aged wake past the sender and rate caps but still behind the concurrency cap", () => {
    const t0 = Date.parse("2026-12-26T00:30:00Z");
    const message = { createdBy: "system" as const };
    const targetThreadId = ThreadId.make("thread:aged-target");
    const senderKey = `thread:${orchestratorThreadId}`;
    const primed = {
      // Sender and rate caps tripped, concurrency slot free.
      inFlight: 0,
      recentWakeTimestampsMs: Array.from({ length: 10 }, () => t0),
      recentBySender: new Map([
        [
          senderKey,
          [1, 2, 3].map((index) => ({
            targetThreadId: ThreadId.make(`thread:primed-${index}`),
            timestampMs: t0,
          })),
        ],
      ]),
      nextPacedSlotMs: 0,
    };

    const paced = evaluateWakeBurstAdmission(primed, elevated12Core, t0 + 1_000, {
      ...wakeBurstTargetForMessage(targetThreadId, message),
      senderKey,
    });
    NodeAssert.equal(paced.allowed, false);

    const agedTarget = wakeBurstTargetForMessage(targetThreadId, message, { aged: true });
    NodeAssert.equal(agedTarget.aged, true);
    const admitted = evaluateWakeBurstAdmission(primed, elevated12Core, t0 + 1_000, {
      ...agedTarget,
      senderKey,
    });
    NodeAssert.equal(admitted.allowed, true);

    const saturated = { ...primed, inFlight: 99 };
    const behindConcurrency = evaluateWakeBurstAdmission(saturated, elevated12Core, t0 + 1_000, {
      ...agedTarget,
      senderKey,
    });
    NodeAssert.equal(behindConcurrency.allowed, false);
    if (!behindConcurrency.allowed) {
      NodeAssert.equal(behindConcurrency.reason, "concurrency_cap");
    }
  });

  it("exempts direct human messages and priority targets from host-pressure deferral", () => {
    const human = { createdBy: "user" as const, scheduledTaskId: undefined };
    const automatic = { createdBy: "system" as const };
    NodeAssert.equal(wakeBurstPressureExempt({ message: human, priority: false }), true);
    NodeAssert.equal(wakeBurstPressureExempt({ message: automatic, priority: true }), true);
    NodeAssert.equal(wakeBurstPressureExempt({ message: automatic, priority: false }), false);
    NodeAssert.equal(wakeBurstPressureExempt({ message: undefined, priority: false }), false);
    NodeAssert.equal(
      wakeBurstPressureExempt({
        message: { createdBy: "user", scheduledTaskId: ScheduledTaskId.make("sched:1") },
        priority: false,
      }),
      false,
    );
  });

  it("replays the 2026-12-25T19:41:17Z wake-burst incident (20 wakes in 80s on a 12-core host): caps at <=3/60s and queues all 20 without dropping", () => {
    // Replay of the 2026-12-25T19:41:17Z wake-burst incident: ~20 automatic wakes in 80s
    // on a 12-core host from one sender thread while load/core > 1.0.
    const burstStartMs = Date.parse("2026-12-25T19:41:17Z");
    const loaded12Core = classifyHostHealth(15, 12); // 1.25 load/core (> 1.0)
    const totalWakes = 20;

    interface QueuedWake {
      readonly targetThreadId: ThreadId;
      availableAtMs: number;
    }

    const queue: Array<QueuedWake> = Array.from({ length: totalWakes }, (_, index) => ({
      targetThreadId: ThreadId.make(`thread:rogue-snooze-${index + 1}`),
      // 20 wakes spread across 80s (one every 4s starting at 19:41:17Z).
      availableAtMs: burstStartMs + index * 4_000,
    }));

    let state = initialWakeBurstLimiterState;
    const admitted: Array<{
      readonly targetThreadId: ThreadId;
      readonly admittedAtMs: number;
    }> = [];
    const deferredDelays: Array<number> = [];

    // Drive the paced queue until every single wake has been admitted (proving 0 dropped).
    let safetyIterations = 0;
    while (queue.length > 0 && safetyIterations < 500) {
      safetyIterations += 1;
      queue.sort((a, b) => a.availableAtMs - b.availableAtMs);
      const next = queue.shift()!;
      const target = wakeBurstTargetForMessage(next.targetThreadId, {
        createdBy: "agent",
        senderThreadId: orchestratorThreadId,
      });
      const decision = evaluateWakeBurstAdmission(state, loaded12Core, next.availableAtMs, target);
      if (decision.allowed) {
        admitted.push({ targetThreadId: next.targetThreadId, admittedAtMs: next.availableAtMs });
        state = releaseWakeBurstSlot(decision.nextState);
      } else {
        deferredDelays.push(decision.retryDelayMs);
        state = decision.nextState;
        // Re-enqueue at availableAtMs + retryDelayMs (never dropped).
        queue.push({
          targetThreadId: next.targetThreadId,
          availableAtMs: next.availableAtMs + decision.retryDelayMs,
        });
      }
    }

    // 1. Zero drops: all 20 wakes eventually ran.
    NodeAssert.equal(queue.length, 0);
    NodeAssert.equal(admitted.length, totalWakes);
    NodeAssert.equal(new Set(admitted.map((entry) => entry.targetThreadId)).size, totalWakes);

    // 2. Excess wakes during the 80s burst were deferred rather than run immediately.
    NodeAssert.ok(deferredDelays.length > 0);

    // 3. Sliding-window invariant: in EVERY 60s window across the entire replay,
    //    at most 3 distinct other threads were started by this sender on the host.
    for (const entry of admitted) {
      const windowEnd = entry.admittedAtMs + DEFAULT_WAKE_BURST_LIMITER_CONFIG.windowMs;
      const inWindow = admitted.filter(
        (other) => other.admittedAtMs >= entry.admittedAtMs && other.admittedAtMs < windowEnd,
      );
      const distinctInWindow = new Set(inWindow.map((other) => other.targetThreadId));
      NodeAssert.ok(
        distinctInWindow.size <= 3,
        `Expected at most 3 distinct threads in 60s window starting at ${entry.admittedAtMs}ms, got ${distinctInWindow.size}`,
      );
    }

    // 4. First 60s window ([19:41:17Z, 19:42:17Z)) admitted exactly 3 threads, not 15-20.
    const firstMinute = admitted.filter(
      (entry) => entry.admittedAtMs < burstStartMs + DEFAULT_WAKE_BURST_LIMITER_CONFIG.windowMs,
    );
    NodeAssert.equal(firstMinute.length, 3);
  });
});
