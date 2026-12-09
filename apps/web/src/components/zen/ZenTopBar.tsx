import { useGT } from "gt-react";
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  CloudOffIcon,
  LayoutGridIcon,
  ServerIcon,
  XIcon,
} from "lucide-react";

import { isElectron } from "~/env";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import type { ZenSegmentTone } from "./zen.logic";

export interface ZenSegment {
  readonly key: string;
  readonly tone: ZenSegmentTone;
  /** "Project / thread", shown on hover. */
  readonly label: string;
}

/** The whole queue as one line: a mark per item, the one in view bright. */
function ZenQueueLine({
  segments,
  currentKey,
  onSelect,
}: {
  segments: ReadonlyArray<ZenSegment>;
  currentKey: string | null;
  onSelect: (key: string) => void;
}) {
  const gt = useGT();
  return (
    <div
      className="flex h-6 w-full max-w-160 items-center gap-0.5 sm:gap-0.75"
      role="toolbar"
      aria-label={gt`Waiting items`}
    >
      {segments.map((segment) => {
        const current = segment.key === currentKey;
        return (
          <SharedTooltipTrigger
            key={segment.key}
            label={segment.label}
            side="bottom"
            render={
              <button
                type="button"
                aria-label={gt`Go to ${{ item: segment.label }}`}
                aria-current={current}
                onClick={() => onSelect(segment.key)}
                className="group/segment relative h-6 max-w-11 min-w-0 flex-1 basis-0 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
              >
                <span
                  className={cn(
                    "absolute inset-x-0 top-[10.5px] h-[3px] rounded-full transition-colors duration-200",
                    segment.tone === "ask" &&
                      "bg-foreground/22 group-hover/segment:bg-foreground/50",
                    segment.tone === "read" &&
                      "bg-foreground/8 group-hover/segment:bg-foreground/40",
                    segment.tone === "behind" &&
                      "bg-transparent ring-1 ring-foreground/30 ring-inset group-hover/segment:bg-foreground/40",
                    segment.tone === "refused" &&
                      "bg-destructive/60 group-hover/segment:bg-destructive",
                    current && "top-[9.5px] h-[5px] bg-foreground ring-0",
                  )}
                />
              </button>
            }
          />
        );
      })}
    </div>
  );
}

export type ZenConnection = "online" | "connecting" | "offline";

export function ZenTopBar({
  segments,
  currentKey,
  connection,
  offlineSince = null,
  onSelect,
  onPrevious,
  onNext,
  sessionCount,
  onOpenOverview,
  onOpenConnections,
  onLeave,
  hostScope = [],
  onClearHostScope,
}: {
  segments: ReadonlyArray<ZenSegment>;
  currentKey: string | null;
  connection: ZenConnection;
  /** When this device saw the machines go offline; null when it does not know. */
  offlineSince?: string | null;
  onSelect: (key: string) => void;
  onPrevious: () => void;
  onNext: () => void;
  /** Sessions the overview shows. */
  sessionCount: number;
  onOpenOverview: () => void;
  onOpenConnections: () => void;
  onLeave: () => void;
  /** Hosts the queue is narrowed to by the sidebar's filter. */
  hostScope?: ReadonlyArray<string>;
  onClearHostScope?: () => void;
}) {
  const gt = useGT();
  const count = segments.length;
  return (
    <header
      className={cn(
        "flex h-13 shrink-0 items-center gap-2 pe-3 sm:gap-3.5 sm:pe-5 lg:h-15 [@media(max-height:700px)]:h-12",
        isElectron && "drag-region",
      )}
      // The window's own controls (macOS traffic lights) sit at the start of this bar.
      style={{ paddingInlineStart: "var(--workspace-controls-left)" }}
    >
      <Button
        size="icon-lg"
        variant="ghost-muted"
        className="[-webkit-app-region:no-drag]"
        aria-label={gt`Leave Zen`}
        title={gt`Leave Zen (Esc)`}
        onClick={onLeave}
      >
        <XIcon />
      </Button>
      <div className="flex min-w-0 flex-1 items-center justify-center gap-1.5 [-webkit-app-region:no-drag]">
        {count > 0 ? (
          <>
            <Button
              size="icon-sm"
              variant="ghost-muted"
              className="max-sm:hidden"
              aria-label={gt`Previous item`}
              title={gt`Previous item (←)`}
              onClick={onPrevious}
            >
              <ChevronLeftIcon />
            </Button>
            <ZenQueueLine segments={segments} currentKey={currentKey} onSelect={onSelect} />
            <Button
              size="icon-sm"
              variant="ghost-muted"
              className="max-sm:hidden"
              aria-label={gt`Next item`}
              title={gt`Next item (→)`}
              onClick={onNext}
            >
              <ChevronRightIcon />
            </Button>
          </>
        ) : null}
        <Button
          size="sm"
          variant="outline"
          className="min-w-9"
          aria-label={gt`Open the Zen overview of ${{ count: sessionCount }} sessions`}
          title={gt`Open the Zen overview of ${{ count: sessionCount }} sessions`}
          onClick={onOpenOverview}
        >
          <LayoutGridIcon />
          <span className="tabular-nums">{sessionCount}</span>
        </Button>
      </div>
      {hostScope.length > 0 && onClearHostScope ? (
        <SharedTooltipTrigger
          label={gt`Show all hosts`}
          render={
            <Button
              size="sm"
              variant="outline"
              className="max-w-48 [-webkit-app-region:no-drag]"
              aria-label={gt`Show all hosts`}
              onClick={onClearHostScope}
            />
          }
        >
          <ServerIcon />
          <span className="min-w-0 truncate">{hostScope.join(", ")}</span>
          <XIcon className="text-muted-foreground" />
        </SharedTooltipTrigger>
      ) : null}
      <Button
        size={connection === "online" ? "icon-lg" : "sm"}
        variant={connection === "offline" ? "ghost-warning" : "ghost-muted"}
        className="[-webkit-app-region:no-drag]"
        aria-label={
          connection === "online"
            ? gt`Connected`
            : connection === "connecting"
              ? gt`Connecting`
              : gt`Offline`
        }
        title={gt`Show connected machines`}
        onClick={onOpenConnections}
      >
        {connection === "online" ? (
          <span className="size-[7px] rounded-full bg-success" aria-hidden />
        ) : connection === "connecting" ? (
          <>
            <span className="size-[7px] rounded-full border border-muted-foreground" aria-hidden />
            <span className="max-sm:sr-only">{gt`Connecting`}</span>
          </>
        ) : (
          <>
            <CloudOffIcon />
            <span>{gt`Offline`}</span>
            {offlineSince === null ? null : (
              <span className="text-muted-foreground max-sm:hidden">
                {gt`since ${{
                  time: new Date(offlineSince).toLocaleTimeString([], {
                    hour: "2-digit",
                    minute: "2-digit",
                  }),
                }}`}
              </span>
            )}
          </>
        )}
      </Button>
    </header>
  );
}
