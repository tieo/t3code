import { startMobileSettingsSync } from "@t3tools/client-runtime/personal-settings-sync";
import { environmentCatalog } from "./environments.ts";
import { preferencesAtom, preferencesLoadedAtom, savePreferences } from "./preferences.ts";
import { appAtomRegistry } from "./registry.ts";
import { serverEnvironment } from "./server.ts";
import { connectedEnvironmentIdsAtom } from "./threadList.ts";
import * as Atom from "effect/reactivity/Atom";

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
    save: ({ themeMode, ...patch }) =>
      savePreferences({
        ...patch,
        ...(themeMode === undefined ? {} : { theme: themeMode === "system" ? "auto" : themeMode }),
      }),
  });
}
