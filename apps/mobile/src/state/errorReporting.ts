import {
  createClientErrorReporting,
  installClientErrorReporting,
} from "@t3tools/client-runtime/errorReporting";
import Constants from "expo-constants";
import { AppState, Platform } from "react-native";

import { appAtomRegistry } from "./atom-registry";
import { environmentPresentations } from "./presentation";

/** Reports through the intake the connected servers hand out; nothing is sent while none does. */
export function installErrorReporting(): () => void {
  const reporting = createClientErrorReporting({
    surface: "mobile",
    release: `t3code@${Constants.expoConfig?.version ?? "0.0.0"}`,
    tags: { os: Platform.OS },
  });
  installClientErrorReporting(reporting);
  const subscription = AppState.addEventListener("change", (state) =>
    reporting.setActive(state === "active"),
  );
  reporting.setActive(
    AppState.currentState !== "background" && AppState.currentState !== "inactive",
  );
  const unsubscribe = appAtomRegistry.subscribe(
    environmentPresentations.presentationsAtom,
    reporting.observe,
    { immediate: true },
  );
  const previous = ErrorUtils.getGlobalHandler();
  ErrorUtils.setGlobalHandler((error, isFatal) => {
    reporting.report({ kind: "unhandled", level: isFatal === true ? "fatal" : "error", error });
    previous(error, isFatal);
  });
  return () => {
    subscription.remove();
    unsubscribe();
    reporting.setActive(false);
    ErrorUtils.setGlobalHandler(previous);
  };
}
