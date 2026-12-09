import { minuteTick } from "@t3tools/client-runtime/clock";
import {
  type ClientInfoItem,
  type ClientTurnEnd,
  readInfoItems,
  undelivered,
} from "@t3tools/client-runtime/state/info-items";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { createZenOverviewDeriver } from "@t3tools/client-runtime/state/zen-overview";
import {
  readZenOpenItems,
  type ZenOpenItem,
  zenOpenItemFromWire,
} from "@t3tools/client-runtime/state/zen-queue";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type InfoItemId,
  type InfoItemsListResult,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { preferencesAtom } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { readEnvironmentScope, serverEnvironment } from "../../state/server.ts";
import { workspaceConnections } from "../../state/threadList.ts";
import { environmentThreadShells } from "../../state/threads.ts";

const allMachinesAtom = Atom.make((get) =>
  get(workspaceConnections.environmentsAtom)
    .filter((environment) => environment.isEnabled)
    .map((environment) => ({
      environmentId: environment.environmentId,
      label: environment.environmentLabel,
      connected: environment.connectionState === "connected",
    })),
);

/**
 * The host the thread list is filtered to, or null for every host. The overview reads the same
 * saved filter, so the hosts it shows are the ones the list shows; a filter naming a host that
 * is no longer enabled reads as no filter, as the list treats it.
 */
export const hostFilterAtom = Atom.make((get) => {
  const saved = get(preferencesAtom).threadListFilters.environmentId;
  if (saved === null) return null;
  const machine = get(allMachinesAtom).find((entry) => entry.environmentId === saved);
  return machine === undefined
    ? null
    : { environmentId: machine.environmentId, label: machine.label };
});

/** The hosts the overview shows: the filtered one, or every enabled host. */
const shownHostsAtom = Atom.make((get) => {
  const filter = get(hostFilterAtom);
  return new Set(
    get(allMachinesAtom)
      .map((machine) => machine.environmentId)
      .filter((id) => filter === null || id === filter.environmentId),
  );
});

// Last lists each machine sent, kept across reconnects so nothing reads as gone meanwhile.
let lastKnownInfo: ReadonlyMap<EnvironmentId, InfoItemsListResult> = new Map();
let lastKnownOpen: ReadonlyMap<EnvironmentId, ReadonlyArray<ZenOpenItem>> = new Map();

export interface InfoItemsRead {
  readonly items: ReadonlyArray<ClientInfoItem>;
  readonly turnEnds: ReadonlyArray<ClientTurnEnd>;
  /** Machines whose info has not answered: unknown, never empty. */
  readonly unknown: ReadonlyArray<EnvironmentId>;
}

/** What agents told the user, across every enabled machine. */
export const infoItemsAtom = Atom.make((get): InfoItemsRead => {
  const machines = get(allMachinesAtom).map(({ environmentId, connected }) => {
    if (!connected) return { environmentId, result: { _tag: "waiting" as const } };
    const result = get(serverEnvironment.infoItemsLive({ environmentId, input: {} }));
    return {
      environmentId,
      result: AsyncResult.isSuccess(result)
        ? { _tag: "loaded" as const, result: result.value }
        : AsyncResult.isFailure(result)
          ? { _tag: "failed" as const }
          : { _tag: "waiting" as const },
    };
  });
  const read = readInfoItems({ machines, lastKnown: lastKnownInfo });
  lastKnownInfo = read.lastKnown;
  return { items: read.items, turnEnds: read.turnEnds, unknown: read.unknown };
});

