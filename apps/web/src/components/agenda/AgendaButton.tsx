import { ClipboardListIcon } from "lucide-react";
import { useGT } from "gt-react";
import { SidebarMenuButton, SidebarMenuItem, useSidebarMobile } from "../ui/sidebar";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toggleAgenda, useAgenda } from "./agendaStore";

/** Sidebar entry point for Agenda, matching the other footer utility buttons. */
export function AgendaButton() {
  const gt = useGT();
  const open = useAgenda((s) => s.open);
  const { isMobile, setOpenMobile } = useSidebarMobile();
  return (
    <SidebarMenuItem className="shrink-0">
      <SharedTooltipTrigger
        render={
          <SidebarMenuButton
            aria-label={gt`Agenda`}
            aria-expanded={open}
            isActive={open}
            onClick={(event) => {
              if (!open && isMobile) setOpenMobile(false);
              toggleAgenda(event.currentTarget);
            }}
            size="icon"
          />
        }
        label={gt`Agenda`}
      >
        <ClipboardListIcon />
      </SharedTooltipTrigger>
    </SidebarMenuItem>
  );
}
