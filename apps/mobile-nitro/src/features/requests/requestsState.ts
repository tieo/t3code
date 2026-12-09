import {
  type ClientInfoItem,
  type ClientTurnEnd,
  readInfoItems,
  undelivered,
} from "@t3tools/client-runtime/state/info-items";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { readZenOpenItems, type ZenOpenItem } from "@t3tools/client-runtime/state/zen-queue";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type InfoItemId,
  type InfoItemsListResult,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { appAtomRegistry } from "../../state/registry.ts";
import { readEnvironmentScope, serverEnvironment } from "../../state/server.ts";
import { workspaceConnections } from "../../state/threadList.ts";

const enabledMachinesAtom = Atom.make((get) =>
  get(workspaceConnections.environmentsAtom)
    .filter((environment) => environment.isEnabled)
    .map((environment) => ({
      environmentId: environment.environmentId,
      label: environment.environmentLabel,
      connected: environment.connectionState === "connected",
    })),
);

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
  const machines = get(enabledMachinesAtom).map(({ environmentId, connected }) => {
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
export const openItemsAtom = Atom.make((get) => {
  const machines = get(enabledMachinesAtom).map(({ environmentId, connected }) => {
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
  });
  const read = readZenOpenItems({ machines, lastKnown: lastKnownOpen });
  lastKnownOpen = read.lastKnown;
  return { items: read.items, unknown: read.unknown };
});

/** Each enabled machine's label, for the notice naming machines not loaded yet. */
export const machineLabelsAtom = Atom.make(
  (get) =>
    new Map(get(enabledMachinesAtom).map((machine) => [machine.environmentId, machine.label])),
);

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
