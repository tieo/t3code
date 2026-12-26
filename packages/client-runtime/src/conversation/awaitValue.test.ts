import { describe, expect, it } from "vite-plus/test";

import { awaitValue } from "./awaitValue.ts";

function clock() {
  const state = { now: 0, tasks: new Set<() => void>() };
  return {
    state,
    every: (_ms: number, tick: () => void) => {
      state.tasks.add(tick);
      return () => state.tasks.delete(tick);
    },
    advance(ms: number) {
      state.now += ms;
      for (const task of state.tasks) task();
    },
  };
}

describe("awaitValue", () => {
  it("resolves with the value as soon as it is there, never with a stand-in", async () => {
    const c = clock();
    let value: string | null = null;
    const result = awaitValue(() => value, {
      every: c.every,
      now: () => c.state.now,
      timeoutMs: 5000,
    });
    c.advance(100);
    value = "approval-required";
    c.advance(100);
    await expect(result).resolves.toBe("approval-required");
    expect(c.state.tasks.size).toBe(0);
  });

  it("resolves at once when the value is already there", async () => {
    const c = clock();
    await expect(
      awaitValue(() => "full-access", { every: c.every, now: () => c.state.now, timeoutMs: 5000 }),
    ).resolves.toBe("full-access");
  });

  it("rejects when the value never loads within the time", async () => {
    const c = clock();
    const result = awaitValue(() => null, {
      every: c.every,
      now: () => c.state.now,
      timeoutMs: 1000,
    });
    const caught = result.catch((error: unknown) => error);
    c.advance(1500);
    expect(await caught).toBeInstanceOf(Error);
    expect(c.state.tasks.size).toBe(0);
  });
});
