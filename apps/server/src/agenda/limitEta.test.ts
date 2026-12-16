import { describe, expect, it } from "@effect/vitest";
import type { ServerProvider } from "@t3tools/contracts";

import { limitResetFor, spentLimits } from "./limitEta.ts";

const now = Date.parse("2026-12-09T12:00:00.000Z");

const provider = (
  instanceId: string,
  driver: string,
  windows: ReadonlyArray<{ usedPercent: number; resetsAt?: string }>,
) =>
  ({
    instanceId,
    driver,
    usageLimits: {
      checkedAt: "2026-12-09T11:59:00.000Z",
      windows: windows.map((window, index) => ({
        id: `w${index}`,
        kind: "session",
        label: "Session",
        ...window,
      })),
    },
  }) as unknown as ServerProvider;

describe("limitResetFor", () => {
  const providers = [
    provider("codex-work", "codex", [
      { usedPercent: 100, resetsAt: "2026-12-12T08:00:00.000Z" },
      { usedPercent: 40, resetsAt: "2026-12-09T13:00:00.000Z" },
    ]),
    provider("claude", "claudeAgent", [{ usedPercent: 80, resetsAt: "2026-12-09T15:00:00.000Z" }]),
  ];

  it("fills a provider limit's end from the usage readings, by instance or driver", () => {
    expect(limitResetFor("limit:codex-work", providers, now)).toBe("2026-12-12T08:00:00.000Z");
    expect(limitResetFor("limit:codex", providers, now)).toBe("2026-12-12T08:00:00.000Z");
  });

  it("knows no end for a provider that is not spent, or a key that is no limit", () => {
    expect(limitResetFor("limit:claude", providers, now)).toBeUndefined();
    expect(limitResetFor("deploy:codex", providers, now)).toBeUndefined();
    expect(limitResetFor(undefined, providers, now)).toBeUndefined();
  });

  it("waits for the last spent window and ignores resets already past", () => {
    const seat = provider("seat", "codex", [
      { usedPercent: 100, resetsAt: "2026-12-09T17:00:00.000Z" },
      { usedPercent: 100, resetsAt: "2026-12-10T17:00:00.000Z" },
      { usedPercent: 100, resetsAt: "2026-12-09T11:00:00.000Z" },
    ]);
    expect(spentLimits([seat], now).map((limit) => limit.resetAt)).toEqual([
      "2026-12-10T17:00:00.000Z",
    ]);
  });
});
