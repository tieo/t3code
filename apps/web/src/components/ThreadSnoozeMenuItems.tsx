import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { T, useMessages } from "gt-react";
import { pickSnoozePreset, resolveSnoozePresets, type SnoozePreset } from "./Sidebar.snooze";
import { requestCustomSnooze } from "./customSnoozeDialogStore";
import { MenuItem, MenuItemDetail, MenuSeparator } from "./ui/menu";

export function ThreadSnoozeMenuItems({
  open,
  environmentId,
  timestampFormat,
  onSnooze,
}: {
  readonly open: boolean;
  readonly environmentId: EnvironmentId;
  readonly timestampFormat: TimestampFormat;
  readonly onSnooze: (choice: Pick<SnoozePreset, "snoozedUntil">) => void;
}) {
  const messages = useMessages();
  const presets = open
    ? // oxlint-disable-next-line react/purity -- Resolve time-dependent presets when the menu opens.
      resolveSnoozePresets(new Date(), timestampFormat, environmentId, messages)
    : [];
  return (
    <>
      {presets.map((preset) => (
        <MenuItem
          key={preset.id}
          onClick={(event) => {
            event.stopPropagation();
            const picked = pickSnoozePreset(
              presets,
              preset.id,
              timestampFormat,
              environmentId,
              messages,
            );
            if (picked) onSnooze(picked);
          }}
        >
          {preset.label}
          <MenuItemDetail>{preset.whenLabel}</MenuItemDetail>
        </MenuItem>
      ))}
      {presets.length > 0 ? <MenuSeparator /> : null}
      <MenuItem
        onClick={async (event) => {
          event.stopPropagation();
          const choice = await requestCustomSnooze();
          if (choice) onSnooze(choice);
        }}
      >
        <T>Custom…</T>
      </MenuItem>
    </>
  );
}
