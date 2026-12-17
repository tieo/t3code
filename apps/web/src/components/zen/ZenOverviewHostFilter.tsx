import {
  hostFilterAdmits,
  isHostReachable,
  toggleHiddenValue,
} from "@t3tools/client-runtime/state/host-filter";
import { useGT } from "gt-react";
import { CloudOffIcon, LayersIcon, ServerIcon, XIcon } from "lucide-react";

import type { useHostScope } from "~/hooks/useHostScope";
import { cn } from "~/lib/utils";
import { HostConnectionIcon } from "../sidebar/SidebarFilterMenu";
import { Button } from "../ui/button";
import { Menu, MenuCheckboxItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

/**
 * The host filter the sidebar and Zen share, on the overview: pick the hosts it shows, and see
 * and clear an active filter.
 */
export function ZenOverviewHostFilter(props: { readonly hosts: ReturnType<typeof useHostScope> }) {
  const gt = useGT();
  const { options, shown, hidden, setHidden } = props.hosts;
  if (options.length < 2 && shown === null) return null;
  const shownOptions = options.filter((option) => hostFilterAdmits(shown, option.environmentId));
  const active = shown !== null;
  const anyUnreachable = shownOptions.some((option) => !isHostReachable(option.connectionState));
  const names = shownOptions.map((option) => option.label).join(", ");
  const facet = shownOptions.length === 1 ? gt`Host` : gt`Hosts`;
  const triggerLabel = active
    ? gt`Change filter: ${{ facet }} ${{ values: names }}`
    : gt`Filter hosts`;

  return (
    <div className="flex min-w-0 items-center gap-0.5 [-webkit-app-region:no-drag]">
      <Menu>
        <SharedTooltipTrigger
          label={triggerLabel}
          render={
            <MenuTrigger
              render={
                <Button
                  size={active ? "sm" : "icon-lg"}
                  variant={active ? "outline" : "ghost-muted"}
                  className={cn("min-w-0", active && "max-w-56")}
                  aria-label={triggerLabel}
                />
              }
            />
          }
        >
          {anyUnreachable ? <CloudOffIcon /> : <ServerIcon />}
          {active ? <span className="min-w-0 truncate">{names}</span> : null}
        </SharedTooltipTrigger>
        <MenuPopup align="end" side="bottom">
          <MenuCheckboxItem checked={!active} onCheckedChange={() => setHidden([])}>
            <span className="flex min-w-0 items-center gap-2">
              <LayersIcon aria-hidden className="size-3.5" />
              <span className="min-w-0 flex-1 truncate">{gt`All hosts`}</span>
            </span>
          </MenuCheckboxItem>
          <MenuSeparator />
          {options.map((option) => (
            <MenuCheckboxItem
              key={option.environmentId}
              checked={hostFilterAdmits(shown, option.environmentId)}
              onCheckedChange={() => setHidden(toggleHiddenValue(hidden, option.environmentId))}
            >
              <span className="flex min-w-0 items-center gap-2">
                <HostConnectionIcon host={option} className="size-3.5 shrink-0" />
                <span className="min-w-0 flex-1 truncate">{option.label}</span>
              </span>
            </MenuCheckboxItem>
          ))}
        </MenuPopup>
      </Menu>
      {active ? (
        <SharedTooltipTrigger
          label={gt`Show all hosts`}
          render={
            <Button
              size="icon-sm"
              variant="ghost-muted"
              aria-label={gt`Show all hosts`}
              onClick={() => setHidden([])}
            />
          }
        >
          <XIcon />
        </SharedTooltipTrigger>
      ) : null}
    </div>
  );
}
