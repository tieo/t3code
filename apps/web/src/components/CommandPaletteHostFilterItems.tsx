import { toggleHostFilter } from "@t3tools/client-runtime/state/host-filter";
import { useGT } from "gt-react";
import { CheckIcon, ListFilterIcon, ServerIcon } from "lucide-react";

import { useHostScope } from "../hooks/useHostScope";
import {
  ADDON_ICON_CLASS,
  ITEM_ICON_CLASS,
  type CommandPaletteSubmenuItem,
} from "./CommandPalette.logic";
import { HostConnectionIcon } from "./sidebar/SidebarFilterMenu";

export const HOST_FILTER_GROUP = "host-filter";

const chosenMark = (chosen: boolean) =>
  chosen ? <CheckIcon className="size-4 shrink-0 text-primary" aria-hidden /> : undefined;

/** The sidebar's host filter as palette rows; each host toggles, the palette stays open. */
export function useCommandPaletteHostFilterItem(): CommandPaletteSubmenuItem | null {
  const gt = useGT();
  const { options, chosen, setChosen } = useHostScope();
  if (options.length < 2 && chosen.length === 0) return null;
  return {
    kind: "submenu",
    value: "action:filter-threads-by-host",
    searchTerms: ["filter threads by host", "host", "machine", "environment", "filter"],
    title: gt`Filter threads by host`,
    icon: <ListFilterIcon className={ITEM_ICON_CLASS} />,
    addonIcon: <ServerIcon className={ADDON_ICON_CLASS} />,
    groups: [
      {
        value: HOST_FILTER_GROUP,
        label: gt`Filter threads by host`,
        items: [
          {
            kind: "action",
            value: "host-filter:all",
            title: gt`All hosts`,
            searchTerms: [gt`All hosts`, "all"],
            icon: <ServerIcon className={ITEM_ICON_CLASS} />,
            checked: chosen.length === 0,
            titleTrailingContent: chosenMark(chosen.length === 0),
            keepOpen: true,
            run: async () => setChosen([]),
          },
          ...options.map((option) => ({
            kind: "action" as const,
            value: `host-filter:${option.environmentId}`,
            title: option.label,
            searchTerms: [option.label],
            icon: <HostConnectionIcon host={option} className={ITEM_ICON_CLASS} />,
            checked: chosen.includes(option.environmentId),
            titleTrailingContent: chosenMark(chosen.includes(option.environmentId)),
            keepOpen: true,
            run: async () => setChosen(toggleHostFilter(chosen, option.environmentId)),
          })),
        ],
      },
    ],
  };
}
