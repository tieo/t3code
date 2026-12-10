import { describe, expect, it } from "vite-plus/test";

import { zenLimitOptions, type ZenLimitInstance } from "./zenLimitChoice";

const seat = (environmentId: string, label: string, resetAt: string | null): ZenLimitInstance => ({
  environmentId,
  instanceId: `${environmentId}:${label}`,
  label,
  resetAt,
});

describe("zenLimitOptions", () => {
  it("offers a laptop thread only the laptop's own Claude seats", () => {
    const options = zenLimitOptions({
      threadEnvironmentId: "laptop",
      instances: [
        seat("laptop", "Claude seat 1", "2026-12-10T17:00:00Z"),
        seat("laptop", "Claude seat 2", null),
        seat("desktop", "Antigravity Claude Opus 5.5", null),
        seat("desktop", "Codex GPT-6.2", null),
      ],
    });
    expect(options.runNow?.label).toBe("Claude seat 2");
    expect(options.waitUntil).toBe("2026-12-10T17:00:00Z");
  });

  it("offers only the wait when the thread's own seats are all limited, however free another machine is", () => {
    const options = zenLimitOptions({
      threadEnvironmentId: "laptop",
      instances: [
        seat("laptop", "Claude seat 1", "2026-12-10T17:00:00Z"),
        seat("laptop", "Claude seat 2", "2026-12-10T19:00:00Z"),
        seat("desktop", "Antigravity Claude Opus 5.5", null),
      ],
    });
    expect(options.runNow).toBeNull();
    expect(options.waitUntil).toBe("2026-12-10T17:00:00Z");
  });
});
