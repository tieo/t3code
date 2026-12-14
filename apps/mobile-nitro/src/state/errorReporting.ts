import {
  createClientErrorReporting,
  installClientErrorReporting,
} from "@t3tools/client-runtime/errorReporting";
import { Platform } from "nitro-ui-core";

import { currentAppState, onAppStateChange } from "../platform/deviceSignals.ts";
import { t3Platform } from "../platform/native.ts";
import { environmentPresentations } from "./environments.ts";
import { appAtomRegistry } from "./registry.ts";

type GlobalErrorHandler = (error: unknown, isFatal?: boolean) => void;

interface GlobalErrorUtils {
  readonly getGlobalHandler: () => GlobalErrorHandler;
  readonly setGlobalHandler: (handler: GlobalErrorHandler) => void;
}

interface PromiseRejectionTracker {
  readonly enablePromiseRejectionTracker?: (options: {
    readonly allRejections: boolean;
    readonly onUnhandled: (id: number, rejection: unknown) => void;
  }) => void;
}

/** Reports through the intake the connected servers hand out; nothing is sent while none does. */
export function installErrorReporting(): () => void {
  const reporting = createClientErrorReporting({
    surface: "mobile-nitro",
    release: `t3code@${t3Platform().getAppBuild().version || "0.0.0"}`,
    tags: { os: Platform.OS },
  });
  installClientErrorReporting(reporting);
  const unsubscribeState = onAppStateChange((state) => reporting.setActive(state === "active"));
  reporting.setActive(currentAppState() === "active");
  const unsubscribe = appAtomRegistry.subscribe(
    environmentPresentations.presentationsAtom,
    reporting.observe,
    { immediate: true },
  );
  const errorUtils: GlobalErrorUtils | undefined = Reflect.get(globalThis, "ErrorUtils");
  const previous = errorUtils?.getGlobalHandler();
  errorUtils?.setGlobalHandler((error, isFatal) => {
    reporting.report({ kind: "unhandled", level: isFatal === true ? "fatal" : "error", error });
    previous?.(error, isFatal);
  });
  // React Native tracks unhandled rejections only in development, for LogBox.
  if (!__DEV__) {
    const hermes = Reflect.get(globalThis, "HermesInternal") as unknown as
      | PromiseRejectionTracker
      | undefined;
    hermes?.enablePromiseRejectionTracker?.({
      allRejections: true,
      onUnhandled: (_id, rejection) => reporting.report({ kind: "unhandled", error: rejection }),
    });
  }
  return () => {
    unsubscribeState();
    unsubscribe();
    reporting.setActive(false);
    if (previous !== undefined) errorUtils?.setGlobalHandler(previous);
  };
}
