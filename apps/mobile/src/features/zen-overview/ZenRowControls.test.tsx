import type { ZenRowItem } from "@t3tools/client-runtime/state/zen-overview";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { harness } = vi.hoisted(() => ({
  harness: { detailReads: vi.fn(() => ({})) },
}));

vi.mock("./zenReading", async () => {
  const { createZenReadingStore } = await import("@t3tools/client-runtime/state/zen-overview");
  return {
    zenReading: createZenReadingStore(
      async () => null,
      async () => {},
    ),
  };
});
vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => null }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button type="button" onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../components/ui/Menu", () => ({ Menu: () => null }));
vi.mock("../../lib/openExternalUrl", () => ({ tryOpenExternalUrl: vi.fn() }));
vi.mock("../../state/server", () => ({ serverEnvironment: {} }));
vi.mock("../../state/session", () => ({ useEnvironmentScope: () => true }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../../state/threads", () => ({
  environmentThreadDetails: { pendingRequestsAtom: harness.detailReads },
  threadEnvironment: {},
}));

const { ZenRowControls, ZenPauseContext } = await import("./ZenRowControls");

const approval = (index: number): ZenRowItem => ({
  key: `request:${index}`,
  type: "approval",
  text: `rm -rf build-${index}`,
  at: "2026-01-01T00:00:00.000Z",
  tick: null,
  open: true,
  requestId: RuntimeRequestId.make(`request-${index}`),
  inlineAnswer: { kind: "approval", live: true },
});

it("answers approvals from the thread shell without opening any thread's detail", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  const pause = vi.fn();
  act(() =>
    root.render(
      <ZenPauseContext.Provider value={pause}>
        {[1, 2, 3].map((index) => (
          <ZenRowControls
            key={index}
            item={approval(index)}
            thread={{
              environmentId: EnvironmentId.make("environment"),
              threadId: ThreadId.make(`thread-${index}`),
            }}
          />
        ))}
      </ZenPauseContext.Provider>,
    ),
  );
  expect(harness.detailReads).toHaveBeenCalledTimes(0);
  expect(container.querySelectorAll("button")).toHaveLength(6);
  expect(container.textContent).toContain("rm -rf build-3");
  const choice = container.querySelector("button")!;
  act(() => choice.click());
  expect(pause).toHaveBeenCalledOnce();
  expect(container.querySelectorAll("button")).toHaveLength(7);
  act(() => choice.click());
  expect(pause).toHaveBeenCalledTimes(2);
  expect(container.querySelectorAll("button")).toHaveLength(6);
  act(() => root.unmount());
});
