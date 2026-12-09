import { resolveHostFilter } from "@t3tools/client-runtime/state/host-filter";

import { useHostFilterOptions } from "../state/environments";
import { useUiStateStore } from "../uiStateStore";

/**
 * The hosts the thread lists are narrowed to on this device; empty means every host. The sidebar,
 * the command palette's thread search and Zen read the same choice.
 */
export function useHostScope() {
  const options = useHostFilterOptions();
  const stored = useUiStateStore((store) => store.sidebarHostScopeIds);
  const setChosen = useUiStateStore((store) => store.setSidebarHostScopeIds);
  return { options, chosen: resolveHostFilter(stored, options), setChosen };
}
