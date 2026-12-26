import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  HostNodeGpuCapability,
  HostNodeRole,
  HostNodeSnapshot,
  HostSeatGroup,
} from "@t3tools/contracts/environment";

export const MAX_SNAPSHOT_AGE_MS = 30_000;
export const MAX_MEMORY_FULL_PSI = 10;
export const MIN_HEADROOM_MEM_GIB = 1.5;
export const WARM_LOCALITY_BONUS = 25;
export const HYSTERESIS_THRESHOLD = 35;
const DEFAULT_QUEUE_RETRY_AFTER_MS = 10_000;

export type PlacementWorkloadKind =
  | "new_thread"
  | "resumed_thread"
  | "subagent"
  | "job"
  | "user_local_interactive";

export type PlacementWorkloadWeight = "light" | "heavy";

export interface PlacementRequiredCapabilities {
  readonly gpu?: boolean | HostNodeGpuCapability | undefined;
  readonly emulator?: boolean | undefined;
  readonly nixBuilder?: boolean | undefined;
}

export interface PlacementWorkload {
  readonly kind: PlacementWorkloadKind;
  readonly weight: PlacementWorkloadWeight;
  readonly minMemGiB: number;
  readonly seatGroup: HostSeatGroup;
  /** Optional provider driver kind (e.g. `claudeAgent`, `codex`) requiring an authenticated seat on the target host. */
  readonly provider?: string | undefined;
  /** Optional provider/seat identifier (e.g. `claudeWork`) enforcing work-seat isolation. */
  readonly seatId?: string | undefined;
  /** Optional host-configured list of seat identifiers forced into the `"work"` seat group. */
  readonly workSeatIds?: ReadonlyArray<string> | undefined;
  readonly requiredCapabilities?: PlacementRequiredCapabilities | undefined;
  readonly pinnedHostId?: EnvironmentId | undefined;
  readonly currentHostId?: EnvironmentId | undefined;
}

export type PlacementDecision =
  | {
      readonly kind: "place";
      readonly environmentId: EnvironmentId;
      readonly reason: string;
    }
  | {
      readonly kind: "queue";
      readonly reason: string;
      readonly retryAfterMs: number;
    }
  | {
      readonly kind: "reject";
      readonly reason: string;
    };

const WORK_SEAT_ID_PATTERN = /(?:^|[-_])work(?:$|[-_])|^claudework$/i;

const HEAVY_ROLE_PENALTY: Record<HostNodeRole, number> = {
  worker: 0,
  overflow: 40,
  desktop: 60,
  hub: 200,
};

const LIGHT_ROLE_PENALTY: Record<HostNodeRole, number> = {
  worker: 0,
  overflow: 15,
  hub: 25,
  desktop: 50,
};

export function isWorkSeatId(
  seatId: string | undefined,
  workSeatIds?: ReadonlyArray<string>,
): boolean {
  if (seatId === undefined) return false;
  const trimmed = seatId.trim();
  if (trimmed === "") return false;
  if (WORK_SEAT_ID_PATTERN.test(trimmed)) return true;
  if (workSeatIds !== undefined) {
    const lower = trimmed.toLowerCase();
    return workSeatIds.some((id) => id.trim().toLowerCase() === lower);
  }
  return false;
}

export function effectiveSeatGroup(
  workload: Pick<PlacementWorkload, "seatGroup" | "seatId" | "workSeatIds">,
): HostSeatGroup {
  if (workload.seatGroup === "work" || isWorkSeatId(workload.seatId, workload.workSeatIds)) {
    return "work";
  }
  return "personal";
}

/**
 * The group a workload may be placed under, from its seat's configured group.
 * An unconfigured seat is unknown, not personal: return undefined so callers
 * skip placement instead of guessing a group privacy depends on.
 */
export function placementSeatGroup(
  configuredGroup: string | undefined,
  seatId: string | undefined,
): HostSeatGroup | undefined {
  if (configuredGroup === "work" || isWorkSeatId(seatId)) return "work";
  if (configuredGroup === "personal") return "personal";
  return undefined;
}

/** A host holds a work seat when it declares the work group or a usable/unknown seat is a work seat. */
export function nodeHoldsWorkSeat(node: HostNodeSnapshot): boolean {
  if (node.seatGroups.includes("work")) return true;
  const seats = [...(node.usableProviderInstances ?? []), ...(node.unknownProviderSeats ?? [])];
  return seats.some((seatId) => isWorkSeatId(seatId));
}

export function matchesCapabilities(
  node: Pick<HostNodeSnapshot, "capabilities">,
  required?: PlacementRequiredCapabilities,
): boolean {
  if (required === undefined) return true;
  if (required.gpu === true && node.capabilities.gpu === "none") {
    return false;
  }
  if (
    typeof required.gpu === "string" &&
    required.gpu !== "none" &&
    node.capabilities.gpu !== required.gpu
  ) {
    return false;
  }
  if (required.emulator === true && !node.capabilities.emulator) {
    return false;
  }
  if (required.nixBuilder === true && !node.capabilities.nixBuilder) {
    return false;
  }
  return true;
}

