import { useState } from "react";
import { useGT } from "gt-react";
import { BUILT_IN_THEMES } from "@t3tools/shared/themePalettes";
import { useCustomThemes } from "../../hooks/useCustomThemes";
import { useEnvironmentThemeDefinitions } from "../../hooks/useEnvironmentTheme";
import { setOledTheme, useTheme } from "../../hooks/useTheme";
import { supportsOledDisplay } from "../../oledDisplay";
import { getThemeModes, OLED_THEME } from "../../themePalette";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import { SettingsRow } from "./settingsLayout";

export function OledThemeRow() {
  const gt = useGT();
  const { oledTheme } = useTheme();
  const customThemes = useCustomThemes();
  const environmentThemes = useEnvironmentThemeDefinitions();
  const [pending, setPending] = useState(false);
  if (!supportsOledDisplay()) return null;

  const label = gt`OLED theme`;
  const off = gt`Off`;
  const choices = new Map<string, string>();
  for (const theme of [OLED_THEME, ...BUILT_IN_THEMES, ...customThemes, ...environmentThemes]) {
    if (!choices.has(theme.id) && getThemeModes(theme).includes("dark")) {
      choices.set(theme.id, theme.label);
    }
  }
  async function changeTheme(value: string) {
    setPending(true);
    const result = await setOledTheme(value === "" ? null : value).finally(() => setPending(false));
    if (result !== "saved") {
      toastManager.add({
        type: "error",
        title:
          result === "permission" ? gt`Display access required` : gt`Could not save your theme`,
      });
    }
  }

  return (
    <SettingsRow
      title={label}
      devicePreference
      control={
        <div className="w-full sm:w-44">
          <Select
            value={oledTheme ?? ""}
            disabled={pending}
            onValueChange={(value) => {
              if (value !== null) void changeTheme(value);
            }}
          >
            <SelectTrigger
              size="sm"
              className="w-full min-w-0"
              aria-label={label}
              aria-busy={pending}
            >
              <SelectValue>
                {pending ? gt`Saving` : (choices.get(oledTheme ?? "") ?? off)}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              <SelectItem value="">{off}</SelectItem>
              {Array.from(choices, ([id, name]) => (
                <SelectItem key={id} value={id}>
                  {name}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      }
    />
  );
}
