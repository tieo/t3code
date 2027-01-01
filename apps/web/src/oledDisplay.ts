import { reportClientError } from "@t3tools/client-runtime/errorReporting";

type ScreenDetails = EventTarget & { readonly currentScreen: { readonly label: string } };
type DisplayWindow = Window & { getScreenDetails?: () => Promise<ScreenDetails> };

// Model labels verified against manufacturer panel specifications.
const OLED_MODELS = new Set(["odyssey g73sh"]);

function isOledDisplay(label: string): boolean {
  const model = label
    .trim()
    .toLowerCase()
    .replace(/^(?:sam|samsung)\s+/, "");
  return OLED_MODELS.has(model);
}

export function supportsOledDisplay(): boolean {
  return (
    typeof window !== "undefined" &&
    !window.desktopBridge &&
    typeof (window as DisplayWindow).getScreenDetails === "function"
  );
}

export async function requestScreenAccess(): Promise<void> {
  await (window as DisplayWindow).getScreenDetails?.();
}

export async function trackOledDisplay(
  signal: AbortSignal,
  onChange: (oled: boolean) => void,
): Promise<void> {
  const displayWindow: DisplayWindow = window;
  const getScreenDetails = displayWindow.getScreenDetails?.bind(displayWindow);
  if (!getScreenDetails) return;

  const reportFailure = (error: unknown) => {
    if (signal.aborted) return;
    onChange(false);
    if (!(error instanceof DOMException && error.name === "NotAllowedError")) {
      reportClientError({ kind: "oled-display-detection-failed", error });
    }
  };
  try {
    const permission = await window.navigator.permissions.query({
      name: "window-management" as PermissionName,
    });
    if (signal.aborted) return;
    let activeTracking: AbortController | undefined;
    const updatePermission = () => {
      activeTracking?.abort();
      if (permission.state !== "granted") {
        onChange(false);
        return;
      }
      const tracking = new AbortController();
      activeTracking = tracking;
      const listenerSignal = AbortSignal.any([signal, tracking.signal]);
      void getScreenDetails()
        .then((details) => {
          if (listenerSignal.aborted) return;
          const updateScreen = () => onChange(isOledDisplay(details.currentScreen.label));
          details.addEventListener("currentscreenchange", updateScreen, { signal: listenerSignal });
          updateScreen();
        })
        .catch((error: unknown) => {
          if (!listenerSignal.aborted) reportFailure(error);
        });
    };
    permission.addEventListener("change", updatePermission, { signal });
    updatePermission();
  } catch (error) {
    reportFailure(error);
  }
}
