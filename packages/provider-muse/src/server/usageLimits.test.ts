import { describe, expect, it } from "@effect/vitest";

import type { MuseSubscriptionUsage } from "./protocol.ts";
import {
  isMuseUsageLimitFailure,
  museUsageJsonToLimits,
  museUsageLimitResetAt,
} from "./usageLimits.ts";

const usage = {
  observedAtMs: 1791447762610,
  tier: "tier-1",
  window: { usedPercent: 0, windowDurationMins: 300, resetsAtMs: 1791465557000 },
  weekly: { usedPercent: 5, resetsAtMs: 1791763200000 },
} satisfies MuseSubscriptionUsage;
const nowMs = usage.observedAtMs;
const realRefusal =
  "API error 429: All credentials for model muse-wonder-1.0-contributor are cooling down (last error: rate_limit_exceeded: Subscription quota exhausted. Your usage window resets at 2026-10-13T10:45:52Z.) (after 10 provider attempts)";

describe("Muse usage limit failures", () => {
  it("recognizes Meta's quota refusal and no other failure", () => {
    expect(
      isMuseUsageLimitFailure(
        "API error 429: Subscription quota exhausted. Your usage window resets soon. (rate_limit_error)",
      ),
    ).toBe(true);
    expect(isMuseUsageLimitFailure(realRefusal)).toBe(true);
    expect(isMuseUsageLimitFailure("API error 429: Rate limit exceeded. (rate_limit_error)")).toBe(
      false,
    );
    expect(isMuseUsageLimitFailure("Subscription quota exhausted.")).toBe(false);
    expect(isMuseUsageLimitFailure(undefined)).toBe(false);
  });

  it("resumes once every exhausted window has reset", () => {
    const sessionOut = { ...usage, window: { ...usage.window, usedPercent: 103 } };
    expect(museUsageLimitResetAt(sessionOut, nowMs)).toBe("2026-10-08T13:19:17.000Z");
    const bothOut = { ...sessionOut, weekly: { ...usage.weekly, usedPercent: 100 } };
    expect(museUsageLimitResetAt(bothOut, nowMs)).toBe("2026-10-12T00:00:00.000Z");
  });
});

describe("Muse usage --json probe", () => {
  it("reads the session and weekly windows the CLI answer carries", () => {
    const limits = museUsageJsonToLimits(
      JSON.stringify({
        schemaVersion: 1,
        allowance: {
          tier: "Muse Code Power Usage",
          window: { usedPercent: 12, resetsAtMs: 1798022128000 },
          weekly: { usedPercent: 78.4, resetsAtMs: 1798416000000 },
          asOfMs: 1798016654942,
          source: "mint",
        },
        reason: null,
        hint: null,
      }),
      "2026-12-23T00:00:00.000Z",
    );
    expect(limits?.windows).toEqual([
      {
        id: "session",
        kind: "session",
        label: "Session",
        usedPercent: 12,
        resetsAt: "2026-12-23T10:35:28.000Z",
        windowDurationMins: 300,
      },
      {
        id: "weekly",
        kind: "weekly",
        label: "Weekly",
        usedPercent: 78.4,
        resetsAt: "2026-12-28T00:00:00.000Z",
        windowDurationMins: 10080,
      },
    ]);
  });

  it("reads nothing from an answer without the allowance windows", () => {
    expect(museUsageJsonToLimits("not json", "2026-12-23T00:00:00.000Z")).toBeNull();
    expect(
      museUsageJsonToLimits(JSON.stringify({ allowance: null }), "2026-12-23T00:00:00.000Z"),
    ).toBeNull();
  });
});
