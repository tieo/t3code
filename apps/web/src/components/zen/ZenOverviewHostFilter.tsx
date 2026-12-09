import { isHostReachable, toggleHostFilter } from "@t3tools/client-runtime/state/host-filter";
import type { EnvironmentId } from "@t3tools/contracts";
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
  const { options, chosen, setChosen } = props.hosts;
  if (options.length < 2 && chosen.length === 0) return null;
  const shown = options.filter((option) => chosen.includes(option.environmentId));
  const active = shown.length > 0;
  const anyUnreachable = shown.some((option) => !isHostReachable(option.connectionState));
  const names = shown.map((option) => option.label).join(", ");
  const toggle = (environmentId: EnvironmentId) => {
    const next =
      chosen.length === 0
        ? options
            .map((option) => option.environmentId)
            .filter((candidate) => candidate !== environmentId)
        : toggleHostFilter(chosen, environmentId);
    setChosen(next.length === options.length ? [] : next);
  };
  const facet = shown.length === 1 ? gt`Host` : gt`Hosts`;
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
          <MenuCheckboxItem checked={!active} onCheckedChange={() => setChosen([])}>
            <span className="flex min-w-0 items-center gap-2">
              <LayersIcon aria-hidden className="size-3.5" />
              <span className="min-w-0 flex-1 truncate">{gt`All hosts`}</span>
            </span>
          </MenuCheckboxItem>
          <MenuSeparator />
          {options.map((option) => (
            <MenuCheckboxItem
              key={option.environmentId}
              checked={!active || chosen.includes(option.environmentId)}
              onCheckedChange={() => toggle(option.environmentId)}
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
              onClick={() => setChosen([])}
            />
          }
        >
          <XIcon />
        </SharedTooltipTrigger>
      ) : null}
    </div>
  );
}
