import { useAtomValue } from "@effect/atom-react";
import {
  readInfoItems,
  type ClientInfoItem,
  type ClientThreadDigest,
  type ClientTurnEnd,
  type InfoItemsMachineResult,
} from "@t3tools/client-runtime/state/info-items";
import type { EnvironmentId, InfoItemsListResult } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { useConnectedEnvironmentIds, useEnvironments } from "~/state/environments";
import { serverEnvironment } from "~/state/server";

export interface InfoItemsState {
  readonly items: ReadonlyArray<ClientInfoItem>;
  readonly turnEnds: ReadonlyArray<ClientTurnEnd>;
  /** The latest digest of each thread's finished turn, for the Zen card. */
  readonly digests: ReadonlyArray<ClientThreadDigest>;
  /** Machines whose info is not known right now: reconnecting, or their stream failed. */
  readonly unknown: ReadonlyArray<EnvironmentId>;
}

const EMPTY: InfoItemsState = { items: [], turnEnds: [], digests: [], unknown: [] };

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
      : {
          items: next.items,
          turnEnds: next.turnEnds,
          digests: next.digests,
          unknown: next.unknown,
        };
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