function matchesProviderEligibility(
  node: Pick<HostNodeSnapshot, "usableProviders" | "usableProviderInstances">,
  workload: Pick<PlacementWorkload, "provider" | "seatId">,
): boolean {
  const seat = workload.seatId?.trim();
  if (seat && !node.usableProviderInstances?.includes(seat)) return false;
  const provider = workload.provider?.trim();
  return !provider || node.usableProviders?.includes(provider) === true;
}

function rolePenalty(roles: ReadonlyArray<HostNodeRole>, weight: PlacementWorkloadWeight): number {
  const table = weight === "heavy" ? HEAVY_ROLE_PENALTY : LIGHT_ROLE_PENALTY;
  if (roles.length === 0) {
    return weight === "heavy" ? 100 : 40;
  }
  let best = Number.POSITIVE_INFINITY;
  for (const role of roles) {
    const penalty = table[role];
    if (penalty < best) best = penalty;
  }
  return best;
}

function localityBonus(workload: Pick<PlacementWorkload, "kind">): number {
  return workload.kind === "resumed_thread" ? WARM_LOCALITY_BONUS : 0;
}

export function scoreNode(node: HostNodeSnapshot, workload: PlacementWorkload): number {
  const cpuPercent = Math.min(100, Math.max(0, node.cpuUsedPercent));
  const memUsedRatio =
    node.memTotalGiB > 0
      ? Math.min(1, Math.max(0, 1 - node.memAvailableGiB / node.memTotalGiB))
      : 1;
  const psiTerm = node.psi.cpu.some10 * 2.5 + node.psi.memory.some10 * 4.0;
  // CPU utilization tops out at 100%. Count the additional runnable backlog once
  // the host is busy, without mistaking isolated disk waits for CPU saturation.
  const backlog =
    cpuPercent >= 45 || node.psi.cpu.some10 > 0
      ? Math.max(0, (node.loadAverage ?? 0) / node.cores - 1) * 50
      : 0;
  const concurrencyTerm = (node.activeRuns / Math.max(1, node.maxConcurrentRuns)) * 45;
  const locality =
    workload.currentHostId !== undefined && node.environmentId === workload.currentHostId
      ? localityBonus(workload)
      : 0;
  return (
    (workload.kind === "resumed_thread" ? 0 : rolePenalty(node.roles, workload.weight)) +
    (cpuPercent / 100) * 50 +
    memUsedRatio * 60 +
    backlog +
    psiTerm +
    concurrencyTerm -
    locality
  );
}

type StaticRejection =
  | "pinned_host_mismatch"
  | "seat_group_isolated"
  | "provider_auth_unknown"
  | "provider_not_authenticated"
  | "missing_capabilities"
  | "insufficient_total_memory";

type TransientRejection =
  | "draining"
  | "local_turn_limit"
  | "stale_snapshot"
  | "memory_psi_pressure"
  | "insufficient_available_memory"
  | "desktop_ui_active";

function checkStaticEligibility(
  node: HostNodeSnapshot,
  workload: PlacementWorkload,
  requiredSeatGroup: HostSeatGroup,
  requiredMemGiB: number,
): StaticRejection | null {
  if (workload.pinnedHostId !== undefined && node.environmentId !== workload.pinnedHostId) {
    return "pinned_host_mismatch";
  }
  if (!node.seatGroups.includes(requiredSeatGroup)) {
    return "seat_group_isolated";
  }
  // Personal work never lands on a host holding a work seat, even when that
  // host also declares the personal group (or an older peer still defaults to it).
  if (requiredSeatGroup === "personal" && nodeHoldsWorkSeat(node)) {
    return "seat_group_isolated";
  }
  if (!matchesProviderEligibility(node, workload)) {
    return workload.seatId && node.unknownProviderSeats?.includes(workload.seatId)
      ? "provider_auth_unknown"
      : "provider_not_authenticated";
  }
  if (!matchesCapabilities(node, workload.requiredCapabilities)) {
    return "missing_capabilities";
  }
  if (node.memTotalGiB < requiredMemGiB) {
    return "insufficient_total_memory";
  }
  return null;
}

function checkTransientEligibility(
  node: HostNodeSnapshot,
  workload: PlacementWorkload,
  requiredMemGiB: number,
  nowMs: number,
): TransientRejection | null {
  if (node.draining) {
    return "draining";
  }
  if (nowMs - node.sampledAtMs > MAX_SNAPSHOT_AGE_MS) {
    return "stale_snapshot";
  }
  if (node.psi.memory.full10 >= MAX_MEMORY_FULL_PSI) {
    return "memory_psi_pressure";
  }
  if (node.memAvailableGiB < requiredMemGiB) {
    return "insufficient_available_memory";
  }
  // The worker defers automatic starts at this load. Warm locality must not
  // prefer a deferred turn to an eligible peer that can start it now.
  if (
    workload.kind !== "user_local_interactive" &&
    workload.kind !== "job" &&
    (node.loadAverage ?? 0) > node.cores &&
    node.activeRuns >= node.maxConcurrentRuns
  ) {
    return "local_turn_limit";
  }
  if (
    node.roles.includes("desktop") &&
    node.uiActive &&
    workload.kind !== "user_local_interactive"
  ) {
    return "desktop_ui_active";
  }
  return null;
}

