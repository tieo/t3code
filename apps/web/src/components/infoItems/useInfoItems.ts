import { useAtomValue } from "@effect/atom-react";
import {
  readInfoItems,
  undelivered,
  type ClientInfoItem,
  type ClientTurnEnd,
  type InfoItemsMachineResult,
} from "@t3tools/client-runtime/state/info-items";
import type { EnvironmentId, InfoItemId, InfoItemsListResult } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect, useEffectEvent } from "react";

import { useConnectedEnvironmentIds, useEnvironments } from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";

export interface InfoItemsState {
  readonly items: ReadonlyArray<ClientInfoItem>;
  readonly turnEnds: ReadonlyArray<ClientTurnEnd>;
  /** Machines whose info is not known right now: reconnecting, or their stream failed. */
  readonly unknown: ReadonlyArray<EnvironmentId>;
}

const EMPTY: InfoItemsState = { items: [], turnEnds: [], unknown: [] };

// What each machine last sent, kept across reconnects so its items stay on screen.
let lastKnownInfo: ReadonlyMap<EnvironmentId, InfoItemsListResult> = new Map();

/**
 * Info items of every known machine, keyed like Zen's open items: `id:1` for a connected machine,
 * `id:0` for one that is not. The value changes only when a machine sends a new list or becomes
 * known or unknown, so a stream that repeats itself renders nothing.
 */
const infoItemsAtom = Atom.family((key: string) => {
  let previous = EMPTY;
  let previousSources = new Map<EnvironmentId, InfoItemsListResult>();
  return Atom.make((get) => {
    const machines = key
      .split("\n")
      .filter(Boolean)
      .map((entry) => {
        const environmentId = entry.slice(0, entry.lastIndexOf(":")) as EnvironmentId;
        if (!entry.endsWith(":1")) {
          return { environmentId, result: { _tag: "waiting" } as InfoItemsMachineResult };
        }
        const result = get(serverEnvironment.infoItemsLive({ environmentId, input: {} }));
        const machine: InfoItemsMachineResult = AsyncResult.isSuccess(result)
          ? { _tag: "loaded", result: result.value }
          : AsyncResult.isFailure(result)
            ? { _tag: "failed" }
            : { _tag: "waiting" };
        return { environmentId, result: machine };
      });
    const next = readInfoItems({ machines, lastKnown: lastKnownInfo });
    lastKnownInfo = next.lastKnown;
    const sameSources =
      next.lastKnown.size === previousSources.size &&
      [...next.lastKnown].every(([id, known]) => previousSources.get(id) === known);
    const sameUnknown =
      next.unknown.length === previous.unknown.length &&
      next.unknown.every((id, index) => previous.unknown[index] === id);
    if (sameSources && sameUnknown) return previous;
    previousSources = next.lastKnown;
    previous = sameSources
      ? { ...previous, unknown: next.unknown }
      : { items: next.items, turnEnds: next.turnEnds, unknown: next.unknown };
    return previous;
  });
});

/** Info items and turn ends of every machine, with the machines whose info is unknown. */
export function useInfoItems(): InfoItemsState {
  const connectedIds = useConnectedEnvironmentIds();
  const { environments } = useEnvironments();
  const connected = new Set(connectedIds);
  return useAtomValue(
    infoItemsAtom(
      environments
        .map(({ environmentId }) => `${environmentId}:${connected.has(environmentId) ? 1 : 0}`)
        .sort()
        .join("\n"),
    ),
  );
}

// Items this window already told the server it received, so each goes once per window.
const deliveredSent = new Set<string>();
const MARK_BATCH = 200;

/** Tells each machine which of its items this client received. Mounted once, in the root. */
export function InfoItemsDelivery() {
  const { items } = useInfoItems();
  const markDelivered = useAtomCommand(serverEnvironment.markInfoItemsDelivered, {
    reportFailure: false,
  });
  const deliver = useEffectEvent((received: ReadonlyArray<ClientInfoItem>) => {
    const byMachine = new Map<EnvironmentId, InfoItemId[]>();
    for (const item of undelivered(received)) {
      const sentKey = `${item.environmentId}\n${item.itemId}`;
      if (deliveredSent.has(sentKey)) continue;
      deliveredSent.add(sentKey);
      const ids = byMachine.get(item.environmentId) ?? [];
      ids.push(item.itemId);
      byMachine.set(item.environmentId, ids);
    }
    for (const [environmentId, ids] of byMachine) {
      for (let start = 0; start < ids.length; start += MARK_BATCH) {
        const itemIds = ids.slice(start, start + MARK_BATCH);
        void markDelivered({ environmentId, input: { itemIds } }).then((result) => {
          if (result._tag !== "Failure") return;
          // A later list tries these again.
          for (const itemId of itemIds) deliveredSent.delete(`${environmentId}\n${itemId}`);
          console.warn("Could not mark info items delivered", { environmentId, itemIds });
        });
      }
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the server which items this client received
  useEffect(() => deliver(items), [items]);
  return null;
}
