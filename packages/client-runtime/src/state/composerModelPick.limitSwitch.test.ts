import { describe, expect, it } from "vite-plus/test";
import { ProviderInstanceId } from "@t3tools/contracts";

import { threadPickAppliesNow } from "./composerModelPick.ts";

const seatA = ProviderInstanceId.make("claude-a");
const seatB = ProviderInstanceId.make("claude-b");

const thread = (input: {
  readonly status: "failed" | "running" | "idle";
  readonly lastErrorClass?: "usage_limit" | "auth" | null;
  readonly usageLimitResetAt?: string | null;
  readonly pendingRuntimeRequest?: object | null;
}) =>
  ({
    modelSelection: { instanceId: seatA, model: "opus" },
    status: input.status,
    lastErrorClass: input.lastErrorClass ?? null,
    usageLimitResetAt: input.usageLimitResetAt ?? null,
    pendingRuntimeRequest: input.pendingRuntimeRequest ?? null,
  }) as never;

describe("threadPickAppliesNow", () => {
  it("saves a pick on the thread's own seat", () => {
    expect(threadPickAppliesNow(thread({ status: "idle" }), { instanceId: seatA })).toBe(true);
  });

  it("keeps a pick of another seat waiting for a message on a live thread", () => {
    expect(threadPickAppliesNow(thread({ status: "running" }), { instanceId: seatB })).toBe(false);
    expect(threadPickAppliesNow(thread({ status: "idle" }), { instanceId: seatB })).toBe(false);
  });

  it("saves a pick of another seat at once on a thread paused on its usage limit", () => {
    expect(
      threadPickAppliesNow(
        thread({
          status: "failed",
          lastErrorClass: "usage_limit",
          usageLimitResetAt: "2026-12-13T00:00:00.000Z",
        }),
        { instanceId: seatB },
      ),
    ).toBe(true);
  });

  it("keeps the pick waiting while the paused thread holds an open question", () => {
    expect(
      threadPickAppliesNow(
        thread({
          status: "failed",
          lastErrorClass: "usage_limit",
          usageLimitResetAt: "2026-12-13T00:00:00.000Z",
          pendingRuntimeRequest: { id: "q" },
        }),
        { instanceId: seatB },
      ),
    ).toBe(false);
  });

  it("keeps the pick waiting on a thread that failed for another reason", () => {
    expect(
      threadPickAppliesNow(thread({ status: "failed", lastErrorClass: "auth" }), {
        instanceId: seatB,
      }),
    ).toBe(false);
  });
});
