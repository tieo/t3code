import {
  defaultMaxConcurrentRuns,
  type EnvironmentId,
  type HostNodeRole,
  type HostNodeSnapshot,
  type HostSeatGroup,
  type ProjectId,
  type ServerSettings,
  ZERO_HOST_PSI,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { EnvironmentToolkit } from "../mcp/toolkits/environment/tools.ts";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import {
  chooseHost as chooseHostPure,
  type PlacementDecision,
  type PlacementWorkload,
} from "./ClusterPlacement.ts";

const GIB = 1024 ** 3;
const CLUSTER_CACHE_TTL_MS = 5_000;
const PEER_SNAPSHOT_TIMEOUT = "3 seconds";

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
  "t3/scheduling/ClusterScheduler",
) {}

interface CachedPeerSnapshots {
  readonly sampledAtMs: number;
  readonly peers: ReadonlyArray<HostNodeSnapshot>;
}

const make = Effect.gen(function* () {
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const hostResources = yield* HostResources.HostResources;
  const settingsService = yield* ServerSettingsService.ServerSettingsService;
  const links = yield* PeerLinks.PeerLinks;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const projects = yield* ProjectService.ProjectService;
  const repositoryIdentities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const sqlOption = yield* Effect.serviceOption(SqlClient.SqlClient);

  const drainingRef = yield* Ref.make(false);
  const peerCacheRef = yield* Ref.make<CachedPeerSnapshots | null>(null);

  const activeRunsCount = Option.match(sqlOption, {
    onNone: () => Effect.succeed(0),
    onSome: (sql) =>
      Effect.all(
        [
          sql<{
            readonly count: number;
          }>`SELECT COUNT(*) AS count FROM orchestration_v2_projection_runs WHERE status IN ('preparing', 'starting', 'running', 'waiting', 'queued')`.pipe(
            Effect.map((rows) => Number(rows[0]?.count ?? 0)),
            Effect.orElseSucceed(() => 0),
          ),
          sql<{
            readonly count: number;
          }>`SELECT COUNT(*) AS count FROM t3_jobs WHERE state = 'running'`.pipe(
            Effect.map((rows) => Number(rows[0]?.count ?? 0)),
            Effect.orElseSucceed(() => 0),
          ),
        ],
        { concurrency: "unbounded" },
      ).pipe(Effect.map(([runs, jobs]) => runs + jobs)),
  });

  const localSnapshot: Effect.Effect<HostNodeSnapshot> = Effect.gen(function* () {
    const [descriptor, settings, resources, activeRuns, draining] = yield* Effect.all(
      [
        environment.getDescriptor,
        settingsService.getSettings.pipe(Effect.orDie),
        hostResources.read,
        activeRunsCount,
        Ref.get(drainingRef),
      ],
      { concurrency: "unbounded" },
    );
    return buildLocalHostNodeSnapshot({
      environmentId: descriptor.environmentId,
      label: descriptor.label,
      settings,
      resources,
      activeRuns,
      draining,
    });
  });

  const synthesizePeerSnapshot = (
    peerId: EnvironmentId,
    read: {
      readonly label: string;
      readonly machine?: {
        readonly pressure: { readonly memory: string; readonly cpu: string };
        readonly cpuCount: number;
        readonly cpuUsedPercent: number | null;
        readonly memoryAvailableGb: number;
        readonly memoryTotalGb: number;
      };
      readonly node?: HostNodeSnapshot;
    },
    localSettings: ServerSettings,
    nowMs: number,
  ): HostNodeSnapshot | null => {
    if (read.node !== undefined) {
      return read.node;
    }
    const machine = read.machine;
    if (machine === undefined) return null;
    const cores = Math.max(1, Math.floor(machine.cpuCount));
    const memSevere = machine.pressure.memory === "severe";
    const memElevated = machine.pressure.memory === "elevated";
    const cpuElevated = machine.pressure.cpu === "elevated" || machine.pressure.cpu === "severe";
    return {
      environmentId: peerId,
      ...(read.label.trim() !== "" ? { label: read.label.trim() } : {}),
      roles: [...inferRolesFromLegacyLabels(read.label, localSettings)],
      capabilities: { gpu: "none", emulator: false, nixBuilder: false },
      seatGroups: ["personal"],
      maxConcurrentRuns: defaultMaxConcurrentRuns(cores),
      sampledAtMs: nowMs,
      cores,
      cpuUsedPercent: machine.cpuUsedPercent ?? 0,
      memTotalGiB: Math.max(0, Math.round((machine.memoryTotalGb / 1.073741824) * 100) / 100),
      memAvailableGiB: Math.max(
        0,
        Math.round((machine.memoryAvailableGb / 1.073741824) * 100) / 100,
      ),
      psi: {
        cpu: { some10: cpuElevated ? 25 : 0, full10: 0 },
        memory: { some10: memElevated ? 10 : memSevere ? 20 : 0, full10: memSevere ? 12 : 0 },
        io: { some10: 0, full10: 0 },
      },
      activeRuns: 0,
      uiActive: false,
      draining: false,
    };
  };

  const clusterSnapshots: ClusterSchedulerShape["clusterSnapshots"] = Effect.fn(
    "ClusterScheduler.clusterSnapshots",
  )(function* (scope) {
    const [local, nowMs, cached, linked, localSettings] = yield* Effect.all(
      [
        localSnapshot,
        Clock.currentTimeMillis,
        Ref.get(peerCacheRef),
        links.list.pipe(Effect.orElseSucceed(() => [])),
        settingsService.getSettings.pipe(Effect.orDie),
      ],
      { concurrency: "unbounded" },
    );
    const peerIds = linked
      .map((link) => link.environmentId)
      .filter((environmentId) => environmentId !== local.environmentId);
    if (peerIds.length === 0) {
      return [local];
    }
    if (cached !== null && nowMs - cached.sampledAtMs <= CLUSTER_CACHE_TTL_MS) {
      return [local, ...cached.peers];
    }
    const fetched = yield* Effect.forEach(
      peerIds,
      (peerId) =>
        forwarding
          .call(scope, EnvironmentToolkit.tools.t3_environment_read, peerId, {
            environmentId: peerId,
          })
          .pipe(
            Effect.timeoutOption(PEER_SNAPSHOT_TIMEOUT),
            Effect.map((result) =>
              result._tag === "Some"
                ? synthesizePeerSnapshot(peerId, result.value, localSettings, nowMs)
                : null,
            ),
            Effect.orElseSucceed(() => null),
          ),
      { concurrency: "unbounded" },
    );
    const peers = fetched.filter((node): node is HostNodeSnapshot => node !== null);
    yield* Ref.set(peerCacheRef, { sampledAtMs: nowMs, peers });
    return [local, ...peers];
  });

  const chooseHost: ClusterSchedulerShape["chooseHost"] = Effect.fn("ClusterScheduler.chooseHost")(
    function* (scope, workload) {
      const [nodes, nowMs] = yield* Effect.all([clusterSnapshots(scope), Clock.currentTimeMillis], {
        concurrency: "unbounded",
      });
      return chooseHostPure(workload, nodes, nowMs);
    },
  );

  const chooseHostFromCache: ClusterSchedulerShape["chooseHostFromCache"] = Effect.fn(
    "ClusterScheduler.chooseHostFromCache",
  )(function* (workload) {
    const [local, cached, nowMs] = yield* Effect.all(
      [localSnapshot, Ref.get(peerCacheRef), Clock.currentTimeMillis],
      { concurrency: "unbounded" },
    );
    const nodes = cached === null ? [local] : [local, ...cached.peers];
    return chooseHostPure(workload, nodes, nowMs);
  });

  const resolveRemoteProject: ClusterSchedulerShape["resolveRemoteProject"] = Effect.fn(
    "ClusterScheduler.resolveRemoteProject",
  )(function* (scope, environmentId, localProjectId) {
    const here = yield* projects.getById(localProjectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    const key =
      here === undefined
        ? undefined
        : (yield* repositoryIdentities
            .resolve(here.workspaceRoot)
            .pipe(Effect.orElseSucceed(() => null)))?.canonicalKey;
    if (key === undefined) return null;
    let cursor: number | null = 0;
    while (cursor !== null) {
      const page: {
        readonly projects: ReadonlyArray<{
          readonly id: ProjectId;
          readonly repositoryIdentity?: { readonly canonicalKey: string } | null | undefined;
        }>;
        readonly nextCursor: number | null;
      } = yield* forwarding
        .call(scope, ProjectToolkit.tools.t3_project_list, environmentId, {
          cursor,
          limit: 50,
        })
        .pipe(Effect.orElseSucceed(() => ({ projects: [], nextCursor: null })));
      const match = page.projects.find(
        (project) => project.repositoryIdentity?.canonicalKey === key,
      );
      if (match !== undefined) return match.id;
      cursor = page.nextCursor;
    }
    return null;
  });

  const invalidateCache = Ref.set(peerCacheRef, null);

  const start: ClusterSchedulerShape["start"] = () =>
    forkParked(
      hostResources.pressure.pipe(
        Stream.runForEach(() => invalidateCache),
        Effect.ignoreCause({ log: true }),
      ),
    );

  const setDraining = Effect.fn("ClusterScheduler.setDraining")((draining: boolean) =>
    Ref.set(drainingRef, draining),
  );

  return ClusterScheduler.of({
    localSnapshot,
    clusterSnapshots,
    chooseHost,
    chooseHostFromCache,
    resolveRemoteProject,
    setDraining,
    isDraining: Ref.get(drainingRef),
    invalidateCache,
    start,
  });
});

export const layer = Layer.effect(ClusterScheduler, make);
