import type { ZenRowItem } from "@t3tools/client-runtime/state/zen-overview";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { harness } = vi.hoisted(() => ({
  harness: { command: vi.fn(), detailReads: vi.fn(() => ({})) },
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
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeAppearance: "dark" }),
}));
vi.mock("react-native", () => ({
  Pressable: ({
    children,
    onPress,
    disabled,
  }: {
    children: ReactNode;
    onPress: () => void;
    disabled: boolean;
  }) => (
    <button type="button" disabled={disabled} onClick={onPress}>
      {children}
    </button>
  ),
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => null }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    onPress,
    disabled,
    loading,
  }: {
    label: string;
    disabled?: boolean;
    loading?: boolean;
    onPress: () => void;
  }) => (
    <button type="button" disabled={disabled || loading} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../components/ui/Menu", () => ({ Menu: () => null }));
vi.mock("../../lib/openExternalUrl", () => ({ tryOpenExternalUrl: vi.fn() }));
vi.mock("../../state/server", () => ({ serverEnvironment: {} }));
vi.mock("../../state/session", () => ({ useEnvironmentScope: () => true }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => harness.command }));
vi.mock("../../state/threads", () => ({
  environmentThreadDetails: { pendingRequestsAtom: harness.detailReads },
  threadEnvironment: {},
}));

const { ZenRowControls, ZenPauseContext, ZenReviewContext } = await import("./ZenRowControls");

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
  const choice = container.querySelector("button")!;
  act(() => choice.click());
  expect(pause).toHaveBeenCalledOnce();
  expect(container.querySelectorAll("button")).toHaveLength(7);
  act(() => choice.click());
  expect(pause).toHaveBeenCalledTimes(2);
  expect(container.querySelectorAll("button")).toHaveLength(6);
  act(() => root.unmount());
});

it("locks the draft during submission and retains it on interruption", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  const pending = Promise.withResolvers<unknown>();
  harness.command.mockReturnValueOnce(pending.promise);
  const controls = (
    <ZenRowControls
      item={approval(5)}
      thread={{
        environmentId: EnvironmentId.make("environment"),
        threadId: ThreadId.make("thread"),
      }}
    />
  );
  act(() => root.render(controls));
  const [decline, allow] = container.querySelectorAll("button");
  act(() => allow!.click());
  const send = container.querySelectorAll("button")[2]!;
  act(() => send.click());
  expect(decline!.disabled).toBe(true);
  expect(allow!.disabled).toBe(true);
  expect(send.disabled).toBe(true);
  act(() => root.render(null));
  act(() => root.render(controls));
  const resumedSend = container.querySelectorAll("button")[2]!;
  expect(resumedSend.disabled).toBe(true);
  await act(async () => pending.resolve({ _tag: "Failure", cause: Cause.interrupt() }));
  expect(container.textContent).toContain("Send answer");
  expect(resumedSend.disabled).toBe(false);
  act(() => root.unmount());
});

it("reviews a draft before sending and retries the same interrupted decision", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const { useZenColors } = await import("./ZenStyle");
  const container = document.createElement("div");
  const root = createRoot(container);
  const onReview = vi.fn();
  const thread = {
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("thread"),
  };
  const item = approval(8);
  harness.command
    .mockClear()
    .mockResolvedValueOnce({ _tag: "Failure", cause: Cause.interrupt() })
    .mockResolvedValueOnce({ _tag: "Success" });
  function Reader({ reviewing }: { reviewing: boolean }) {
    const colors = useZenColors();
    return (
      <>
        {[false, true].map((footer) => (
          <ZenReviewContext.Provider
            key={String(footer)}
            value={{ colors, footer, reviewing, onReview }}
          >
            <ZenRowControls thread={thread} item={item} />
          </ZenReviewContext.Provider>
        ))}
      </>
    );
  }
  act(() => root.render(<Reader reviewing={false} />));
  const [, allow, review] = container.querySelectorAll("button");
  expect(review!.disabled).toBe(true);
  act(() => allow!.click());
  act(() => review!.click());
  expect(onReview).toHaveBeenCalledWith("accept");
  expect(harness.command).not.toHaveBeenCalled();
  act(() => root.render(<Reader reviewing />));
  expect(container.textContent).toContain("Allow once");
  const confirm = container.querySelector("button")!;
  await act(async () => confirm.click());
  expect(confirm.textContent).toBe("Retry");
  await act(async () => confirm.click());
  expect(harness.command).toHaveBeenCalledTimes(2);
  expect(harness.command.mock.calls[0]).toEqual(harness.command.mock.calls[1]);
  expect(confirm.disabled).toBe(true);
  act(() => root.unmount());
});
