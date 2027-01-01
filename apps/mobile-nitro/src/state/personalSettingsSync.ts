import { startMobileSettingsSync } from "@t3tools/client-runtime/personal-settings-sync";
import {
  customMobileThemeId,
  DEFAULT_MOBILE_THEME_ID,
  isMobileThemeId,
  readSavedMobileThemes,
  type MobileThemeChoice,
  type MobileThemeId,
} from "@t3tools/shared/mobileTheme";
import type { ThemeDefinition } from "@t3tools/shared/themePalettes";
import { environmentCatalog } from "./environments.ts";
import {
  preferencesAtom,
  preferencesLoadedAtom,
  readPreferences,
  savePreferences,
} from "./preferences.ts";
import { appAtomRegistry } from "./registry.ts";
import { serverEnvironment } from "./server.ts";
import { connectedEnvironmentIdsAtom } from "./threadList.ts";
import * as Atom from "effect/reactivity/Atom";

function toThemeId(
  choice: MobileThemeChoice | undefined,
  customThemes: ReadonlyArray<ThemeDefinition>,
): MobileThemeId | undefined {
  if (choice === undefined) return undefined;
  if (isMobileThemeId(choice)) return choice;
  const custom = customThemes.find((theme) => theme.id === choice);
  return custom === undefined ? DEFAULT_MOBILE_THEME_ID : customMobileThemeId(custom);
}

export function installPersonalSettingsSync() {
  return startMobileSettingsSync({
    registry: appAtomRegistry,
    server: serverEnvironment,
    reactNative: false,
    catalog: environmentCatalog.catalogValueAtom,
    connected: connectedEnvironmentIdsAtom,
    preferences: Atom.make((get) => {
      if (!get(preferencesLoadedAtom)) return null;
      const prefs = get(preferencesAtom);
      return { ...prefs, themeMode: prefs.theme === "auto" ? ("system" as const) : prefs.theme };
    }),
    save: ({ themeMode, lightThemeId, darkThemeId, customThemes, ...patch }) => {
      const convertedThemes =
        customThemes === undefined ? undefined : readSavedMobileThemes(customThemes);
      const knownThemes: ReadonlyArray<ThemeDefinition> =
        convertedThemes === undefined
          ? readPreferences().customThemes
          : [...convertedThemes, ...readPreferences().customThemes];
      const lightId = toThemeId(lightThemeId, knownThemes);
      const darkId = toThemeId(darkThemeId, knownThemes);
      return savePreferences({
        ...patch,
        ...(themeMode === undefined ? {} : { theme: themeMode === "system" ? "auto" : themeMode }),
        ...(convertedThemes === undefined ? {} : { customThemes: convertedThemes }),
        ...(lightId === undefined ? {} : { lightThemeId: lightId }),
        ...(darkId === undefined ? {} : { darkThemeId: darkId }),
      });
    },
  });
}
