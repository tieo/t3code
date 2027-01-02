import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import { describe, expect, it } from "vite-plus/test";

import { chooseLoadBalancedEnvironment } from "./load-balancing.ts";

const now = 100_000;
const GiB = 1024 ** 3;

const resources = (overrides: Partial<HostResourcesSnapshot>): HostResourcesSnapshot => ({
  sampledAt: now,
  cpuUtilization: 0.1,
  cpuCount: 8,
  availableMemoryBytes: 8 * GiB,
  totalMemoryBytes: 16 * GiB,
  ...overrides,
});

const candidate = (environmentId: string, snapshot: HostResourcesSnapshot) => ({
  environmentId,
  resources: snapshot,
  receivedAt: now,
  weight: 50,
});

describe("chooseLoadBalancedEnvironment", () => {
  it("avoids a host whose agents are at their slice cap", () => {
    const saturated = candidate(
      "host-a",
      resources({
        cpuUtilization: 0.05,
        cpuCount: 6,
        agentMemoryTotalBytes: 7 * GiB,
        agentMemoryAvailableBytes: 10 * 1024 ** 2,
      }),
    );
    const idle = candidate(
      "host-b",
      resources({ cpuUtilization: 0.5, cpuCount: 4, availableMemoryBytes: 6 * GiB }),
    );
    expect(chooseLoadBalancedEnvironment([saturated, idle], now)).toBe("host-b");
    expect(chooseLoadBalancedEnvironment([saturated], now)).toBeNull();
  });

  it("keeps host-only scoring without agent slice fields", () => {
    const only = candidate("host-a", resources({}));
    expect(chooseLoadBalancedEnvironment([only], now)).toBe("host-a");
    const nullFields = candidate(
      "host-a",
      resources({ agentMemoryAvailableBytes: null, agentMemoryTotalBytes: null }),
    );
    expect(chooseLoadBalancedEnvironment([nullFields], now)).toBe("host-a");
  });

  it("does not boost a host beyond its host memory", () => {
    const sliceRich = candidate(
      "a",
      resources({
        cpuCount: 4,
        availableMemoryBytes: 2 * GiB,
        agentMemoryAvailableBytes: 7 * GiB,
        agentMemoryTotalBytes: 7 * GiB,
      }),
    );
    const plain = candidate("b", resources({ cpuCount: 4, availableMemoryBytes: 8 * GiB }));
    expect(chooseLoadBalancedEnvironment([sliceRich, plain], now)).toBe("b");
  });
});
