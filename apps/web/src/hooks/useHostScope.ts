import { hideHostsBut, savedHostFilter } from "@t3tools/client-runtime/state/host-filter";
import type { EnvironmentId } from "@t3tools/contracts";
import { useEffect } from "react";

import { useHostFilterOptions } from "../state/environments";
import { useUiStateStore } from "../uiStateStore";

/**
 * The hosts the thread lists are narrowed to on this device; empty means every host. The sidebar,
 * the command palette's thread search and Zen read the same choice. It is stored as the hosts the
 * user hid, so a host added later shows on its own.
 */
export function useHostScope() {
  const options = useHostFilterOptions();
  const hidden = useUiStateStore((store) => store.sidebarHiddenHostIds);
  const toMigrate = useUiStateStore((store) => store.sidebarHostScopeIdsToMigrate);
  const setHidden = useUiStateStore((store) => store.setSidebarHiddenHostIds);
  const { shown, migrated } = savedHostFilter({ hidden, toMigrate }, options);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a saved choice of hosts becomes hidden hosts only against the host list, which loads after the store
  useEffect(() => {
    if (migrated !== null) setHidden(migrated);
  }, [migrated, setHidden]);
  const setChosen = (next: ReadonlyArray<EnvironmentId>) =>
    setHidden(hideHostsBut(next, hidden, options));
  return { options, chosen: shown, setChosen };
}
