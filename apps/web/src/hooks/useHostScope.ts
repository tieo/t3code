import { savedHostFilter } from "@t3tools/client-runtime/state/host-filter";
import { useEffect } from "react";

import { useHostFilterOptions } from "../state/environments";
import { useUiStateStore } from "../uiStateStore";

/**
 * The hosts the thread lists hide on this device. The sidebar, the command palette's thread search
 * and Agenda read the same choice. `shown` is null while no listed host is hidden, and empty when
 * every one is; `hidden` is what the filter's actions start from.
 */
export function useHostScope() {
  const options = useHostFilterOptions();
  const storedHidden = useUiStateStore((store) => store.sidebarHiddenHostIds);
  const toMigrate = useUiStateStore((store) => store.sidebarHostScopeIdsToMigrate);
  const setHidden = useUiStateStore((store) => store.setSidebarHiddenHostIds);
  const { shown, migrated } = savedHostFilter({ hidden: storedHidden, toMigrate }, options);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a saved choice of hosts becomes hidden hosts only against the host list, which loads after the store
  useEffect(() => {
    if (migrated !== null) setHidden(migrated);
  }, [migrated, setHidden]);
  return { options, shown, hidden: migrated ?? storedHidden, setHidden };
}
