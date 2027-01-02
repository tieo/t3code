import * as Duration from "effect/Duration";
import { describe, expect, it } from "vite-plus/test";

import { probeTimeoutScale, scaledTimeouts } from "./probe.ts";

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
