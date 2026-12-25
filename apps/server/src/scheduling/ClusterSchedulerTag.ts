import {
  defaultMaxConcurrentRuns,
  type EnvironmentId,
  type HostNodeRole,
  type HostNodeSnapshot,
  type HostSeatGroup,
  type ProjectId,
  type ServerProvider,
  type ServerSettings,
  ZERO_HOST_PSI,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import type { PlacementDecision, PlacementWorkload } from "./ClusterPlacement.ts";

const GIB = 1024 ** 3;

export function inferRolesFromLegacyLabels(
  label: string | undefined,
  settings: Pick<
    ServerSettings,
    "balanceLightHostLabels" | "balanceHeavyHostLabels" | "balanceOverflowHostLabels"
  >,
): ReadonlyArray<HostNodeRole> {
  const text = (label ?? "").toLowerCase();
  const matches = (tokens: ReadonlyArray<string>) =>
    tokens.some((token) => token !== "" && text.includes(token.toLowerCase()));
  if (matches(settings.balanceHeavyHostLabels)) return ["worker"];
  if (matches(settings.balanceOverflowHostLabels)) return ["overflow"];
  if (matches(settings.balanceLightHostLabels)) return ["hub"];
  return [];
}

export type UsableProviderSeatInput = Pick<
  ServerProvider,
  "instanceId" | "driver" | "enabled" | "installed" | "status" | "auth" | "availability"
>;

export function isUsableProviderSeat(
  provider: Pick<ServerProvider, "enabled" | "installed" | "status" | "auth" | "availability">,
): boolean {
  if (!provider.enabled || !provider.installed) return false;
  if (provider.status === "error" || provider.status === "disabled") return false;
  if (provider.availability === "unavailable") return false;
  if (provider.auth.status === "unauthenticated") return false;
  if (provider.auth.status === "unknown" && provider.status !== "ready") return false;
  return true;
}

export function usableProvidersOf(
  providers: ReadonlyArray<UsableProviderSeatInput>,
): ReadonlyArray<string> {
  const usable = new Set<string>();
  for (const provider of providers) {
    if (!isUsableProviderSeat(provider)) continue;
    usable.add(provider.driver);
    usable.add(provider.instanceId);
  }
  return [...usable].sort();
}

export function buildLocalHostNodeSnapshot(input: {
  readonly environmentId: EnvironmentId;
  readonly label?: string | undefined;
  readonly settings: Pick<
    ServerSettings,
    | "hostRoles"
    | "hostCapabilities"
    | "hostSeatGroups"
    | "hostMaxConcurrentRuns"
    | "balanceLightHostLabels"
    | "balanceHeavyHostLabels"
    | "balanceOverflowHostLabels"
  >;
  readonly resources: {
    readonly sampledAt: number;
    readonly cpuCount: number;
    readonly cpuUtilization: number | null;
    readonly totalMemoryBytes: number;
    readonly availableMemoryBytes: number;
    readonly psi?: HostNodeSnapshot["psi"] | undefined;
    readonly uiActive?: boolean | undefined;
  };
  readonly activeRuns: number;
  readonly draining: boolean;
  readonly providers?: ReadonlyArray<UsableProviderSeatInput> | undefined;
}): HostNodeSnapshot {
  const cores = Math.max(1, Math.floor(input.resources.cpuCount));
  const roles =
    input.settings.hostRoles.length > 0
      ? input.settings.hostRoles
      : inferRolesFromLegacyLabels(input.label, input.settings);
  const seatGroups: ReadonlyArray<HostSeatGroup> =
    input.settings.hostSeatGroups.length > 0 ? input.settings.hostSeatGroups : ["personal"];
  const maxConcurrentRuns = input.settings.hostMaxConcurrentRuns ?? defaultMaxConcurrentRuns(cores);
  const cpuUsedPercent =
    input.resources.cpuUtilization === null
      ? 0
      : Math.min(100, Math.max(0, Math.round(input.resources.cpuUtilization * 1000) / 10));
  const memTotalGiB = Math.max(0, Math.round((input.resources.totalMemoryBytes / GIB) * 100) / 100);
  const memAvailableGiB = Math.min(
    memTotalGiB,
    Math.max(0, Math.round((input.resources.availableMemoryBytes / GIB) * 100) / 100),
  );
  return {
    environmentId: input.environmentId,
    ...(input.label !== undefined && input.label.trim() !== ""
      ? { label: input.label.trim() }
      : {}),
    roles: [...roles],
    capabilities: input.settings.hostCapabilities,
    seatGroups: [...seatGroups],
    ...(input.providers !== undefined
      ? { usableProviders: [...usableProvidersOf(input.providers)] }
      : {}),
    maxConcurrentRuns,
    sampledAtMs: Math.max(0, Math.floor(input.resources.sampledAt)),
    cores,
    cpuUsedPercent,
    memTotalGiB,
    memAvailableGiB,
    psi: input.resources.psi ?? ZERO_HOST_PSI,
    activeRuns: Math.max(0, Math.floor(input.activeRuns)),
    uiActive: input.resources.uiActive === true,
    draining: input.draining,
  };
}

export interface ClusterSchedulerShape {
  readonly localSnapshot: Effect.Effect<HostNodeSnapshot>;
  readonly clusterSnapshots: (
    scope: McpInvocationContext.McpInvocationScope,
  ) => Effect.Effect<ReadonlyArray<HostNodeSnapshot>>;
  readonly chooseHost: (
    scope: McpInvocationContext.McpInvocationScope,
    workload: PlacementWorkload,
  ) => Effect.Effect<PlacementDecision>;
  readonly chooseHostFromCache: (workload: PlacementWorkload) => Effect.Effect<PlacementDecision>;
  readonly resolveRemoteProject: (
    scope: McpInvocationContext.McpInvocationScope,
    environmentId: EnvironmentId,
    localProjectId: ProjectId,
  ) => Effect.Effect<ProjectId | null>;
  readonly setDraining: (draining: boolean) => Effect.Effect<void>;
  readonly isDraining: Effect.Effect<boolean>;
  readonly invalidateCache: Effect.Effect<void>;
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;
}

export class ClusterScheduler extends Context.Service<ClusterScheduler, ClusterSchedulerShape>()(
  "t3/scheduling/ClusterSchedulerTag/ClusterScheduler",
) {}
