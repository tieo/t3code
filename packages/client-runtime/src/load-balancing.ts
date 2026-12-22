import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";

/** Callers supply only connected machines hosting the project and selected provider. */
export function chooseLoadBalancedEnvironment(
  candidates: ReadonlyArray<{
    environmentId: string;
    resources: HostResourcesSnapshot | null;
    /** Client receipt time avoids comparing clocks on different machines. */
    receivedAt?: number;
    weight: number;
    /** The environment descriptor's `alwaysOn`. */
    alwaysOn?: boolean | undefined;
  }>,
  now: number,
): string | null {
  let selected: string | null = null;
  let bestScore = 0;
  // A machine that is often offline can leave in the middle of the work it is given.
  let selectedStays = false;
  for (const { environmentId, resources, receivedAt, weight, alwaysOn } of candidates) {
    const sampledAt = receivedAt ?? resources?.sampledAt ?? 0;
    if (
      !resources ||
      !Number.isFinite(weight) ||
      weight <= 0 ||
      now - sampledAt > 15_000 ||
      sampledAt > now + 5_000 ||
      resources.cpuUtilization === null ||
      resources.cpuUtilization >= 0.95 ||
      resources.totalMemoryBytes <= 0 ||
      resources.cpuCount <= 0
    ) {
      continue;
    }
    const hostMemoryAvailable = resources.availableMemoryBytes / resources.totalMemoryBytes;
    const agentMemoryFraction =
      resources.agentMemoryTotalBytes != null &&
      resources.agentMemoryTotalBytes > 0 &&
      resources.agentMemoryAvailableBytes != null
        ? Math.min(1, resources.agentMemoryAvailableBytes / resources.agentMemoryTotalBytes)
        : null;
    // A host whose agents are at their slice cap cannot take agent work however much host
    // memory is free; an older server without the fields keeps host-only scoring.
    const memoryAvailable =
      agentMemoryFraction === null
        ? hostMemoryAvailable
        : Math.min(hostMemoryAvailable, agentMemoryFraction);
    if (memoryAvailable <= 0.05) continue;
    const score = weight * resources.cpuCount * (1 - resources.cpuUtilization) * memoryAvailable;
    const stays = alwaysOn !== false;
    if (stays === selectedStays ? score > bestScore : stays) {
      selected = environmentId;
      bestScore = score;
      selectedStays = stays;
    }
  }
  return selected;
}
