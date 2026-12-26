import { type HostNodeSnapshot } from "@t3tools/contracts/environment";
import { type ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { EnvironmentToolkit } from "../mcp/toolkits/environment/tools.ts";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { underPressure, PressureHoldTime } from "./RunPlacement.ts";
import { chooseHost as chooseHostPure } from "./ClusterPlacement.ts";
import {
  makeActiveRunsCount,
  buildLocalHostNodeSnapshot,
  ClusterScheduler,
  type ClusterSchedulerShape,
} from "./ClusterSchedulerTag.ts";

export { ClusterScheduler };
export type { ClusterSchedulerShape };

const CLUSTER_CACHE_TTL_MS = 5_000;
const PEER_SNAPSHOT_TIMEOUT = "3 seconds";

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
  const providerRegistryOption = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const refresh = yield* Semaphore.make(1);
  const activeRunsCount = yield* makeActiveRunsCount;
  const pressureHoldTime = yield* PressureHoldTime;

  const probes = yield* HostResources.HostSystemProbes;
  const drainingRef = yield* Ref.make(false);
  const peerCacheRef = yield* Ref.make<CachedPeerSnapshots | null>(null);

  const localSnapshot: Effect.Effect<HostNodeSnapshot> = Effect.gen(function* () {
    const [descriptor, settings, resources, activeRuns, draining, pressure, providers] =
      yield* Effect.all(
        [
          environment.getDescriptor,
          settingsService.getSettings.pipe(Effect.orDie),
          hostResources.read,
          activeRunsCount,
          Ref.get(drainingRef),
          underPressure(pressureHoldTime),
          Option.match(providerRegistryOption, {
            onNone: () => Effect.undefined,
            onSome: (registry) => registry.getProviders.pipe(Effect.orElseSucceed(() => undefined)),
          }),
        ],
        { concurrency: "unbounded" },
      );
    return buildLocalHostNodeSnapshot({
      environmentId: descriptor.environmentId,
      loadAverage: probes.loadavg()[0],
      label: descriptor.label,
      settings,
      resources,
      activeRuns,
      draining: draining || pressure,
      providers,
    });
  });

  const clusterSnapshots: ClusterSchedulerShape["clusterSnapshots"] = Effect.fn(
    "ClusterScheduler.clusterSnapshots",
  )(function* (scope) {
    const local = yield* localSnapshot;
    return yield* refresh.withPermits(1)(
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        const cached = yield* Ref.get(peerCacheRef);
        if (cached !== null && nowMs - cached.sampledAtMs <= CLUSTER_CACHE_TTL_MS)
          return [local, ...cached.peers];
        const linked = yield* links.names.pipe(
          Effect.catch((cause) =>
            Effect.logWarning("ClusterScheduler.links unavailable", { cause }).pipe(Effect.as([])),
          ),
        );
        const peerIds = linked
          .map((link) => link.environmentId)
          .filter((environmentId) => environmentId !== local.environmentId);
        if (peerIds.length === 0) return [local];
        const fetched = yield* Effect.forEach(
          peerIds,
          (peerId) =>
            forwarding
              .call(scope, EnvironmentToolkit.tools.t3_environment_read, peerId, {
                environmentId: peerId,
              })
              .pipe(
                Effect.timeoutOption(PEER_SNAPSHOT_TIMEOUT),
                Effect.flatMap((result) => {
                  if (Option.isSome(result) && result.value.node?.environmentId === peerId)
                    return Effect.succeed(result.value.node);
                  return Effect.logInfo("ClusterScheduler.peer skipped", {
                    peerId,
                    reason: Option.isNone(result) ? "timeout" : "missing_snapshot",
                  }).pipe(Effect.as(null));
                }),
                Effect.catch((failure) =>
                  Effect.logInfo("ClusterScheduler.peer skipped", {
                    peerId,
                    reason: failure.code,
                  }).pipe(Effect.as(null)),
                ),
              ),
          { concurrency: "unbounded" },
        );
        const peers = fetched.filter((node): node is HostNodeSnapshot => node !== null);
        yield* Ref.set(peerCacheRef, { sampledAtMs: nowMs, peers });
        return [local, ...peers];
      }),
    );
  });

  const resolveWorkloadProvider = Effect.fn("ClusterScheduler.resolveWorkloadProvider")(function* (
    workload: Parameters<ClusterSchedulerShape["chooseHost"]>[1],
  ) {
    if (workload.provider !== undefined || workload.seatId === undefined) {
      return workload;
    }
    const settings = yield* settingsService.getSettings.pipe(Effect.orElseSucceed(() => null));
    const configuredDriver = Object.entries(settings?.providerInstances ?? {}).find(
      ([id]) => id === workload.seatId,
    )?.[1].driver;
    if (configuredDriver !== undefined) {
      return { ...workload, provider: configuredDriver };
    }
    if (Option.isSome(providerRegistryOption)) {
      const providers = yield* providerRegistryOption.value.getProviders.pipe(
        Effect.orElseSucceed(() => []),
      );
      const matched = providers.find((provider) => provider.instanceId === workload.seatId);
      if (matched !== undefined) {
        return { ...workload, provider: matched.driver };
      }
    }
    return workload;
  });

  const chooseHost: ClusterSchedulerShape["chooseHost"] = Effect.fn("ClusterScheduler.chooseHost")(
    function* (scope, workload) {
      const [resolvedWorkload, nodes, nowMs] = yield* Effect.all(
        [resolveWorkloadProvider(workload), clusterSnapshots(scope), Clock.currentTimeMillis],
        { concurrency: "unbounded" },
      );
      return chooseHostPure(resolvedWorkload, nodes, nowMs);
    },
  );

  const chooseHostFromCache: ClusterSchedulerShape["chooseHostFromCache"] = Effect.fn(
    "ClusterScheduler.chooseHostFromCache",
  )(function* (workload) {
    const [resolvedWorkload, local, cached, nowMs] = yield* Effect.all(
      [
        resolveWorkloadProvider(workload),
        localSnapshot,
        Ref.get(peerCacheRef),
        Clock.currentTimeMillis,
      ],
      { concurrency: "unbounded" },
    );
    const nodes =
      cached === null || nowMs - cached.sampledAtMs > CLUSTER_CACHE_TTL_MS
        ? [local]
        : [local, ...cached.peers];
    return chooseHostPure(resolvedWorkload, nodes, nowMs);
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
