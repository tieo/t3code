import {
  createZenOverviewDeriver,
  zenUnknownHosts,
  type ZenOverview,
} from "@t3tools/client-runtime/state/zen-overview";

import { useHostScope } from "~/hooks/useHostScope";
import { useVisibleThreadShells } from "~/state/entities";
import { useInfoItems } from "../infoItems/useInfoItems";
import { useOpenRequests, useZenNow } from "./useZenQueue";

// The sidebar badge, Zen's bar and the overview read the same overview: derive it once per change
// of its inputs, and keep unchanged rows as the same objects.
const overviewOf = createZenOverviewDeriver();

interface ZenOverviewState {
  readonly overview: ZenOverview;
  /** Hosts the overview shows whose sessions are not known now, by name. */
  readonly unknown: ReadonlyArray<string>;
  /** The host filter the sidebar and Zen share. */
  readonly hosts: ReturnType<typeof useHostScope>;
}

/** The overview of every session on the hosts the shared host filter shows. */
export function useZenOverview(): ZenOverviewState {
  const threads = useVisibleThreadShells();
  const open = useOpenRequests();
  const info = useInfoItems({ digests: true });
  const now = useZenNow();
  const hosts = useHostScope();
  const overview = overviewOf({
    threads,
    openItems: open.items,
    infoItems: info.items,
    turnEnds: info.turnEnds,
    now,
    shown: hosts.chosen,
  });
  const unknown = zenUnknownHosts({
    notLoaded: [...info.unknown, ...open.unknown],
    options: hosts.options,
    shown: hosts.chosen,
  });
  return {
    overview,
    unknown: unknown.map(
      (id) => hosts.options.find((option) => option.environmentId === id)?.label ?? id,
    ),
    hosts,
  };
}
