import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import {
  deriveZenQueue,
  readZenOpenItems,
  type ZenItem,
  type ZenOpenItem,
} from "@t3tools/client-runtime/state/zen-queue";
import { AsyncResult, Atom } from "effect/reactivity";
import { useSyncExternalStore } from "react";

import { useConnectedEnvironmentIds, useEnvironments } from "~/state/environments";
import { useProjects, useVisibleThreadShells } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import type { ZenConnection } from "./ZenTopBar";
import { liveZenHandled, visibleZenItems } from "./zen.logic";
import { useZenStore } from "./zenStore";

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
                items: result.value.items.map((item): ZenOpenItem => ({
                  environmentId,
                  itemId: item.itemId,
                  text: item.text,
                  askerThreadId: item.askerThreadId,
                  blockedOnThreadId: item.blockedOnThreadId,
                  createdAt: item.createdAt,
                  lastProgressAt: item.lastProgressAt,
                  lastNote: item.lastNote,
                })),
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
        return old.itemId === item.itemId && old.lastProgressAt === item.lastProgressAt;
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
  readonly items: ReadonlyArray<ZenItem>;
  /** Every item the server lists, handled ones included, so a vanished item can be told apart. */
  readonly liveKeys: ReadonlySet<string>;
  /** Requests answered here whose thread still asks. */
  readonly handled: ReadonlySet<string>;
  readonly threads: ReadonlyMap<string, EnvironmentThreadShell>;
  readonly projects: ReadonlyMap<string, EnvironmentProject>;
  readonly connection: ZenConnection;
  readonly connectedEnvironmentIds: ReadonlySet<EnvironmentId>;
  /** Connected machines whose open requests are not known, by name. */
  readonly unknownMachines: ReadonlyArray<string>;
}

export function useZenQueue(): ZenQueueState {
  const shells = useVisibleThreadShells();
  const projectList = useProjects();
  const connectedIds = useConnectedEnvironmentIds();
  const { environments } = useEnvironments();
  const connectedSet = new Set(connectedIds);
  const open = useAtomValue(
    openItemsAtom(
      environments
        .map(({ environmentId }) => `${environmentId}:${connectedSet.has(environmentId) ? 1 : 0}`)
        .sort()
        .join("\n"),
    ),
  );
  const now = useZenNow();
  const marks = useZenStore((state) => state.handled);
  const currentKey = useZenStore((state) => state.currentKey);
  const queue = deriveZenQueue({ threads: shells, openItems: open.items, now });
  const handled = liveZenHandled(
    marks,
    new Set(
      shells
        .filter((shell) => shell.hasPendingApprovals || shell.hasPendingUserInput)
        .map((shell) => `${shell.environmentId}:${shell.id}`),
    ),
  );
  const items = visibleZenItems(queue, handled, currentKey);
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
    handled,
    threads,
    projects,
    connection,
    connectedEnvironmentIds: connectedSet,
    unknownMachines: open.unknown.map(
      (id) => environments.find((environment) => environment.environmentId === id)?.label ?? id,
    ),
  };
}
