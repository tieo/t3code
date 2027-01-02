// Must stay first: the render counter and behavior probe wrap the DevTools hook before any React commit.
import "./src/features/development/render-counter-entry";
import "./src/features/development/behavior-probe-entry";
// Crash reporting loads preferences, which can load GT and capture Hermes's Intl constructors.
import "./src/i18n/intl-polyfills";
import "./src/features/files/text-decoder-polyfill";
import "./src/i18n/initializeI18n";
// Record errors thrown while the rest of the app loads.
import "./src/features/observability/observe";
// Pin the splash screen and start storage/connection startup before evaluating App's UI graph.
import { reportClientError } from "@t3tools/client-runtime/errorReporting";
import { Observe } from "expo-observe";
import * as SplashScreen from "expo-splash-screen";
import {
  AppRootErrorBoundary,
  type RootErrorReportInfo,
} from "./src/components/AppRootErrorBoundary";
import { waitForEarlyStartup } from "./src/startup";
import { registerRootComponent } from "expo";
import { createElement, useCallback, useEffect, useState, type ComponentType } from "react";
import { LogBox } from "react-native";

if (process.env.EXPO_PUBLIC_SHOWCASE === "1") {
  LogBox.ignoreAllLogs();
}

let loadedApp: ComponentType | null = null;
let loadAppPromise: Promise<ComponentType> | null = null;

function loadApp(): ComponentType {
  if (loadedApp !== null) return loadedApp;
  require("react-native-gesture-handler");
  const { featureFlags } = require("react-native-screens") as typeof import("react-native-screens");
  // Enables iOS FormSheet sizing for nested native stacks in non-fitToContents sheets.
  featureFlags.experiment.synchronousScreenUpdatesEnabled = true;
  loadedApp = (require("./src/App") as typeof import("./src/App")).default;
  return loadedApp;
}

function startAppLoad(): Promise<ComponentType> {
  loadAppPromise ??= waitForEarlyStartup()
    .then(loadApp)
    .catch((error: unknown) => {
      loadAppPromise = null;
      throw error;
    });
  return loadAppPromise;
}

void startAppLoad().catch(() => {});

function reportRootError(error: unknown, info: RootErrorReportInfo): void {
  try {
    Observe.reportError(error);
  } catch {
    // Best effort: reporting must never rethrow inside the root boundary.
  }
  try {
    reportClientError({
      kind: info.source === "startup" ? "root-startup-error" : "root-render-error",
      level: "error",
      error,
      tags: {
        recovery: info.action,
        attempt: String(info.attempt),
      },
      ...(info.componentStack ? { extra: { componentStack: info.componentStack } } : {}),
    });
  } catch {
    // Best effort: reporting must never rethrow inside the root boundary.
  }
}

function hideLaunchSplash(): void {
  try {
    SplashScreen.hide();
  } catch {
    // Best effort: hiding the splash screen must never rethrow inside the root boundary.
  }
}

function LaunchRoot() {
  const [App, setApp] = useState<ComponentType | null>(() => loadedApp);
  const [startupError, setStartupError] = useState<unknown>(undefined);

  const retryStartup = useCallback(() => {
    setStartupError(undefined);
  }, []);

  useEffect(() => {
    if (App !== null || startupError !== undefined) return;
    let active = true;
    void startAppLoad().then(
      (resolved) => {
        if (active) setApp(() => resolved);
      },
      (error: unknown) => {
        if (active) setStartupError(error);
      },
    );
    return () => {
      active = false;
    };
  }, [App, startupError]);

  return createElement(
    AppRootErrorBoundary,
    {
      startupError,
      onRetryStartup: retryStartup,
      reportError: reportRootError,
      hideSplash: hideLaunchSplash,
    },
    App === null ? null : createElement(App),
  );
}

registerRootComponent(LaunchRoot);
