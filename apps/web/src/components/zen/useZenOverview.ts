import type { ClientInfoItem, ClientTurnEnd } from "@t3tools/client-runtime/state/info-items";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { deriveZenOverview, type ZenOverview } from "@t3tools/client-runtime/state/zen-overview";
import type { ZenOpenItem } from "@t3tools/client-runtime/state/zen-queue";
import type { EnvironmentId } from "@t3tools/contracts";

import { useEnvironments } from "~/state/environments";
import { useVisibleThreadShells } from "~/state/entities";
import { useInfoItems } from "../infoItems/useInfoItems";
import { useOpenRequests, useZenNow } from "./useZenQueue";
import { stabilizeOverview } from "./zenOverview.logic";

interface Inputs {
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly openItems: ReadonlyArray<ZenOpenItem>;
  readonly infoItems: ReadonlyArray<ClientInfoItem>;
  readonly turnEnds: ReadonlyArray<ClientTurnEnd>;
  readonly now: string;
}

// The sidebar badge, Zen's bar and the overview read the same overview: derive it once per change
// of its inputs, and keep unchanged rows as the same objects.
let last: { readonly inputs: Inputs; readonly overview: ZenOverview } | null = null;
function overviewOf(inputs: Inputs): ZenOverview {
  if (
    last !== null &&
    last.inputs.threads === inputs.threads &&
    last.inputs.openItems === inputs.openItems &&
    last.inputs.infoItems === inputs.infoItems &&
    last.inputs.turnEnds === inputs.turnEnds &&
    last.inputs.now === inputs.now
  ) {
    return last.overview;
  }
  const overview = stabilizeOverview(last?.overview ?? null, deriveZenOverview(inputs));
  last = { inputs, overview };
  return overview;
}

const filtered = (overview: ZenOverview, shown: ReadonlySet<EnvironmentId>): ZenOverview => {
  const sections = overview.sections.map((section) => ({
    ...section,
    rows: section.rows.filter((row) => shown.has(row.thread.environmentId)),
  }));
  return {
    sections,
    limits: overview.limits.filter((limit) => shown.has(limit.environmentId)),
    global: overview.global.filter((item) => shown.has(item.environmentId)),
    start: sections
      .filter((section) => section.id === "need" || section.id === "res")
      .reduce((count, section) => count + section.rows.length, 0),
  };
};

interface ZenOverviewState {
  readonly overview: ZenOverview;
  /** Machines the overview shows whose sessions are not known now, by name. */
  readonly unknown: ReadonlyArray<string>;
}

/**
 * The overview of every session on the machines it shows. Those machines come from this one place:
 * today every known machine; a host filter narrows `shown` here and nowhere else.
 */
export function useZenOverview(): ZenOverviewState {
  const threads = useVisibleThreadShells();
  const open = useOpenRequests();
  const info = useInfoItems();
  const now = useZenNow();
  const { environments } = useEnvironments();
  const overview = overviewOf({
    threads,
    openItems: open.items,
    infoItems: info.items,
    turnEnds: info.turnEnds,
    now,
  });
  const shown = new Set(environments.map((environment) => environment.environmentId));
  const all = overview.sections.every((section) =>
    section.rows.every((row) => shown.has(row.thread.environmentId)),
  );
  const unknownIds = [...new Set([...info.unknown, ...open.unknown])].filter((id) => shown.has(id));
  return {
    overview: all ? overview : filtered(overview, shown),
    unknown: unknownIds.map(
      (id) => environments.find((environment) => environment.environmentId === id)?.label ?? id,
    ),
  };
}
