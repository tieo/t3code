import { useGT } from "gt-react";
import { ArrowLeftIcon, CloudOffIcon, LayoutGridIcon, ServerIcon, XIcon } from "lucide-react";

import { isElectron } from "~/env";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import type { ZenConnection } from "./ZenTopBar";

/** The cards still to come as a grid icon with a count that opens the board; Back in front after an answer. */
export function ZenCornerCount({
  left,
  canGoBack,
  onBoard,
  onBack,
  next = null,
}: {
  /** The short ask of the question that follows the one he is on, while one does. */
  next?: string | null;
  left: number;
  canGoBack: boolean;
  onBoard: () => void;
  onBack: () => void;
}) {
  const gt = useGT();
  return (
    <>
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
      {next === null ? null : (
        <span data-zen-next="" className="min-w-0 truncate px-2 text-sm text-muted-foreground">
          {gt`Next: ${{ ask: next }}`}
        </span>
      )}
    </>
  );
}

/**
 * The only chrome at rest on a wide screen: one quiet control at the top left. On a phone the
 * count sits in the bottom row, so this bar shows only the connection and a narrowed host list,
 * and only when they are not the usual state. See `ZenCornerCount`.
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
  phone,
  next = null,
}: {
  /** The short ask of the question that follows the one he is on, while one does. */
  next?: string | null;
  left: number;
  canGoBack: boolean;
  onBoard: () => void;
  onBack: () => void;
  connection: ZenConnection;
  offlineSince?: string | null;
  onOpenConnections: () => void;
  hostScope?: ReadonlyArray<string>;
  onClearHostScope?: () => void;
  phone: boolean;
}) {
  const gt = useGT();
  if (phone && connection === "online" && hostScope.length === 0) return null;
  return (
    <header
      className={cn(
        "flex h-13 shrink-0 items-center gap-1 pe-3 sm:pe-5",
        isElectron && "drag-region",
      )}
      style={{ paddingInlineStart: "calc(var(--workspace-controls-left) + 0.5rem)" }}
    >
      {phone ? null : (
        <ZenCornerCount
          left={left}
          canGoBack={canGoBack}
          onBoard={onBoard}
          onBack={onBack}
          next={next}
        />
      )}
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
