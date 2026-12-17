import { useGT } from "gt-react";
import { StarIcon, CheckIcon, ClockIcon, LoaderCircleIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { textDirection } from "~/textDirection";

/**
 * idle: can be chosen. picked: chosen here, waiting for the other answers of the message.
 * sending: on its way to the agent. queued: chosen while its machine is offline, waiting on this
 * device to be sent. chosen: the answer the thread got, here or elsewhere. muted: another option
 * was the answer.
 */
export type ZenOptionState = "idle" | "picked" | "sending" | "queued" | "chosen" | "muted";

const RING = 2 * Math.PI * 8;

/** How sure the agent is about the option it recommends. */
export function ZenCertainty({ certainty }: { certainty: number | null }) {
  const gt = useGT();
  const label =
    certainty === null
      ? gt`Recommended by the agent; it gave no certainty`
      : gt`Recommended by the agent, ${{ certainty }} % sure`;
  return (
    <SharedTooltipTrigger
      label={label}
      render={
        <span
          aria-label={label}
          className={cn(
            "inline-flex shrink-0 items-center gap-1.5 text-xs font-medium whitespace-nowrap tabular-nums",
            certainty === null ? "text-muted-foreground" : "text-success",
          )}
        />
      }
    >
      {certainty === null ? (
        <StarIcon aria-hidden className="size-4" />
      ) : (
        <>
          <svg viewBox="0 0 20 20" className="size-5 -rotate-90" aria-hidden>
            <circle
              cx="10"
              cy="10"
              r="8"
              fill="none"
              stroke="currentColor"
              strokeOpacity="0.22"
              strokeWidth="2"
            />
            <circle
              cx="10"
              cy="10"
              r="8"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeDasharray={`${((RING * certainty) / 100).toFixed(2)} ${RING.toFixed(2)}`}
            />
          </svg>
          {certainty}%
        </>
      )}
    </SharedTooltipTrigger>
  );
}

export function ZenOption({
  index,
  compact = false,
  label,
  description,
  recommended,
  certainty,
  multiSelect,
  state,
  disabled,
  onSelect,
}: {
  index: number;
  compact?: boolean;
  label: string;
  description?: string | undefined;
  recommended: boolean;
  certainty: number | null;
  multiSelect: boolean;
  state: ZenOptionState;
  disabled: boolean;
  onSelect: () => void;
}) {
  const gt = useGT();
  const marked = state === "picked" || state === "chosen";
  return (
    <SharedTooltipTrigger
      label={gt`Take this answer back. It waits to send until the machine is back.`}
      disabled={state !== "queued"}
      render={
        <button
          type="button"
          data-zen-option={index}
          data-zen-recommended={recommended ? "" : undefined}
          aria-pressed={marked || state === "queued"}
          disabled={disabled}
          onClick={onSelect}
          className={cn(
            compact
              ? "grid min-h-12 w-full grid-cols-[1.25rem_minmax(0,1fr)_auto] items-center gap-2 px-1 py-2 text-start outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              : "grid min-h-14 w-full grid-cols-[1.5rem_minmax(0,1fr)_auto] items-center gap-3 rounded-xl border px-4 py-3.5 text-start outline-none transition-colors duration-150 data-zen-speaking:ring-2 data-zen-speaking:ring-ring focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset lg:min-h-15 lg:py-4 [@media(max-height:700px)]:min-h-11.5 [@media(max-height:700px)]:py-2.5",
            recommended ? "border-border bg-foreground/[0.035]" : "border-border/60",
            state === "idle" &&
              !disabled &&
              "cursor-pointer hover:border-border hover:bg-foreground/[0.04]",
            marked && "border-success/45 bg-success/10",
            state === "sending" && "border-success/30 bg-success/5",
            state === "queued" && "cursor-pointer border-warning/45 bg-warning/8",
            state === "muted" && "opacity-40",
            disabled && state === "idle" && "cursor-default opacity-50",
          )}
        />
      }
    >
      <span
        className={cn(
          compact
            ? "grid size-4 place-items-center rounded-full border"
            : "grid size-6 place-items-center border font-mono text-xs font-medium text-muted-foreground",
          multiSelect ? "rounded-md" : "rounded-full",
          marked ? "border-success bg-success text-background" : "border-border",
          compact && !marked && "border-dashed border-current",
          state === "sending" && "border-success/50 text-success",
          state === "queued" && "border-warning/60 text-warning",
        )}
        aria-hidden
      >
        {state === "sending" ? (
          <LoaderCircleIcon className="size-3.5 animate-spin" />
        ) : state === "queued" ? (
          <ClockIcon className="size-3.5" />
        ) : marked ? (
          <CheckIcon className="size-3.5" />
        ) : !compact && index < 9 ? (
          <span className="tabular-nums">{index + 1}</span>
        ) : null}
      </span>
      <span className="min-w-0">
        <span
          className={cn(
            "block wrap-anywhere leading-snug text-foreground",
            compact ? "text-sm" : "text-base",
          )}
          dir={textDirection(label)}
        >
          {label}
          {state === "queued" ? <span className="sr-only">{gt`, waiting to send`}</span> : null}
        </span>
        {description && description !== label ? (
          <span
            className="mt-0.5 block text-sm leading-snug text-muted-foreground lg:text-sm"
            dir={textDirection(description)}
          >
            {description}
          </span>
        ) : null}
      </span>
      <span className="flex items-center gap-2.5">
        {recommended ? <ZenCertainty certainty={certainty} /> : null}
      </span>
    </SharedTooltipTrigger>
  );
}
