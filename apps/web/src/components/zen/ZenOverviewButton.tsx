import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { WavesIcon } from "lucide-react";

import { useHiddenNavigationEntries } from "~/hooks/useHiddenNavigationEntries";
import { SidebarHeaderIconButton } from "../sidebar/SidebarThreadHeader";
import { useSidebarMobile } from "../ui/sidebar";
import { useZenOverview } from "./useZenOverview";

/** The thread list's way into focused Zen; its badge counts needs and new results. */
export function ZenOverviewButton() {
  const gt = useGT();
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const [hiddenEntries] = useHiddenNavigationEntries();
  const { overview } = useZenOverview();
  if (hiddenEntries.includes("zen")) return null;
  const count = overview.start;
  return (
    <SidebarHeaderIconButton
      label={gt`Zen`}
      tooltip={gt`Open Zen`}
      onClick={() => {
        if (isMobile) setOpenMobile(false);
        void navigate({ to: "/zen" });
      }}
    >
      <WavesIcon />
      {count > 0 ? (
        <span
          aria-hidden
          className="pointer-events-none absolute -end-0.5 -top-0.5 min-w-4 rounded-full bg-warning px-1 text-center text-3xs leading-4 font-bold text-black tabular-nums"
        >
          {count}
        </span>
      ) : null}
    </SidebarHeaderIconButton>
  );
}
