import type { SnoozePreset } from "@t3tools/client-runtime/state/thread-settled";
import { msg, T, useGT, useMessages } from "gt-react";
import { BellIcon, CheckIcon, CircleHelpIcon, ClockIcon, Undo2Icon } from "lucide-react";
import type { ReactElement } from "react";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import type { ZenUndoAction } from "./zenMachine";
import {
  Menu,
  MenuCheckboxItem,
  MenuItem,
  MenuItemDetail,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";

/** Snooze presets for a thread, then Custom, then whether a question or approval wakes it early. */
export function ZenSnoozeMenu({
  presets,
  trigger,
  wakeEarly,
  onSnooze,
  onCustom,
  onWakeEarlyChange,
}: {
  presets: ReadonlyArray<SnoozePreset>;
  trigger: ReactElement;
  /** Null when the thread's machine has no such setting. */
  wakeEarly: boolean | null;
  onSnooze: (preset: SnoozePreset) => void;
  onCustom: () => void;
  onWakeEarlyChange: (wakeEarly: boolean) => void;
}) {
  const gt = useGT();
  return (
    <Menu>
      <MenuTrigger render={trigger} />
      <MenuPopup align="end" width="content">
        {presets.map((preset) => (
          <MenuItem key={preset.id} onClick={() => onSnooze(preset)}>
            <span>{preset.label}</span>
            {preset.whenLabel ? <MenuItemDetail>{preset.whenLabel}</MenuItemDetail> : null}
          </MenuItem>
        ))}
        <MenuSeparator />
        <MenuItem onClick={onCustom}>{gt`Custom…`}</MenuItem>
        {wakeEarly !== null ? (
          <>
            <MenuSeparator />
            <MenuCheckboxItem
              indicatorPlacement="end"
              checked={wakeEarly}
              onCheckedChange={onWakeEarlyChange}
            >
              <T>Wake early for a question or approval</T>
            </MenuCheckboxItem>
          </>
        ) : null}
      </MenuPopup>
    </Menu>
  );
}

export function ZenSnoozeButton(props: React.ComponentProps<typeof Button>) {
  const gt = useGT();
  return (
    <Button
      size="icon"
      variant="ghost-muted"
      aria-label={gt`Snooze this thread`}
      title={gt`Snooze this thread (S)`}
      {...props}
    >
      <ClockIcon />
    </Button>
  );
}

export function ZenRemindButton(props: React.ComponentProps<typeof Button>) {
  const gt = useGT();
  return (
    <Button size="xl" variant="outline" title={gt`Show it again later`} {...props}>
      <BellIcon />
      <T>Remind me</T>
    </Button>
  );
}

/** Nothing waits; Zen says so and offers the way back. */
/** Nothing left to answer, or, while a machine's open requests are unknown, no claim that none wait. */
export function ZenEmpty({
  unknownMachines,
  onLeave,
}: {
  unknownMachines: ReadonlyArray<string>;
  onLeave: () => void;
}) {
  const gt = useGT();
  const unknown = unknownMachines.length > 0;
  return (
    <div className="flex min-h-full flex-col items-center justify-center gap-6 p-6">
      <div
        className={cn(
          "grid size-22 place-items-center rounded-full border-2 border-border",
          unknown ? "text-muted-foreground" : "text-success",
        )}
      >
        {unknown ? (
          <CircleHelpIcon className="size-7.5" aria-hidden />
        ) : (
          <CheckIcon className="size-7.5" aria-hidden />
        )}
      </div>
      <p className="m-0 text-center text-lg font-medium text-foreground">
        {unknown
          ? gt`Open requests on ${{ machines: unknownMachines.join(", ") }} are unknown`
          : gt`Nothing waiting`}
      </p>
      <Button variant="outline" size="lg" title={gt`Back to the threads (Esc)`} onClick={onLeave}>
        <T>Leave Zen</T>
      </Button>
    </div>
  );
}

/** An answer or a reply has no bar: the next card is the whole sign that it went. */
type ZenUndoBarAction = Exclude<ZenUndoAction, "answered" | "replied">;

const UNDO_SUMMARY = {
  done: msg("Marked read"),
  kept: msg("Pinned and marked read"),
  snoozed: msg("Snoozed"),
  closed: msg("Request closed"),
} satisfies Record<ZenUndoBarAction, unknown>;

/** What the last action did, with its way back while one exists. */
export function ZenUndoBar({
  action,
  shortcutLabel,
  onUndo,
}: {
  action: ZenUndoBarAction;
  shortcutLabel: string | null;
  onUndo: (() => void) | null;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <div
      role="status"
      className={cn(
        "pointer-events-auto flex items-center gap-3 rounded-xl border border-border bg-popover text-sm text-foreground shadow-lg/10",
        onUndo ? "py-1.5 ps-4 pe-1.5" : "px-4 py-2.5",
      )}
    >
      <span>{m(UNDO_SUMMARY[action])}</span>
      {onUndo ? (
        <Button
          size="sm"
          variant="ghost"
          title={shortcutLabel ? gt`Undo (${{ shortcut: shortcutLabel }})` : gt`Undo`}
          onClick={onUndo}
        >
          <Undo2Icon />
          <T>Undo</T>
        </Button>
      ) : null}
    </div>
  );
}
