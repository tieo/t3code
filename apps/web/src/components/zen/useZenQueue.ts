import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadDigest } from "@t3tools/contracts";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import {
  deriveZenQueueView,
  readZenOpenItems,
  type ZenItem,
  type ZenOpenItem,
  zenOpenItemFromWire,
} from "@t3tools/client-runtime/state/zen-queue";
import { AsyncResult, Atom } from "effect/reactivity";
import { useSyncExternalStore } from "react";

import { hostFilterAdmits } from "@t3tools/client-runtime/state/host-filter";

import { useHostScope } from "~/hooks/useHostScope";
import { useInfoItems } from "../infoItems/useInfoItems";
import { useConnectedEnvironmentIds, useEnvironments } from "~/state/environments";
import { useProjects, useVisibleThreadShells } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import type { ZenConnection } from "./ZenTopBar";

const NO_OPEN_ITEMS: ReadonlyArray<ZenOpenItem> = [];
const NO_ENVIRONMENTS: ReadonlyArray<EnvironmentId> = [];

// Last requests each machine listed, kept across reconnects so its items stay on screen.
let lastKnownOpenItems: ReadonlyMap<EnvironmentId, ReadonlyArray<ZenOpenItem>> = new Map();

/**
 * Open requests of every known machine, keyed by `id:1` for a connected machine and `id:0` for
 * one that is not. A connected machine whose stream fails (as on a release without open requests)
 * is unknown, never empty.
 */
const openItemsAtom = Atom.family((key: string) => {
  let previous = { items: NO_OPEN_ITEMS, unknown: NO_ENVIRONMENTS };
  return Atom.make((get) => {
    const machines = key
      .split("\n")
      .filter(Boolean)
      .map((entry) => {
        const environmentId = entry.slice(0, entry.lastIndexOf(":")) as EnvironmentId;
        const connected = entry.endsWith(":1");
        if (!connected) return { environmentId, connected, result: { _tag: "waiting" as const } };
        const result = get(serverEnvironment.openItemsLive({ environmentId, input: {} }));
        return {
          environmentId,
          connected,
          result: AsyncResult.isSuccess(result)
            ? {
                _tag: "loaded" as const,
                items: result.value.items.map((item) => zenOpenItemFromWire(environmentId, item)),
                complete: result.value.items.length >= result.value.total,
              }
            : AsyncResult.isFailure(result)
              ? { _tag: "failed" as const }
              : { _tag: "waiting" as const },
        };
      });
    const next = readZenOpenItems({ machines, lastKnown: lastKnownOpenItems });
    lastKnownOpenItems = next.lastKnown;
    const sameItems =
      next.items.length === previous.items.length &&
      next.items.every((item, index) => {
        const old = previous.items[index]!;
        return (
          old.itemId === item.itemId &&
          old.lastProgressAt === item.lastProgressAt &&
          old.waitUntil === item.waitUntil &&
          old.waitingFor === item.waitingFor
        );
      });
    const sameUnknown =
      next.unknown.length === previous.unknown.length &&
      next.unknown.every((id, index) => previous.unknown[index] === id);
    if (sameItems && sameUnknown) return previous;
    previous = {
      items: sameItems ? previous.items : next.items.length === 0 ? NO_OPEN_ITEMS : next.items,
      unknown: sameUnknown ? previous.unknown : next.unknown,
    };
    return previous;
  });
});

// Snoozes end on the clock, so the queue is read again every half minute.
const TICK_MS = 30_000;
let nowIso = new Date().toISOString();
const tickListeners = new Set<() => void>();
let tickTimer: ReturnType<typeof setInterval> | undefined;
function subscribeTick(listener: () => void) {
  tickListeners.add(listener);
  tickTimer ??= setInterval(() => {
    nowIso = new Date().toISOString();
    for (const notify of tickListeners) notify();
  }, TICK_MS);
  return () => {
    tickListeners.delete(listener);
    if (tickListeners.size === 0 && tickTimer !== undefined) {
      clearInterval(tickTimer);
      tickTimer = undefined;
    }
  };
}