function deduplicateNodes(nodes: ReadonlyArray<HostNodeSnapshot>): ReadonlyArray<HostNodeSnapshot> {
  const byId = new Map<EnvironmentId, HostNodeSnapshot>();
  for (const node of nodes) {
    const existing = byId.get(node.environmentId);
    if (existing === undefined || node.sampledAtMs > existing.sampledAtMs) {
      byId.set(node.environmentId, node);
    }
  }
  return [...byId.values()];
}

function summarizeStaticRejectReason(
  workload: PlacementWorkload,
  reasons: ReadonlySet<StaticRejection>,
): string {
  if (reasons.has("provider_auth_unknown")) return "provider_auth_unknown";
  if (workload.pinnedHostId !== undefined) {
    if (reasons.has("seat_group_isolated")) return "pinned_host_seat_group_isolated";
    if (reasons.has("provider_not_authenticated")) return "pinned_host_provider_not_authenticated";
    if (reasons.has("missing_capabilities")) return "pinned_host_missing_capabilities";
    if (reasons.has("insufficient_total_memory")) return "pinned_host_insufficient_total_memory";
    return "pinned_host_not_found";
  }
  if (reasons.has("seat_group_isolated") && reasons.size === 1) {
    return "no_host_matching_seat_group";
  }
  if (reasons.has("provider_not_authenticated")) {
    return "no_host_with_authenticated_provider";
  }
  if (reasons.has("missing_capabilities")) {
    return "no_host_matching_capabilities";
  }
  if (reasons.has("insufficient_total_memory")) {
    return "no_host_with_sufficient_memory";
  }
  return "no_eligible_host";
}

export function chooseHost(
  workload: PlacementWorkload,
  nodes: ReadonlyArray<HostNodeSnapshot>,
  nowMs: number,
  refused?: (id: EnvironmentId, reason: string) => void,
): PlacementDecision {
  const uniqueNodes = deduplicateNodes(nodes);
  if (uniqueNodes.length === 0) {
    return {
      kind: "queue",
      reason: "cluster_at_capacity",
      retryAfterMs: DEFAULT_QUEUE_RETRY_AFTER_MS,
    };
  }

  const requiredSeatGroup = effectiveSeatGroup(workload);
  const requiredMemGiB = Math.max(
    Number.isFinite(workload.minMemGiB) ? workload.minMemGiB : 0,
    MIN_HEADROOM_MEM_GIB,
  );

  const staticFailures = new Set<StaticRejection>();
  const staticallyEligible: Array<HostNodeSnapshot> = [];
  for (const node of uniqueNodes) {
    const failure = checkStaticEligibility(node, workload, requiredSeatGroup, requiredMemGiB);
    if (failure !== null) {
      refused?.(node.environmentId, failure);
      staticFailures.add(failure);
    } else {
      staticallyEligible.push(node);
    }
  }

  if (staticallyEligible.length === 0) {
    return {
      kind: "reject",
      reason: summarizeStaticRejectReason(workload, staticFailures),
    };
  }

  const admitted: Array<{ readonly node: HostNodeSnapshot; readonly score: number }> = [];
  for (const node of staticallyEligible) {
    const transientFailure = checkTransientEligibility(node, workload, requiredMemGiB, nowMs);
    if (transientFailure === null) {
      admitted.push({ node, score: scoreNode(node, workload) });
    } else {
      refused?.(node.environmentId, transientFailure);
    }
  }

  if (admitted.length === 0) {
    return {
      kind: "queue",
      reason: "cluster_at_capacity",
      retryAfterMs: DEFAULT_QUEUE_RETRY_AFTER_MS,
    };
  }

  admitted.sort((left, right) => {
    if (left.score !== right.score) return left.score - right.score;
    if (workload.currentHostId !== undefined) {
      const leftCurrent = left.node.environmentId === workload.currentHostId;
      const rightCurrent = right.node.environmentId === workload.currentHostId;
      if (leftCurrent !== rightCurrent) return leftCurrent ? -1 : 1;
    }
    return left.node.environmentId.localeCompare(right.node.environmentId);
  });

  const best = admitted[0]!;
  if (workload.kind === "resumed_thread" && workload.currentHostId !== undefined) {
    const current = admitted.find((entry) => entry.node.environmentId === workload.currentHostId);
    if (current !== undefined && current.node.environmentId !== best.node.environmentId) {
      const improvement = current.score - best.score;
      if (improvement < HYSTERESIS_THRESHOLD) {
        return {
          kind: "place",
          environmentId: current.node.environmentId,
          reason: "stay_local_hysteresis",
        };
      }
      return {
        kind: "place",
        environmentId: best.node.environmentId,
        reason: "migrate_hysteresis_exceeded",
      };
    }
  }

  return {
    kind: "place",
    environmentId: best.node.environmentId,
    reason:
      workload.pinnedHostId !== undefined
        ? "pinned_host"
        : best.node.environmentId === workload.currentHostId
          ? "stay_local_best"
          : "lowest_score",
  };
}
