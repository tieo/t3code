import {
  createClientErrorReporting,
  installClientErrorReporting,
  reportClientError,
} from "@t3tools/client-runtime/errorReporting";

import { APP_VERSION } from "./branding";
import { isElectron } from "./env";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { environmentPresentations } from "./state/presentation";

/** Reports through the intake the connected servers hand out; nothing is sent while none does. */
export function startErrorReporting(): void {
  const reporting = createClientErrorReporting({
    surface: isElectron ? "desktop" : "web",
    release: `t3code@${APP_VERSION}`,
  });
  installClientErrorReporting(reporting);
  appAtomRegistry.subscribe(environmentPresentations.presentationsAtom, reporting.observe, {
    immediate: true,
  });
  window.addEventListener("error", (event) => {
    // Cross-origin scripts report "Script error." with no error to describe.
    if (event.error === undefined || event.error === null) return;
    reportClientError({ kind: "unhandled", error: event.error });
  });
  window.addEventListener("unhandledrejection", (event) => {
    reportClientError({ kind: "unhandled", error: event.reason });
  });
}
