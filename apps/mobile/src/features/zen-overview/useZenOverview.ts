import { zenReading } from "./zenReading";
import { useAtomValue } from "@effect/atom-react";
import {
  readInfoItems,
  undelivered,
  type ClientInfoItem,
  type ClientTurnEnd,
  type InfoItemsMachineResult,
} from "@t3tools/client-runtime/state/info-items";
import { hostFilterAdmits, hostFilterOptions } from "@t3tools/client-runtime/state/host-filter";
import {
  createZenOverviewDeriver,
  zenActionCount,
  zenUnknownHosts,
  type ZenOverview,
} from "@t3tools/client-runtime/state/zen-overview";
import {
  readZenOpenItems,
  type ZenOpenItem,
  zenOpenItemFromWire,
} from "@t3tools/client-runtime/state/zen-queue";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type InfoItemsListResult,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect, useEffectEvent, useMemo, useSyncExternalStore } from "react";

import { serverEnvironment } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";
import { readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useWorkspaceEnvironments } from "../../state/workspace";
import { useHomeListOptions } from "../home/home-list-options";
import { createItemReporter, type ItemReport } from "./zenSeen";

const NO_ENVIRONMENTS: ReadonlyArray<EnvironmentId> = [];

interface ZenSourceData {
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
const zenSourcesAtom = Atom.family((key: string) => {
  let previous: { readonly signature: string; readonly data: ZenSourceData } | null = null;
  return Atom.make((get): ZenSourceData => {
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
                items: result.value.items.map((item) => zenOpenItemFromWire(environmentId, item)),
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
    const data: ZenSourceData = {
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

// Etas and ages pass on the clock, so the overview is read again every half minute.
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

/** Wall-clock time that moves on the overview's tick, so rendering stays pure. */
export function useZenNow(): number {
  return useSyncExternalStore(subscribeTick, () => now);
}

const zenNowAtom = Atom.make((get) => {
  get.addFinalizer(subscribeTick(() => get.setSelf(now)));
  return now;
});

type MachineEntry = { readonly environmentId: EnvironmentId; readonly connectionState: string };

/** The key `zenSourcesAtom` reads a set of machines by. */
const machinesKey = (environments: ReadonlyArray<MachineEntry>) =>
  environments
    .map(
      ({ environmentId, connectionState }) =>
        `${environmentId}:${connectionState === "connected" ? 1 : 0}`,
    )
    .sort()
    .join("\n");

/**
 * The overview of the machines a key names, derived once per change of its data: the badge and
 * the overview share it, and rows that did not change stay the same objects.
 */
const zenOverviewAtom = Atom.family((key: string) => {
  const derive = createZenOverviewDeriver();
  const inView = new Set(key.split("\n").map((entry) => entry.slice(0, entry.lastIndexOf(":"))));
  let shells: ReadonlyArray<EnvironmentThreadShell> | null = null;
  let threads: ReadonlyArray<EnvironmentThreadShell> = [];
  return Atom.make((get): ZenOverview => {
    const data = get(zenSourcesAtom(key));
    const all = get(environmentThreadShells.threadShellsAtom);
    if (all !== shells) {
      shells = all;
      threads = all.filter((shell) => inView.has(shell.environmentId));
    }
    return derive({
      threads,
      openItems: data.openItems,
      infoItems: data.items,
      turnEnds: data.turnEnds,
      now: new Date(get(zenNowAtom)).toISOString(),
      // The key already names only the shown hosts.
      shown: NO_ENVIRONMENTS,
    });
  });
});

/**
 * The machines the overview reads: the ones the thread list's host filter shows, so the overview
 * and the list agree on which hosts are in view.
 */
function useZenMachines() {
  const workspaceEnvironments = useWorkspaceEnvironments();
  const options = useMemo(() => hostFilterOptions(workspaceEnvironments), [workspaceEnvironments]);
  const { options: listOptions, setSelectedEnvironmentId } = useHomeListOptions(options);
  const shownIds = listOptions.shownEnvironmentIds;
  return {
    environments: options.filter((option) => hostFilterAdmits(shownIds, option.environmentId)),
    all: options,
    hosts: { options, shown: shownIds, show: setSelectedEnvironmentId },
  };
}

// Each item goes to the server once per app run, however many screens read the stream.
const reportDelivered = createItemReporter();

/**
 * Tells each machine this device received its items, wherever the stream is read: the thread
 * list's badge keeps it open, so delivery does not wait for the overview. A machine this session
 * may not operate would refuse the mark, so it is never asked.
 */
function useReportDelivered(items: ReadonlyArray<ClientInfoItem>) {
  const markDelivered = useAtomCommand(serverEnvironment.markInfoItemsDelivered, {
    label: "info items delivered",
  });
  const send: ItemReport = async (environmentId, itemIds) =>
    (await markDelivered({ environmentId, input: { itemIds: [...itemIds] } }))._tag === "Success";
  const pending = undelivered(items);
  const pendingKey = pending.map((item) => `${item.environmentId}\n${item.itemId}`).join("\n");
  // Read when sending: an item skipped because the session is still loading goes with the next list.
  const deliver = useEffectEvent(() =>
    reportDelivered(
      pending.filter((item) =>
        readEnvironmentScope(item.environmentId, AuthOrchestrationOperateScope),
      ),
      send,
    ),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the server this device received the items
  useEffect(() => {
    if (pendingKey !== "") deliver();
  }, [pendingKey]);
}

/**
 * The Zen overview of the machines in view: every session in its section, the provider limits,
 * and the machines whose items are not known yet.
 */
export function useZenOverview() {
  const { environments, all, hosts } = useZenMachines();
  const key = machinesKey(environments);
  const data = useAtomValue(zenSourcesAtom(key));
  // Delivered is about this device receiving the items, so hidden hosts report too.
  const received = useAtomValue(zenSourcesAtom(machinesKey(all)));
  useReportDelivered(received.items);
  const overview = useAtomValue(zenOverviewAtom(key));
  const current = useZenNow();
  // A host that is offline or has not answered is unknown, never shown as having nothing.
  const unknown = zenUnknownHosts({ notLoaded: data.unknown, options: all, shown: hosts.shown });
  return {
    overview,
    items: data.items,
    hosts,
    unknownMachines: unknown.map(
      (id) => all.find((option) => option.environmentId === id)?.label ?? id,
    ),
    now: current,
  };
}

/** Sessions Zen walks through on start, for the entry button's badge. */
export function useZenStartCount(): number {
  return useZenOverview().overview.start;
}

export function useZenActionCount() {
  const { environments } = useZenMachines();
  const overview = useAtomValue(zenOverviewAtom(machinesKey(environments)));
  const { cursor } = useSyncExternalStore(zenReading.subscribe, zenReading.snapshot);
  return zenActionCount(overview.sections, new Set(cursor.later));
}
