import { useOpenInSystemBrowser } from "~/browser/useOpenInSystemBrowser";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isWebUrl } from "@t3tools/contracts/infoItems";

/** Opens an item's link in the system browser. */
export function useOpenItemUrl(environmentId: EnvironmentId) {
  const open = useOpenInSystemBrowser(environmentId);
  // Only web pages: an agent's link never starts a call, an intent or an app.
  return (url: string) =>
    !isWebUrl(url)
      ? console.warn("Refused an Agenda link that is no web page", { url })
      : void open(url).catch((cause: unknown) => {
          console.warn("Could not open an Agenda link", { url, cause });
        });
}
