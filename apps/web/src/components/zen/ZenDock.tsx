import { useGT } from "gt-react";
import { ArrowUpIcon, LoaderCircleIcon } from "lucide-react";
import type { ReactNode, RefObject } from "react";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";

/**
 * The answer field: free text for a question, feedback for an approval, a reply to a thread.
 * `lead` gives it the bright edge when it is the only way to answer.
 */
export function ZenDock({
  value,
  onChange,
  onSubmit,
  placeholder,
  label,
  submitLabel,
  lead = false,
  disabled = false,
  pending = false,
  voice,
  textareaRef,
  className,
}: {
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  placeholder: string;
  label: string;
  submitLabel: string;
  lead?: boolean;
  disabled?: boolean;
  pending?: boolean;
  voice?: ReactNode;
  textareaRef?: RefObject<HTMLTextAreaElement | null>;
  className?: string;
}) {
  const gt = useGT();
  const ready = value.trim().length > 0 && !disabled && !pending;
  return (
    <div
      data-zen-dock=""
      className={cn(
        "flex w-full flex-wrap items-end gap-1.5 rounded-2xl border bg-popover py-1.5 ps-4 pe-1.5 shadow-sm transition-colors focus-within:border-ring/60 dark:bg-input/32",
        lead ? "border-foreground/30" : "border-border/70",
        className,
      )}
    >
      {/* An editor surface of the dock, not a standalone field, so it is a raw textarea. */}
      <textarea
        ref={textareaRef}
        rows={1}
        value={value}
        disabled={disabled}
        placeholder={placeholder}
        aria-label={label}
        className="field-sizing-content max-h-[9lh] min-h-9 min-w-0 flex-1 resize-none bg-transparent py-1.5 text-base leading-normal text-foreground outline-none wrap-anywhere placeholder:text-muted-foreground disabled:opacity-60"
        onChange={(event) => onChange(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
          event.preventDefault();
          if (ready) onSubmit();
        }}
      />
      {voice}
      <Button
        size="icon"
        variant={ready ? "default" : "secondary"}
        disabled={!ready}
        aria-label={submitLabel}
        title={pending ? gt`Sending` : submitLabel}
        onClick={onSubmit}
      >
        {pending ? <LoaderCircleIcon className="animate-spin" /> : <ArrowUpIcon />}
      </Button>
    </div>
  );
}
