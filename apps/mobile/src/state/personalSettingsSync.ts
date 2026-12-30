import { startMobileSettingsSync } from "@t3tools/client-runtime/personal-settings-sync";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { environmentCatalog } from "../connection/catalog";
import { appAtomRegistry } from "./atom-registry";
import { mobilePreferencesAtom, saveMobilePreferences } from "./preferences";
import { connectedEnvironmentIdsAtom } from "./presentation";
import { serverEnvironment } from "./server";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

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
      await runAtomCommand(appAtomRegistry, saveMobilePreferences, patch);
    },
  });
}