/** The user's open requests, across every enabled machine. */
const openItemsAtom = Atom.make((get) => {
  const machines = get(allMachinesAtom).map(({ environmentId, connected }) => {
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
  const read = readZenOpenItems({ machines, lastKnown: lastKnownOpen });
  lastKnownOpen = read.lastKnown;
  return { items: read.items, unknown: read.unknown };
});

/** Shown hosts whose items have not loaded: unknown, never read as having none. */
export const unknownHostsAtom = Atom.make((get) => {
  const hosts = get(shownHostsAtom);
  return [...new Set([...get(infoItemsAtom).unknown, ...get(openItemsAtom).unknown])].filter((id) =>
    hosts.has(id),
  );
});

/** Each enabled machine's label, for the notice naming machines not loaded yet. */
export const machineLabelsAtom = Atom.make(
  (get) => new Map(get(allMachinesAtom).map((machine) => [machine.environmentId, machine.label])),
);

/** The wall clock to the minute, as an ISO instant: snoozes and overdue etas move with it. */
const minuteNowAtom = Atom.make((get) => {
  const read = () => `${minuteTick.getSnapshot()}:00.000Z`;
  get.addFinalizer(minuteTick.subscribe(() => get.setSelf(read())));
  return read();
});

/** One input of the overview narrowed to the shown hosts, kept while neither changes. */
function shownList<A extends { readonly environmentId: EnvironmentId }>() {
  let last: {
    list: ReadonlyArray<A>;
    hosts: ReadonlySet<EnvironmentId>;
    shown: ReadonlyArray<A>;
  } | null = null;
  return (list: ReadonlyArray<A>, hosts: ReadonlySet<EnvironmentId>) => {
    if (last?.list !== list || last.hosts !== hosts) {
      last = { list, hosts, shown: list.filter((entry) => hosts.has(entry.environmentId)) };
    }
    return last.shown;
  };
}

const deriveOverview = createZenOverviewDeriver();
const shownThreads = shownList<Parameters<typeof deriveOverview>[0]["threads"][number]>();
const shownOpen = shownList<Parameters<typeof deriveOverview>[0]["openItems"][number]>();
const shownInfo = shownList<ClientInfoItem>();
const shownTurnEnds = shownList<ClientTurnEnd>();

/**
 * Every session of the filtered hosts in the section its strongest item puts it in, derived once
 * per change of its data, with rows that did not change kept as the same objects.
 */
export const zenOverviewAtom = Atom.make((get) => {
  const hosts = get(shownHostsAtom);
  const info = get(infoItemsAtom);
  return deriveOverview({
    threads: shownThreads(get(environmentThreadShells.threadShellsAtom), hosts),
    openItems: shownOpen(get(openItemsAtom).items, hosts),
    infoItems: shownInfo(info.items, hosts),
    turnEnds: shownTurnEnds(info.turnEnds, hosts),
    now: get(minuteNowAtom),
  });
});

/** Sessions Zen walks through first: what needs the user and results not read yet. */
export const zenStartCountAtom = Atom.map(zenOverviewAtom, (overview) => overview.start);

/** Answers sent and not yet reflected by the server, by item: the card shows them pending. */
export const pendingAnswersAtom = Atom.make<ReadonlyMap<InfoItemId, string>>(new Map()).pipe(
  Atom.keepAlive,
);

// Each id goes to the server once per app run; the server's own state then answers.
const sentDelivered = new Set<string>();
const sentSeen = new Set<string>();

function sendOnce(
  sent: Set<string>,
  items: ReadonlyArray<Pick<ClientInfoItem, "environmentId" | "itemId">>,
  command: typeof serverEnvironment.markInfoItemsDelivered,
) {
  const byMachine = new Map<EnvironmentId, InfoItemId[]>();
  for (const item of items) {
    const key = `${item.environmentId}\n${item.itemId}`;
    if (sent.has(key)) continue;
    // A session without operate scope cannot mark; its marks would only fail.
    if (!readEnvironmentScope(item.environmentId, AuthOrchestrationOperateScope)) continue;
    sent.add(key);
    byMachine.set(item.environmentId, [...(byMachine.get(item.environmentId) ?? []), item.itemId]);
  }
  for (const [environmentId, itemIds] of byMachine) {
    for (let start = 0; start < itemIds.length; start += 200) {
      const batch = itemIds.slice(start, start + 200);
      void runAtomCommand(appAtomRegistry, command, {
        environmentId,
        input: { itemIds: batch },
      }).then((result) => {
        // A failed mark may go again on the next read.
        if (result._tag === "Failure") {
          for (const itemId of batch) sent.delete(`${environmentId}\n${itemId}`);
        }
      });
    }
  }
}

/** Tells each machine this device received its new items. */
export function markReceived(items: ReadonlyArray<ClientInfoItem>) {
  sendOnce(sentDelivered, undelivered(items), serverEnvironment.markInfoItemsDelivered);
}

export function markSeen(items: ReadonlyArray<Pick<ClientInfoItem, "environmentId" | "itemId">>) {
  sendOnce(sentSeen, items, serverEnvironment.markInfoItemsSeen);
}
