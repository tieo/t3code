import * as NodeAssert from "node:assert/strict";
import { describe, it } from "@effect/vitest";

import {
  classifyHostHealth,
  closedStartCircuitBreaker,
  isStartCircuitBreakerOpen,
  memoryStartLimit,
  parseMemAvailableBytes,
  readHostHealth,
  recordStartFailure,
  recordStartSuccess,
  startCircuitBreakerRefusal,
  START_BREAKER_COOLDOWN_MS,
  START_MEMORY_RESERVE_BYTES,
  START_MEMORY_SAFETY_RESERVE_BYTES,
} from "./hostHealth.ts";

const calm = classifyHostHealth(2, 4);
const saturated = classifyHostHealth(40, 4);

describe("host health", () => {
  it("reads load per usable CPU from the probes", () => {
    const health = readHostHealth({
      loadavg: () => [12, 9, 4],
      availableParallelism: () => 4,
    });
    NodeAssert.equal(health.load1, 12);
    NodeAssert.equal(health.loadPerCpu, 3);
    NodeAssert.equal(health.saturated, true);
    NodeAssert.match(health.reason ?? "", /host saturated: load 12\.0 on 4 usable/);
  });

  it("is not saturated below three per CPU", () => {
    NodeAssert.equal(calm.saturated, false);
    NodeAssert.equal(calm.reason, null);
  });

  it("shared host-health file decides redness: degraded and probe-error only", () => {
    const probes = (status: string | null) => ({
      loadavg: () => [40, 9, 4],
      availableParallelism: () => 4,
      hostHealthStatus: () => status,
    });
    // Busy alone is never red, however high the load.
    NodeAssert.equal(readHostHealth(probes("busy")).saturated, false);
    NodeAssert.equal(readHostHealth(probes("ok")).saturated, false);
    for (const status of ["degraded", "probe-error"]) {
      const health = readHostHealth(probes(status));
      NodeAssert.equal(health.saturated, true);
      NodeAssert.equal(health.hostHealthStatus, status);
      NodeAssert.match(health.reason ?? "", /host red: status/);
    }
    // Degraded counts even at low load.
    NodeAssert.equal(
      readHostHealth({
        loadavg: () => [1],
        availableParallelism: () => 4,
        hostHealthStatus: () => "degraded",
      }).saturated,
      true,
    );
    // No file: load fallback as before.
    NodeAssert.equal(readHostHealth(probes(null)).saturated, true);
  });

  it("guards against a zero parallelism reading", () => {
    NodeAssert.equal(classifyHostHealth(1, 0).cpus, 1);
  });
});

describe("start circuit breaker", () => {
  it("opens on one failure into a saturated host", () => {
    const state = recordStartFailure(closedStartCircuitBreaker, saturated, 1_000);
    NodeAssert.equal(isStartCircuitBreakerOpen(state), true);
    NodeAssert.match(startCircuitBreakerRefusal(state, saturated, 1_001) ?? "", /host saturated/);
  });

  it("opens after three consecutive failures without saturation", () => {
    let state = closedStartCircuitBreaker;
    state = recordStartFailure(state, calm, 0);
    state = recordStartFailure(state, calm, 1);
    NodeAssert.equal(isStartCircuitBreakerOpen(state), false);
    NodeAssert.equal(startCircuitBreakerRefusal(state, saturated, 2), null);
    state = recordStartFailure(state, calm, 2);
    NodeAssert.equal(isStartCircuitBreakerOpen(state), true);
  });

  it("stays open while saturated even past the cooldown", () => {
    const state = recordStartFailure(closedStartCircuitBreaker, saturated, 0);
    const later = START_BREAKER_COOLDOWN_MS + 60_000;
    NodeAssert.match(startCircuitBreakerRefusal(state, saturated, later) ?? "", /host saturated/);
  });

  it("holds for the cooldown after the load falls, then probes", () => {
    const state = recordStartFailure(closedStartCircuitBreaker, saturated, 0);
    NodeAssert.match(
      startCircuitBreakerRefusal(state, calm, START_BREAKER_COOLDOWN_MS - 1) ?? "",
      /cooling down/,
    );
    NodeAssert.equal(startCircuitBreakerRefusal(state, calm, START_BREAKER_COOLDOWN_MS), null);
  });

  it("a failed probe reopens from its own time", () => {
    const opened = recordStartFailure(closedStartCircuitBreaker, saturated, 0);
    const probeFailedAt = START_BREAKER_COOLDOWN_MS + 5_000;
    const reopened = recordStartFailure(opened, calm, probeFailedAt);
    NodeAssert.equal(reopened.openSinceMs, probeFailedAt);
  });

  it("parses MemAvailable and limits starts by memory reserve", () => {
    // state:svc.capacity=room,memory-full
    NodeAssert.equal(
      parseMemAvailableBytes("MemTotal: 16384000 kB\nMemAvailable:  8192000 kB\n"),
      8192000 * 1024,
    );
    NodeAssert.equal(parseMemAvailableBytes("MemTotal: 16384000 kB\n"), null);
    const health = readHostHealth({
      loadavg: () => [1, 1, 1],
      availableParallelism: () => 4,
      memAvailableBytes: () => 5 * 1024 * 1024 * 1024,
    });
    NodeAssert.equal(health.memAvailableBytes, 5 * 1024 * 1024 * 1024);
    NodeAssert.equal(memoryStartLimit(null), Number.POSITIVE_INFINITY);
    NodeAssert.equal(memoryStartLimit(START_MEMORY_SAFETY_RESERVE_BYTES), 0);
    NodeAssert.equal(
      memoryStartLimit(START_MEMORY_SAFETY_RESERVE_BYTES + START_MEMORY_RESERVE_BYTES),
      1,
    );
    NodeAssert.equal(
      memoryStartLimit(START_MEMORY_SAFETY_RESERVE_BYTES + 2 * START_MEMORY_RESERVE_BYTES - 1),
      1,
    );
  });

  it("success closes the breaker and clears the failure count", () => {
    const opened = recordStartFailure(closedStartCircuitBreaker, saturated, 0);
    NodeAssert.equal(isStartCircuitBreakerOpen(opened), true);
    NodeAssert.deepEqual(recordStartSuccess(), closedStartCircuitBreaker);
    NodeAssert.equal(startCircuitBreakerRefusal(recordStartSuccess(), saturated, 1), null);
  });
});
