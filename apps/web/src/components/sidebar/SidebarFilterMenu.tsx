import { isHostReachable, type HostFilterOption } from "@t3tools/client-runtime/state/host-filter";
import { useGT } from "gt-react";
import { CloudOffIcon, RefreshCwIcon, ServerIcon } from "lucide-react";

import { useAtomCommand } from "~/state/use-atom-command";
import { environmentCatalog } from "../../connection/catalog";
import { SidebarHeaderIconButton } from "./SidebarThreadHeader";

export function HostConnectionIcon(props: { host: HostFilterOption; className?: string }) {
  return isHostReachable(props.host.connectionState) ? (
    <ServerIcon className={props.className} />
  ) : (
    <CloudOffIcon className={props.className} />
  );
}

function HostStateLabel(props: { host: HostFilterOption }) {
  const gt = useGT();
  switch (props.host.connectionState) {
    case "connecting":
      return <>{gt`Connecting`}</>;
    case "reconnecting":
      return <>{gt`Reconnecting`}</>;
    case "error":
      return <>{gt`Connection failed`}</>;
    case "unsupported":
      return <>{gt`Unsupported`}</>;
    case "available":
      return <>{gt`Not connected`}</>;
    case "offline":
      return <>{gt`Offline`}</>;
    case "connected":
      return null;
  }
}

export function SidebarUnreachableHost(props: {
  host: HostFilterOption;
  hasKnownThreads: boolean;
}) {
  const gt = useGT();
  const retry = useAtomCommand(environmentCatalog.retryNow);
  const reconnecting = props.host.connectionState === "reconnecting";
  const retryLabel = reconnecting
    ? gt`Retry ${{ host: props.host.label }} now`
    : gt`Reconnect ${{ host: props.host.label }}`;
  return (
    <div
      role="status"
      className="mx-1 mb-1 flex flex-col gap-0.5 rounded-md border border-sidebar-border py-1 ps-2 pe-1 text-xs"
    >
      <div className="flex min-w-0 items-center gap-2">
        <CloudOffIcon className="size-3.5 shrink-0 text-(--sidebar-icon-color)" />
        <span className="min-w-0 flex-1 truncate font-medium text-sidebar-foreground">
          {props.host.label}
        </span>
        <SidebarHeaderIconButton
          label={retryLabel}
          disabled={props.host.connectionState === "connecting"}
          onClick={() => void retry(props.host.environmentId)}
        >
          <RefreshCwIcon className="size-4" />
        </SidebarHeaderIconButton>
      </div>
      <span className="ps-5.5 text-sidebar-muted-foreground">
        <HostStateLabel host={props.host} />
        {" · "}
        {props.hasKnownThreads ? gt`last known threads` : gt`threads unknown`}
      </span>
    </div>
  );
}
