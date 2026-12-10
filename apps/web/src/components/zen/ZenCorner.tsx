import { useGT } from "gt-react";
import { ArrowLeftIcon, CloudOffIcon, LayoutGridIcon, ServerIcon, XIcon } from "lucide-react";

import { isElectron } from "~/env";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import type { ZenConnection } from "./ZenTopBar";

/**
 * The only chrome at rest: one quiet control at the top left, the cards still to come as a grid
 * icon with a count, which opens the board. After an answer a Back arrow sits in front of it.
 * The connection and a narrowed host list show only when they are not the usual state.
 */
export function ZenCorner({
  left,
  canGoBack,
  onBoard,
  onBack,
  connection,
  offlineSince = null,
  onOpenConnections,
  hostScope = [],
  onClearHostScope,
}: {
  left: number;
  canGoBack: boolean;
  onBoard: () => void;
  onBack: () => void;
  connection: ZenConnection;
  offlineSince?: string | null;
  onOpenConnections: () => void;
  hostScope?: ReadonlyArray<string>;
  onClearHostScope?: () => void;
}) {
  const gt = useGT();
  return (
    <header
      className={cn(
        "flex h-13 shrink-0 items-center gap-1 pe-3 sm:pe-5",
        isElectron && "drag-region",
      )}
      style={{ paddingInlineStart: "calc(var(--workspace-controls-left) + 0.5rem)" }}
    >
      {canGoBack ? (
        <Button
          size="icon"
          variant="ghost-muted"
          className="[-webkit-app-region:no-drag]"
          data-zen-back=""
          aria-label={gt`Back to your last answer`}
          title={gt`Back to your last answer (Backspace)`}
          onClick={onBack}
        >
          <ArrowLeftIcon />
        </Button>
      ) : null}
      <Button
        size="sm"
        variant="ghost-muted"
        className="[-webkit-app-region:no-drag]"
        data-zen-left=""
        title={gt`Open the board (Esc)`}
        onClick={onBoard}
      >
        <LayoutGridIcon />
        <span className="tabular-nums">{gt`${{ count: left }} left`}</span>
      </Button>
      <span className="flex-1" />
      {hostScope.length > 0 && onClearHostScope ? (
        <SharedTooltipTrigger
          label={gt`Show all hosts`}
          render={
            <Button
              size="sm"
              variant="ghost-muted"
              className="max-w-48 [-webkit-app-region:no-drag]"
              aria-label={gt`Show all hosts`}
              onClick={onClearHostScope}
            />
          }
        >
          <ServerIcon />
          <span className="min-w-0 truncate">{hostScope.join(", ")}</span>
          <XIcon />
        </SharedTooltipTrigger>
      ) : null}
      {connection === "online" ? null : (
        <Button
          size="sm"
          variant={connection === "offline" ? "ghost-warning" : "ghost-muted"}
          className="[-webkit-app-region:no-drag]"
          title={gt`Show connected machines`}
          onClick={onOpenConnections}
        >
          {connection === "offline" ? <CloudOffIcon /> : null}
          <span>{connection === "offline" ? gt`Offline` : gt`Connecting`}</span>
          {connection === "offline" && offlineSince !== null ? (
            <span className="text-muted-foreground max-sm:hidden">
              {gt`since ${{
                time: new Date(offlineSince).toLocaleTimeString([], {
                  hour: "2-digit",
                  minute: "2-digit",
                }),
              }}`}
            </span>
          ) : null}
        </Button>
      )}
    </header>
  );
}
