import { useAtomValue } from "@effect/atom-react";
import {
  deriveStatusChips,
  readInfoItems,
  requestsView,
  type ClientInfoItem,
  type ClientTurnEnd,
  type InfoItemsMachineResult,
} from "@t3tools/client-runtime/state/info-items";
import { readZenOpenItems, type ZenOpenItem } from "@t3tools/client-runtime/state/zen-queue";
import type { EnvironmentId, InfoItemsListResult } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useSyncExternalStore } from "react";

import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";

const NO_ENVIRONMENTS: ReadonlyArray<EnvironmentId> = [];

interface RequestsData {
  readonly openItems: ReadonlyArray<ZenOpenItem>;
  readonly items: ReadonlyArray<ClientInfoItem>;
  readonly turnEnds: ReadonlyArray<ClientTurnEnd>;
  /** Connected machines whose requests or info items are not known. */
  readonly unknown: ReadonlyArray<EnvironmentId>;
}

// What each machine listed last, kept across reconnects so its cards stay on screen.
let lastKnownOpenItems: ReadonlyMap<EnvironmentId, ReadonlyArray<ZenOpenItem>> = new Map();
let lastKnownInfo: ReadonlyMap<EnvironmentId, InfoItemsListResult> = new Map();

/**
 * Open requests and info items of every known machine, keyed by `id:1` for a connected machine
 * and `id:0` for one that is not. A stream that fails or has not answered is unknown, never empty.
 */
const requestsAtom = Atom.family((key: string) => {
  let previous: { readonly signature: string; readonly data: RequestsData } | null = null;
  return Atom.make((get): RequestsData => {
    const machines = key
      .split("\n")
      .filter(Boolean)
      .map((entry) => ({
        environmentId: entry.slice(0, entry.lastIndexOf(":")) as EnvironmentId,
        connected: entry.endsWith(":1"),
      }));
    const open = readZenOpenItems({
      lastKnown: lastKnownOpenItems,
      machines: machines.map(({ environmentId, connected }) => {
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
                  waitUntil: item.waitUntil ?? null,
                  waitingFor: item.waitingFor ?? null,
                })),
                complete: result.value.items.length >= result.value.total,
              }
            : AsyncResult.isFailure(result)
              ? { _tag: "failed" as const }
              : { _tag: "waiting" as const },
        };
      }),
    });
    lastKnownOpenItems = open.lastKnown;
    const info = readInfoItems({
      lastKnown: lastKnownInfo,
      machines: machines.map(({ environmentId, connected }) => {
        if (!connected) return { environmentId, result: { _tag: "waiting" } };
        const result = get(serverEnvironment.infoItemsLive({ environmentId, input: {} }));
        const machine: InfoItemsMachineResult = AsyncResult.isSuccess(result)
          ? { _tag: "loaded", result: result.value }
          : AsyncResult.isFailure(result)
            ? { _tag: "failed" }
            : { _tag: "waiting" };
        return { environmentId, result: machine };
      }),
    });
    lastKnownInfo = info.lastKnown;
    const connected = new Set(
      machines.filter((machine) => machine.connected).map((m) => m.environmentId),
    );
    const unknown = [...new Set([...open.unknown, ...info.unknown])].filter((id) =>
      connected.has(id),
    );
    const data: RequestsData = {
      openItems: open.items,
      items: info.items,
      turnEnds: info.turnEnds,
      unknown: unknown.length === 0 ? NO_ENVIRONMENTS : unknown,
    };
    // Streams resend whole lists; an unchanged list keeps its identity so the cards stay put.
    const signature = JSON.stringify(data);
    if (previous?.signature === signature) return previous.data;
    previous = { signature, data };
    return data;
  });
});

// Etas pass on the clock, so the strip is read again every half minute.
const TICK_MS = 30_000;
let now = Date.now();
const tickListeners = new Set<() => void>();
let tickTimer: ReturnType<typeof setInterval> | undefined;
function subscribeTick(listener: () => void) {
  tickListeners.add(listener);
  tickTimer ??= setInterval(() => {
    now = Date.now();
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

/** Wall-clock time that moves on the strip's tick, so rendering stays pure. */
export function useRequestsNow(): number {
  return useSyncExternalStore(subscribeTick, () => now);
}

export function useRequests() {
  const { environments } = useEnvironments();
  const data = useAtomValue(
    requestsAtom(
      environments
        .map(
          ({ environmentId, connection }) =>
            `${environmentId}:${connection.phase === "connected" ? 1 : 0}`,
        )
        .sort()
        .join("\n"),
    ),
  );
  const current = useRequestsNow();
  const labels = new Map(
    environments.map((environment) => [environment.environmentId, environment.label]),
  );
  return {
    items: data.items,
    view: requestsView(data),
    chips: deriveStatusChips(data.items, current),
    unknownMachines: data.unknown.map((id) => labels.get(id) ?? id),
    now: current,
  };
}
