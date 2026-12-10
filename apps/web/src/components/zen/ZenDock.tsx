import { useGT } from "gt-react";
import { ArrowUpIcon, ClockIcon, LoaderCircleIcon } from "lucide-react";
import { useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";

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
  waiting = false,
  sendsAlone = false,
  voice,
  above,
  actions,
  onKeyDown,
  phone = false,
  onFocusChange,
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
  /** The machine is offline: what is sent waits on this device until it is back. */
  waiting?: boolean;
  /** Something besides the text goes with a send, such as pinned notes, so empty text sends too. */
  sendsAlone?: boolean;
  voice?: ReactNode;
  /** What sits directly on the reply inside the same box: the options of a decision. */
  above?: ReactNode;
  /** Buttons in the reply row, before the send button: Done on a card to read. */
  actions?: ReactNode;
  /** Sees a key first; returning true means it was handled and the dock does nothing more. */
  onKeyDown?: (event: KeyboardEvent<HTMLTextAreaElement>) => boolean;
  /** The phone's dock: options and Done above a pill-shaped field, with no box around them. */
  phone?: boolean;
  /** The field gained or lost focus; on a phone the options fold away while he types. */
  onFocusChange?: (focused: boolean) => void;
  textareaRef?: RefObject<HTMLTextAreaElement | null>;
  className?: string;
}) {
  const gt = useGT();
  const [typing, setTyping] = useState(false);
  const ready = (value.trim().length > 0 || sendsAlone) && !disabled && !pending;
  const sendButton = (
    <Button
      size="icon"
      variant={ready ? (waiting ? "warning-outline" : "default") : "secondary"}
      disabled={!ready}
      aria-label={waiting ? gt`Send when the machine is back online` : submitLabel}
      title={
        pending ? gt`Sending` : waiting ? gt`Send when the machine is back online` : submitLabel
      }
      onClick={onSubmit}
    >
      {pending ? (
        <LoaderCircleIcon className="animate-spin" />
      ) : waiting ? (
        <ClockIcon />
      ) : (
        <ArrowUpIcon />
      )}
    </Button>
  );
  if (phone)
    return (
      <div data-zen-dock="" className={cn("flex w-full flex-col gap-2", className)}>
        {/* With the keyboard up the options and Done fold away; the reply rides on top. */}
        {typing ? null : above}
        {typing || !actions ? null : <div className="flex">{actions}</div>}
        <div className="flex items-end gap-1.5 rounded-2xl bg-card py-1.5 ps-4 pe-1.5 focus-within:ring-1 focus-within:ring-ring/60 focus-within:ring-inset">
          {/* An editor surface of the dock, not a standalone field, so it is a raw textarea. */}
          <textarea
            ref={textareaRef}
            rows={1}
            value={value}
            disabled={disabled}
            placeholder={placeholder}
            aria-label={label}
            className="field-sizing-content max-h-[9lh] min-h-9 min-w-0 flex-1 resize-none bg-transparent py-1.5 text-base leading-normal text-foreground outline-none wrap-anywhere placeholder:text-muted-foreground disabled:opacity-60"
            onFocus={() => {
              setTyping(true);
              onFocusChange?.(true);
            }}
            onBlur={() => {
              setTyping(false);
              onFocusChange?.(false);
            }}
            onChange={(event) => onChange(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (onKeyDown?.(event) === true) return;
              if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
              event.preventDefault();
              if (ready) onSubmit();
            }}
          />
          {voice}
          {sendButton}
        </div>
      </div>
    );
  return (
    <div
      data-zen-dock=""
      className={cn(
        "flex w-full flex-col rounded-2xl border bg-popover shadow-sm transition-colors focus-within:border-ring/60",
        lead ? "border-foreground/30" : "border-border/70",
        className,
      )}
    >
      {above ? <div className="px-3 pt-3 pb-1">{above}</div> : null}
      {actions ? <div className="px-3 pt-3 pb-1 [&>button]:w-full">{actions}</div> : null}
      <div className="flex flex-wrap items-end gap-1.5 py-1.5 ps-4 pe-1.5">
        {/* An editor surface of the dock, not a standalone field, so it is a raw textarea. */}
        <textarea
          ref={textareaRef}
          rows={1}
          value={value}
          disabled={disabled}
          placeholder={placeholder}
          aria-label={label}
          className="field-sizing-content max-h-[9lh] min-h-9 min-w-0 flex-1 resize-none bg-transparent py-1.5 text-base leading-normal text-foreground outline-none wrap-anywhere placeholder:text-muted-foreground disabled:opacity-60"
          onFocus={() => {
            setTyping(phone);
            onFocusChange?.(true);
          }}
          onBlur={() => {
            setTyping(false);
            onFocusChange?.(false);
          }}
          onChange={(event) => onChange(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (onKeyDown?.(event) === true) return;
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
            event.preventDefault();
            if (ready) onSubmit();
          }}
        />
        {voice}
        {sendButton}
      </div>
    </div>
  );
}
