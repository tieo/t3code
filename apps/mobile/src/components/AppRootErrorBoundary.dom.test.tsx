// state:ui.content=ready,error
import { createRootRecoveryBudget } from "@t3tools/client-runtime/rootRecovery";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { AppRootErrorBoundary, type RootErrorReportInfo } from "./AppRootErrorBoundary";

describe("AppRootErrorBoundary", () => {
  let container: HTMLDivElement;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
    container.remove();
  });

  it("auto-recovers from a transient root render crash and reports it", () => {
    let shouldCrash = true;
    function FlakyApp() {
      if (shouldCrash) {
        throw new Error("transient root render crash");
      }
      return <div data-testid="app-ok">App Ready</div>;
    }

    const reports: Array<{ readonly error: unknown; readonly info: RootErrorReportInfo }> = [];
    const hideSplash = vi.fn();
    let pendingRecovery: (() => void) | null = null;
    const scheduleRecovery = (run: () => void) => {
      pendingRecovery = run;
      return () => {
        pendingRecovery = null;
      };
    };

    const root = createRoot(container);
    act(() => {
      root.render(
        <AppRootErrorBoundary
          budget={createRootRecoveryBudget({ now: () => 1_000 })}
          reportError={(error, info) => reports.push({ error, info })}
          hideSplash={hideSplash}
          scheduleRecovery={scheduleRecovery}
        >
          <FlakyApp />
        </AppRootErrorBoundary>,
      );
    });

    expect(hideSplash).toHaveBeenCalledTimes(1);
    expect(reports).toHaveLength(1);
    expect(reports[0]!.info).toMatchObject({
      source: "render",
      action: "auto-recover",
      attempt: 1,
    });
    expect(pendingRecovery).not.toBeNull();

    shouldCrash = false;
    act(() => {
      pendingRecovery?.();
    });
    expect(container.textContent).toContain("App Ready");

    act(() => root.unmount());
  });

  it("falls back to a reload screen after repeated crashes and recovers on manual reload", () => {
    let shouldCrash = true;
    function CrashingApp() {
      if (shouldCrash) throw new Error("persistent root crash");
      return <div>Recovered After Manual Reload</div>;
    }

    const reports: Array<RootErrorReportInfo> = [];
    const scheduled: Array<() => void> = [];
    const root = createRoot(container);

    act(() => {
      root.render(
        <AppRootErrorBoundary
          budget={createRootRecoveryBudget({ limit: 2, now: () => 5_000 })}
          reportError={(_error, info) => reports.push(info)}
          hideSplash={vi.fn()}
          scheduleRecovery={(run) => {
            scheduled.push(run);
            return () => {};
          }}
        >
          <CrashingApp />
        </AppRootErrorBoundary>,
      );
    });

    // Attempt 1 -> auto-recover
    expect(reports.at(-1)).toMatchObject({ action: "auto-recover", attempt: 1 });
    act(() => scheduled.shift()?.());

    // Attempt 2 -> auto-recover
    expect(reports.at(-1)).toMatchObject({ action: "auto-recover", attempt: 2 });
    act(() => scheduled.shift()?.());

    // Attempt 3 -> fallback UI with Reload app button (never blank, never infinite loop)
    expect(reports.at(-1)).toMatchObject({ action: "fallback", attempt: 3 });
    expect(container.textContent).toContain("T3 Code ran into a problem");
    expect(container.textContent).toContain("Error: persistent root crash");

    const reloadButton = container.querySelector("button, [role='button']");
    expect(reloadButton?.textContent).toContain("Reload app");

    shouldCrash = false;
    act(() => {
      reloadButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(container.textContent).toContain("Recovered After Manual Reload");

    act(() => root.unmount());
  });

  it("recovers and reports when startup loading fails", () => {
    const reports: Array<RootErrorReportInfo> = [];
    const onRetryStartup = vi.fn();
    let pendingRecovery: (() => void) | null = null;
    const root = createRoot(container);

    act(() => {
      root.render(
        <AppRootErrorBoundary
          startupError={new Error("module init failed")}
          onRetryStartup={onRetryStartup}
          budget={createRootRecoveryBudget({ limit: 1, now: () => 1_000 })}
          reportError={(_error, info) => reports.push(info)}
          hideSplash={vi.fn()}
          scheduleRecovery={(run) => {
            pendingRecovery = run;
            return () => {};
          }}
        />,
      );
    });

    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      source: "startup",
      action: "auto-recover",
      attempt: 1,
    });

    act(() => {
      pendingRecovery?.();
    });
    expect(onRetryStartup).toHaveBeenCalledTimes(1);

    act(() => root.unmount());
  });
});
