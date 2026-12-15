import { useGT } from "gt-react";
import { BotIcon } from "lucide-react";

import { useWorkspaceAssistant } from "~/hooks/useWorkspaceAssistant";
import { useSidebarMobile } from "../ui/sidebar";
import { SidebarHeaderIconButton } from "./SidebarThreadHeader";

export function WorkspaceAssistantButton() {
  const gt = useGT();
  const open = useWorkspaceAssistant();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  if (!open) return null;
  return (
    <SidebarHeaderIconButton
      label={gt`Assistant`}
      tooltip={gt`Open assistant`}
      onClick={() => {
        if (isMobile) setOpenMobile(false);
        void open();
      }}
    >
      <BotIcon />
    </SidebarHeaderIconButton>
  );
}
