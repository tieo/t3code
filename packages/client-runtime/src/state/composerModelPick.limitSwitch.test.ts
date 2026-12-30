import { describe, expect, it } from "vite-plus/test";

import { threadPickAppliesNow } from "./composerModelPick.ts";
import { presentThreadShell } from "./models.ts";
import { v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { EnvironmentId, RunId, RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";

const seatA = v2ThreadShell.modelSelection.instanceId;
const seatB = ProviderInstanceId.make("claude-b");

const thread = (input: Partial<OrchestrationV2ThreadShell>) =>
  presentThreadShell(EnvironmentId.make("local"), {
    ...v2ThreadShell,
    latestRunId: RunId.make("latest"),
    ...input,
  });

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
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("q"),
            kind: "user_input",
            createdAt: v2ThreadShell.updatedAt,
          },
        }),
        { instanceId: seatB },
      ),
    ).toBe(false);
  });

  it("keeps the pick waiting on a thread that failed for another reason", () => {
    expect(
      threadPickAppliesNow(thread({ status: "failed", lastErrorClass: "permission_error" }), {
        instanceId: seatB,
      }),
    ).toBe(false);
  });
});
