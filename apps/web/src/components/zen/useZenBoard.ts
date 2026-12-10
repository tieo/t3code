import type { ClientThreadDigest } from "@t3tools/client-runtime/state/info-items";
import { hostFilterAdmits } from "@t3tools/client-runtime/state/host-filter";
import { deriveZenBoard, type ZenBoard } from "@t3tools/client-runtime/state/zen-board";
import { deriveZenQueueView } from "@t3tools/client-runtime/state/zen-queue";

import { useHostScope } from "~/hooks/useHostScope";
import { useVisibleThreadShells } from "~/state/entities";
import { useInfoItems } from "../infoItems/useInfoItems";
import { useOpenRequests, useZenNow } from "./useZenQueue";
import { useZenOverview } from "./useZenOverview";

type Derived = {
  readonly deps: ReadonlyArray<unknown>;
  readonly board: ZenBoard;
  readonly queue: ReturnType<typeof deriveZenQueueView>;
};
let last: Derived | null = null;

/**
 * The board of every project on the shown hosts. It is derived once per change of its inputs and
 * shared by every reader, so a re-render of the page derives nothing.
 */
export function useZenBoard() {
  const { overview, unknown, hosts } = useZenOverview();
  const threads = useVisibleThreadShells();
  const open = useOpenRequests();
  const info = useInfoItems();
  const now = useZenNow();
  const shown = hosts.chosen.join("\n");
  const deps = [overview, threads, open.items, info.items, info.digests, now, shown];
  if (last === null || last.deps.length !== deps.length || last.deps.some((d, i) => d !== deps[i])) {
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
    last = { deps, queue, board: deriveZenBoard({ overview, queue, digests, now }) };
  }
  return { board: last.board, queue: last.queue, unknown, hosts };
}
