import { useGT } from "gt-react";
import { useRef, useState } from "react";
import {
  CheckIcon,
  ClockIcon,
  CornerDownLeftIcon,
  ExternalLinkIcon,
  LoaderCircleIcon,
  StarIcon,
} from "lucide-react";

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

const LONG_PRESS_MS = 500;

const RING = 2 * Math.PI * 8;

/** How sure the agent is about the option it recommends; a dashed ring when it did not say. */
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
      <svg viewBox="0 0 20 20" className="size-5 -rotate-90" aria-hidden>
        {certainty === null ? (
          <circle
            cx="10"
            cy="10"
            r="8"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeDasharray="2 3.03"
          />
        ) : (
          <>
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
          </>
        )}
      </svg>
      {certainty === null ? "?" : `${certainty}%`}
    </SharedTooltipTrigger>
  );
}

export function ZenOption({
  index,
  label,
  description,
  recommended,
  certainty,
  multiSelect,
  state,
  disabled,
  phone = false,
  digitsDim = false,
  url,
  onSelect,
}: {
  index: number;
  label: string;
  description?: string | undefined;
  recommended: boolean;
  certainty: number | null;
  multiSelect: boolean;
  state: ZenOptionState;
  disabled: boolean;
  /** The phone's row: 56 px high, 16 px text, no digit. */
  phone?: boolean;
  /** A reply is being typed, so the digits no longer pick and their keycaps dim. */
  digitsDim?: boolean;
  /** The listing behind the option: its own button at the row's edge, which never picks. */
  url?: string | undefined;
  onSelect: () => void;
}) {
  const gt = useGT();
  const marked = state === "picked" || state === "chosen";
  // A long press shows the option's whole text and picks nothing: the press that ends it is no tap.
  const [whole, setWhole] = useState(false);
  const pressTimer = useRef<number | null>(null);
  const held = useRef(false);
  const endPress = () => {
    if (pressTimer.current !== null) window.clearTimeout(pressTimer.current);
    pressTimer.current = null;
  };
  const row = (
    <SharedTooltipTrigger
      label={gt`Take this answer back. It waits to send until the machine is back.`}
      disabled={state !== "queued"}
      render={
        <button
          type="button"
          data-zen-option={index}
          aria-pressed={marked || state === "queued"}
          disabled={disabled}
          onClick={onSelect}
          onPointerDown={(event) => {
            if (event.pointerType === "mouse") return;
            held.current = false;
            endPress();
            pressTimer.current = window.setTimeout(() => {
              held.current = true;
              setWhole(true);
            }, LONG_PRESS_MS);
          }}
          onPointerUp={endPress}
          onPointerCancel={endPress}
          onPointerLeave={endPress}
          onClickCapture={(event) => {
            if (!held.current) return;
            held.current = false;
            event.preventDefault();
            event.stopPropagation();
          }}
          className={cn(
            phone ? "min-h-14 py-2" : "min-h-9 rounded-lg py-2",
            url === undefined ? "pe-3" : phone ? "pe-12" : "pe-11",
            "grid w-full grid-cols-[1.25rem_minmax(0,1fr)_auto] items-start gap-2.5 ps-3 text-start outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
            state === "idle" &&
              !disabled &&
              "cursor-pointer hover:bg-foreground/[0.05] active:bg-foreground/[0.12]",
            marked && "bg-foreground/10",
            state === "sending" && "bg-foreground/5",
            state === "queued" && "cursor-pointer bg-warning/8",
            state === "muted" && "opacity-40",
            disabled && state === "idle" && "cursor-default opacity-50",
          )}
        />
      }
    >
      <span
        className={cn(
          "mt-px grid size-5 place-items-center border text-muted-foreground",
          multiSelect ? "rounded-md" : "rounded-full",
          marked
            ? phone
              ? "border-primary bg-primary text-primary-foreground"
              : "border-foreground bg-foreground text-background"
            : "border-muted-foreground/60",
          state === "sending" && "border-foreground/50 text-foreground",
          state === "queued" && "border-warning/60 text-warning",
        )}
        aria-hidden
      >
        {state === "sending" ? (
          <LoaderCircleIcon className="size-3 animate-spin" />
        ) : state === "queued" ? (
          <ClockIcon className="size-3" />
        ) : marked ? (
          <CheckIcon className="size-3" />
        ) : null}
      </span>
      <span className="min-w-0">
        <span
          className={cn(
            "block text-foreground",
            phone ? "text-base leading-5.5" : "text-sm leading-snug",
          )}
          dir={textDirection(label)}
        >
          {label}
          {state === "queued" ? <span className="sr-only">{gt`, waiting to send`}</span> : null}
        </span>
        {(phone && recommended) || (description && description !== label) ? (
          <span
            className={cn(
              "flex min-w-0 items-center gap-1",
              phone ? "text-sm leading-4.5" : "mt-0.5 text-xs leading-snug",
            )}
          >
            {phone && recommended ? (
              <span className="flex shrink-0 items-center gap-1 text-primary">
                <StarIcon className="size-3.5 fill-current" aria-hidden />
                {certainty === null ? gt`Recommended` : gt`Recommended, ${{ certainty }} % sure`}
              </span>
            ) : null}
            {description && description !== label ? (
              <span
                data-zen-detail=""
                className={cn("min-w-0 text-muted-foreground", !whole && "truncate")}
                dir={textDirection(description)}
              >
                {description}
              </span>
            ) : null}
          </span>
        ) : null}
      </span>
      <span className="mt-px flex items-center gap-2">
        {recommended && !phone && certainty !== null ? (
          <ZenCertainty certainty={certainty} />
        ) : null}
        {recommended && !phone ? (
          <kbd
            data-zen-enter-key=""
            aria-label={gt`Enter`}
            className="grid size-5 place-items-center rounded border border-border text-muted-foreground max-sm:hidden"
          >
            <CornerDownLeftIcon className="size-3" aria-hidden />
          </kbd>
        ) : null}
        {index < 9 && !phone ? (
          <kbd
            className={cn(
              "grid size-5 place-items-center rounded border border-border font-mono text-xs text-muted-foreground max-sm:hidden",
              digitsDim && "opacity-40",
            )}
          >
            {index + 1}
          </kbd>
        ) : null}
      </span>
    </SharedTooltipTrigger>
  );
  if (url === undefined) return row;
  return (
    <div className="relative">
      {row}
      <SharedTooltipTrigger
        label={gt`Open ${{ option: label }}`}
        render={
          <a
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            data-zen-option-link=""
            aria-label={gt`Open ${{ option: label }}`}
            className={cn(
              "absolute inset-y-0 end-0 grid place-items-center text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
              phone ? "min-h-12 w-12" : "min-h-11 w-11",
            )}
          />
        }
      >
        <ExternalLinkIcon className="size-4" aria-hidden />
      </SharedTooltipTrigger>
    </div>
  );
}