/** Wall-clock time that moves on the queue's tick, so rendering stays pure. */
export function useZenNow(): string {
  return useSyncExternalStore(subscribeTick, () => nowIso);
}

export interface ZenQueueState {
  /** Every item the server lists; Zen's machine leaves out those being closed here. */
  readonly items: ReadonlyArray<ZenItem>;
  readonly threads: ReadonlyMap<string, EnvironmentThreadShell>;
  /** The latest digest of each thread, keyed `environmentId:threadId`. */
  readonly digests: ReadonlyMap<string, ThreadDigest>;
  readonly projects: ReadonlyMap<string, EnvironmentProject>;
  readonly connection: ZenConnection;
  readonly connectedEnvironmentIds: ReadonlySet<EnvironmentId>;
  /** Connected machines whose open requests are not known, by name. */
  readonly unknownMachines: ReadonlyArray<string>;
  /** The hosts the queue is narrowed to, by name; empty when it shows every host. */
  readonly hostScope: ReadonlyArray<string>;
  readonly clearHostScope: () => void;
}

/** Open requests of every known machine, and the connected machines whose requests are unknown. */
export function useOpenRequests(): {
  readonly items: ReadonlyArray<ZenOpenItem>;
  readonly unknown: ReadonlyArray<EnvironmentId>;
} {
  const connectedIds = useConnectedEnvironmentIds();
  const { environments } = useEnvironments();
  const connectedSet = new Set(connectedIds);
  return useAtomValue(
    openItemsAtom(
      environments
        .map(({ environmentId }) => `${environmentId}:${connectedSet.has(environmentId) ? 1 : 0}`)
        .sort()
        .join("\n"),
    ),
  );
}

export function useZenQueue(): ZenQueueState {
  const shells = useVisibleThreadShells();
  const projectList = useProjects();
  const connectedIds = useConnectedEnvironmentIds();
  const { environments: allEnvironments } = useEnvironments();
  const hostScope = useHostScope();
  // The sidebar's host filter narrows the queue too, so both show the same machines.
  const environments = allEnvironments.filter((environment) =>
    hostFilterAdmits(hostScope.chosen, environment.environmentId),
  );
  const connectedSet = new Set(
    connectedIds.filter((environmentId) => hostFilterAdmits(hostScope.chosen, environmentId)),
  );
  const requests = useOpenRequests();
  const open = {
    items: requests.items.filter((item) => hostFilterAdmits(hostScope.chosen, item.environmentId)),
    unknown: requests.unknown.filter((id) => hostFilterAdmits(hostScope.chosen, id)),
  };
  const now = useZenNow();
  const scopedShells =
    hostScope.chosen.length === 0
      ? shells
      : shells.filter((shell) => hostFilterAdmits(hostScope.chosen, shell.environmentId));
  const info = useInfoItems({ digests: true });
  const digests = new Map(
    info.digests.map((digest) => [`${digest.environmentId}:${digest.threadId}`, digest]),
  );
  const { items } = deriveZenQueueView({
    threads: scopedShells,
    openItems: open.items,
    infoItems: info.items,
    digests,
    now,
  });
  const threads = new Map(shells.map((shell) => [`${shell.environmentId}:${shell.id}`, shell]));
  const projects = new Map(
    projectList.map((project) => [`${project.environmentId}:${project.id}`, project]),
  );
  const phases = environments.map((environment) => environment.connection.phase);
  // One reachable machine is enough to work; an item on an unreachable one says so itself.
  const connection: ZenConnection =
    phases.length === 0 || phases.some((phase) => phase === "connected")
      ? "online"
      : phases.some((phase) => phase === "connecting" || phase === "reconnecting")
        ? "connecting"
        : "offline";
  return {
    items,
    threads,
    digests,
    projects,
    connection,
    connectedEnvironmentIds: connectedSet,
    unknownMachines: open.unknown.map(
      (id) => environments.find((environment) => environment.environmentId === id)?.label ?? id,
    ),
    hostScope: environments.flatMap((environment) =>
      hostScope.chosen.includes(environment.environmentId) ? [environment.label] : [],
    ),
    clearHostScope: () => hostScope.setChosen([]),
  };
}
