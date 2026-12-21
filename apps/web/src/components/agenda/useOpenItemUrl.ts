import type { EnvironmentId } from "@t3tools/contracts";
import { isWebUrl } from "@t3tools/contracts";

import { useOpenInSystemBrowser } from "~/browser/useOpenInSystemBrowser";

/** Opens an item's link in the system browser. */
export function useOpenItemUrl(environmentId: EnvironmentId | null) {
  const open = useOpenInSystemBrowser(environmentId);
  // Only web pages: an agent's link never starts a call, an intent or an app.
  return (url: string) =>
    !isWebUrl(url)
      ? console.warn("Refused an Agenda link that is no web page", { url })
      : void open(url).catch((cause: unknown) => {
          console.warn("Could not open an Agenda link", { url, cause });
        });
}
