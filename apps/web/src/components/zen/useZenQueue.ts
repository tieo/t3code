import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import {
  deriveZenQueue,
  type ZenItem,
  type ZenOpenItem,
} from "@t3tools/client-runtime/state/zen-queue";
import { AsyncResult, Atom } from "effect/reactivity";
import { useSyncExternalStore } from "react";

import { useConnectedEnvironmentIds, useEnvironments } from "~/state/environments";
import { useProjects, useVisibleThreadShells } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import type { ZenConnection } from "./ZenTopBar";
import { useZenStore } from "./zenStore";

const NO_OPEN_ITEMS: ReadonlyArray<ZenOpenItem> = [];

/**
 * Open items of every connected machine. A machine whose server has no open items (an older
 * release) answers the subscription with an error; it then simply adds none.
 */
const openItemsAtom = Atom.family((key: string) => {
  let previous: ReadonlyArray<ZenOpenItem> = NO_OPEN_ITEMS;
  return Atom.make((get) => {
    const next = key
      .split("\n")
      .filter(Boolean)
      .flatMap((environmentId) => {
        const result = get(
          serverEnvironment.openItemsLive({
            environmentId: environmentId as EnvironmentId,
            input: {},
          }),
        );
        if (!AsyncResult.isSuccess(result)) return [];
        return result.value.items.map((item): ZenOpenItem => ({
          environmentId: environmentId as EnvironmentId,
          itemId: item.itemId,
          text: item.text,
          askerThreadId: item.askerThreadId,
          blockedOnThreadId: item.blockedOnThreadId,
          createdAt: item.createdAt,
          lastProgressAt: item.lastProgressAt,
          lastNote: item.lastNote,
        }));
      });
    if (
      next.length === previous.length &&
      next.every((item, index) => {
        const old = previous[index]!;
        return old.itemId === item.itemId && old.lastProgressAt === item.lastProgressAt;
      })
    )
      return previous;
    previous = next.length === 0 ? NO_OPEN_ITEMS : next;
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
  readonly items: ReadonlyArray<ZenItem>;
  /** Every item the server lists, handled ones included, so a vanished item can be told apart. */
  readonly liveKeys: ReadonlySet<string>;
  readonly threads: ReadonlyMap<string, EnvironmentThreadShell>;
  readonly projects: ReadonlyMap<string, EnvironmentProject>;
  readonly connection: ZenConnection;
  readonly connectedEnvironmentIds: ReadonlySet<EnvironmentId>;
}

export function useZenQueue(): ZenQueueState {
  const shells = useVisibleThreadShells();
  const projectList = useProjects();
  const connectedIds = useConnectedEnvironmentIds();
  const { environments } = useEnvironments();
  const openItems = useAtomValue(openItemsAtom([...connectedIds].sort().join("\n")));
  const now = useZenNow();
  const handled = useZenStore((state) => state.handled);
  const queue = deriveZenQueue({ threads: shells, openItems, now });
  const items = queue.filter((item) => handled[item.key] !== true);
  const liveKeys = new Set(queue.map((item) => item.key));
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
    liveKeys,
    threads,
    projects,
    connection,
    connectedEnvironmentIds: new Set(connectedIds),
  };
}
