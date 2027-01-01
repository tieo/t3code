import { startMobileSettingsSync } from "@t3tools/client-runtime/personal-settings-sync";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { environmentCatalog } from "../connection/catalog";
import { appAtomRegistry } from "./atom-registry";
import { mobilePreferencesAtom, saveMobilePreferences } from "./preferences";
import { connectedEnvironmentIdsAtom } from "./presentation";
import type { ThemeDefinition } from "@t3tools/shared/themePalettes";
import { serverEnvironment } from "./server";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

function isThemeDefinition(value: unknown): value is ThemeDefinition {
  if (typeof value !== "object" || value === null) return false;
  const theme = value as Record<string, unknown>;
  const colors = theme.colors;
  return (
    typeof theme.id === "string" &&
    typeof theme.label === "string" &&
    (theme.appearance === "light" || theme.appearance === "dark") &&
    typeof colors === "object" &&
    colors !== null &&
    typeof (colors as Record<string, unknown>).canvas === "string"
  );
}

function toThemeDefinitions(customThemes: ReadonlyArray<unknown>): ReadonlyArray<ThemeDefinition> {
  return customThemes.filter(isThemeDefinition);
}

export function installPersonalSettingsSync() {
  return startMobileSettingsSync({
    registry: appAtomRegistry,
    server: serverEnvironment,
    reactNative: true,
    catalog: environmentCatalog.catalogValueAtom,
    connected: connectedEnvironmentIdsAtom,
    preferences: Atom.make((get) => {
      const state = get(mobilePreferencesAtom);
      if (!AsyncResult.isSuccess(state)) return null;
      const prefs = state.value;
      return {
        ...prefs,
        lightThemeId: prefs.lightThemeId ?? prefs.themeId ?? "t3-code",
        darkThemeId: prefs.darkThemeId ?? prefs.themeId ?? "t3-code",
      };
    }),
    save: async (patch) => {
      const { customThemes, ...rest } = patch;
      await runAtomCommand(appAtomRegistry, saveMobilePreferences, {
        ...rest,
        ...(customThemes === undefined ? {} : { customThemes: toThemeDefinitions(customThemes) }),
      });
    },
  });
}
