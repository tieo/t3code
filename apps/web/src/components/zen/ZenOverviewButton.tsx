import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useAgenda } from "../agenda/Agenda";
import { ListTodoIcon, WavesIcon } from "lucide-react";

import { useHiddenNavigationEntries } from "~/hooks/useHiddenNavigationEntries";
import { SidebarHeaderIconButton } from "../sidebar/SidebarThreadHeader";
import { useSidebarMobile } from "../ui/sidebar";
export function ZenOverviewButton() {
  const gt = useGT();
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const [hiddenEntries] = useHiddenNavigationEntries();
  if (hiddenEntries.includes("zen")) return null;
  return (
    <>
      <SidebarHeaderIconButton
        label={gt`Agenda`}
        onClick={(event) => {
          if (isMobile) setOpenMobile(false);
          useAgenda.setState({ open: !useAgenda.getState().open, opener: event.currentTarget });
        }}
      >
        <ListTodoIcon />
      </SidebarHeaderIconButton>
      <SidebarHeaderIconButton
        label={gt`Zen`}
        tooltip={gt`Open Zen`}
        onClick={() => {
          if (isMobile) setOpenMobile(false);
          void navigate({ to: "/zen" });
        }}
      >
        <WavesIcon />
      </SidebarHeaderIconButton>
    </>
  );
}
