import { hostFilterAdmits } from "@t3tools/client-runtime/state/host-filter";
import type { ClientThreadDigest } from "@t3tools/client-runtime/state/info-items";
import { deriveZenBoard, type ZenBoardSeat } from "@t3tools/client-runtime/state/zen-board";
import { deriveUsageReading } from "@t3tools/shared/usageLimits";
import { deriveZenQueueView } from "@t3tools/client-runtime/state/zen-queue";

import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { useEnvironments } from "~/state/environments";
import { useVisibleThreadShells } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import { useInfoItems } from "../infoItems/useInfoItems";
import { useOpenRequests, useZenNow } from "./useZenQueue";
import { useZenOverview } from "./useZenOverview";
import { zenAnsweredFromSent } from "./zenBoard.logic";
import { useZenStore } from "./zenStore";

// Every provider seat of these environments with the state of its usage reading.
const seatsAtom = Atom.family((key: string) =>
  Atom.make((get): ReadonlyArray<ZenBoardSeat> =>
    key
      .split("\n")
      .filter(Boolean)
      .flatMap((id) =>
        (get(serverEnvironment.providersValueAtom(id as EnvironmentId)) ?? []).map((provider) => ({
          environmentId: id as EnvironmentId,
          instanceId: provider.instanceId,
          name: provider.displayName ?? provider.instanceId,
          reading: provider.usageReading ?? deriveUsageReading(provider),
        })),
      ),
  ),
);

type Input = {
  readonly deps: ReadonlyArray<unknown>;
  readonly derive: () => {
    readonly board: ReturnType<typeof deriveZenBoard>;
    readonly queue: ReturnType<typeof deriveZenQueueView>;
  };
};

// Derived once per change of its inputs and shared by every reader, so a re-render derives nothing.
const boardOf = (() => {
  let last: { deps: ReadonlyArray<unknown>; value: ReturnType<Input["derive"]> } | null = null;
  return ({ deps, derive }: Input) => {
    if (
      last === null ||
      last.deps.length !== deps.length ||
      last.deps.some((d, i) => d !== deps[i])
    ) {
      last = { deps, value: derive() };
    }
    return last.value;
  };
})();

/** The board of every project on the shown hosts. */
export function useZenBoard() {
  const { overview, unknown, hosts } = useZenOverview();
  const threads = useVisibleThreadShells();
  const open = useOpenRequests();
  const info = useInfoItems({ digests: true });
  const now = useZenNow();
  const sent = useZenStore((state) => state.sent);
  const { environments } = useEnvironments();
  const seats = useAtomValue(
    seatsAtom(environments.map(({ environmentId }) => environmentId).sort().join("\n")),
  );
  const shown = hosts.chosen.join("\n");
  const { board } = boardOf({
    deps: [overview, threads, open.items, info.items, info.digests, now, shown, sent, seats],
    derive: () => {
      const digests = new Map<string, ClientThreadDigest>(
        info.digests.map((digest) => [`${digest.environmentId}:${digest.threadId}`, digest]),
      );
      const admits = (environmentId: Parameters<typeof hostFilterAdmits>[1]) =>
        hostFilterAdmits(hosts.chosen, environmentId);
      const queue = deriveZenQueueView({
        threads: threads.filter((thread) => admits(thread.environmentId)),
        openItems: open.items.filter((item) => admits(item.environmentId)),
        infoItems: info.items,
        digests,
        now,
      });
      return {
        queue,
        board: deriveZenBoard({
          overview,
          queue,
          digests,
          answered: zenAnsweredFromSent(sent),
          now,
        }),
      };
    },
  });
  return { board, unknown, hosts };
}
