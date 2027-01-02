import {
  defaultMaxConcurrentRuns,
  type HostNodeRole,
  type HostNodeSnapshot,
  type HostSeatGroup,
  ZERO_HOST_PSI,
} from "@t3tools/contracts/environment";
import { type EnvironmentId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import { type ServerProvider } from "@t3tools/contracts/server";
import { type ServerSettings } from "@t3tools/contracts/settings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Scope from "effect/Scope";

import { memoryStartLimit } from "../orchestration-v2/hostHealth.ts";
import { ConnectingTurns } from "./RunPlacement.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import type { PlacementDecision, PlacementWorkload } from "./ClusterPlacement.ts";

export const makeHostWork = Effect.all([
  Effect.serviceOption(SqlClient.SqlClient),
  Effect.serviceOption(ConnectingTurns),
]).pipe(
  Effect.map(([sqlOption, connecting]) =>
    Option.match(sqlOption, {
      onNone: () => Effect.succeed({ activeRuns: 0, occupiedTurns: 0 }),
      onSome: (sql) => {
        let workerColumn = false;
        let capacityColumn = false;
        return Effect.gen(function* () {
          // A forwarded job has an origin receipt and a worker row. Only the
          // worker consumes local capacity. The jobs layer upgrades old tables
          // during activation, so check again until the column is present.
          let jobs = sql`0`;
          if (!workerColumn || !capacityColumn) {
            const columns = yield* sql<{ name: string }>`PRAGMA table_info(t3_jobs)`;
            capacityColumn = columns.some(({ name }) => name === "capacity_json");
            workerColumn = columns.some(({ name }) => name === "worker_environment_id");
            if (columns.length) jobs = sql`(SELECT COUNT(*) FROM t3_jobs WHERE state = 'running')`;
          }
          if (workerColumn)
            jobs = sql`(SELECT COUNT(*) FROM t3_jobs WHERE state = 'running' AND worker_environment_id IS NULL ${capacityColumn ? sql`AND capacity_json IS NULL` : sql``})`;
          // A connection can already have its running row. Count the union once,
          // including starts whose projection has not yet caught up.
          const starting = Option.isSome(connecting) ? [...connecting.value] : [];
          const running = starting.length
            ? sql`status = 'running' AND run_id NOT IN ${sql.in(starting)}`
            : sql`status = 'running'`;
          // SQLite matches the partial recovery index only with this order of statuses.
          const rows = yield* sql<{ readonly count: number; readonly running: number }>`
            SELECT COUNT(*) + ${jobs} AS count, COUNT(*) FILTER (WHERE ${running}) AS running
            FROM orchestration_v2_projection_runs
            WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
              AND (status <> 'queued' OR json_extract(payload_json, '$.queueHeld') IS NOT 1)`;
          return {
            activeRuns: Number(rows[0]!.count),
            occupiedTurns: Number(rows[0]!.running) + starting.length,
          };
        }).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Unable to count local work", { cause }).pipe(
              Effect.as({ activeRuns: undefined, occupiedTurns: undefined }),
            ),
          ),
        );
      },
    }),
  ),
);

export const referencesLocalPath = (text: string) =>
  /(?:^|[\s("'=`])(?:file:\/\/|~?\/[\w.-]+\/|[A-Za-z]:[\\/])/.test(text);

const GIB = 1024 ** 3;

function inferRolesFromLegacyLabels(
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
  return provider.auth.status === "authenticated";
}

function usableProvidersOf(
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
    | "providerInstances"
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
  readonly loadAverage?: number | undefined;
  readonly activeRuns: number | undefined;
  readonly occupiedTurns?: number | undefined;
  readonly draining: boolean;
  readonly providers?: ReadonlyArray<UsableProviderSeatInput> | undefined;
}): HostNodeSnapshot {
  const cores = Math.max(1, Math.floor(input.resources.cpuCount));
  const roles =
    input.settings.hostRoles.length > 0
      ? input.settings.hostRoles
      : inferRolesFromLegacyLabels(input.label, input.settings);
  // Undeclared means no placement: never guess a group for a host. Eligibility
  // follows the declared groups only; which seats are signed in never narrows them.
  const seatGroups: ReadonlyArray<HostSeatGroup> = input.settings.hostSeatGroups;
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
      ? {
          usableProviders: [...usableProvidersOf(input.providers)],
          usableProviderInstances: input.providers
            .filter(isUsableProviderSeat)
            .map((p) => p.instanceId),
          unknownProviderSeats: input.providers
            .filter((p) => p.enabled && p.installed && p.auth.status === "unknown")
            .map((p) => p.instanceId),
        }
      : {}),
    maxConcurrentRuns,
    placementReceipts: true,
    sampledAtMs: Math.max(0, Math.floor(input.resources.sampledAt)),
    cores,
    ...(input.loadAverage === undefined ? {} : { loadAverage: input.loadAverage }),
    cpuUsedPercent,
    memTotalGiB,
    memAvailableGiB,
    psi: input.resources.psi ?? ZERO_HOST_PSI,
    activeRuns: Math.max(0, Math.floor(input.activeRuns ?? 0)),
    ...(input.occupiedTurns === undefined
      ? {}
      : {
          availableTurnSlots: Math.max(
            0,
            Math.min(maxConcurrentRuns, memoryStartLimit(input.resources.availableMemoryBytes)) -
              input.occupiedTurns,
          ),
        }),
    uiActive: input.resources.uiActive === true,
    draining: input.draining || input.activeRuns === undefined,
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
