import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  // null = no session editor open anywhere; an object = that message's editor is active.
  state: null as { readonly messageId: string } | null,
  open: vi.fn(),
}));

vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Pressable: ({
    children,
    onPress,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    accessibilityLabel?: string;
  }) => (
    <button type="button" aria-label={accessibilityLabel} onClick={onPress}>
      {children}
    </button>
  ),
  ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: { value: unknown }, select?: (value: never) => unknown) =>
    select ? select(atom.value as never) : atom.value,
}));
vi.mock("@t3tools/client-runtime/state/sessionEditor", async () => {
  const actual = await vi.importActual<
    typeof import("@t3tools/client-runtime/state/sessionEditor")
  >("@t3tools/client-runtime/state/sessionEditor");
  return {
    ...actual,
    createNativeSessionEditor: () => ({
      permission: () => ({ value: true }),
      forThread: () => ({
        atom: { value: harness.state },
        open: harness.open,
        memoryPermission: () => ({ value: true }),
        status: vi.fn(async () => {}),
      }),
    }),
    sessionEditorControls: () => ({ lines: [], input: null, actions: [], menu: [] }),
  };
});
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  AppTextInput: () => null,
}));
vi.mock("../../components/ui/AppActivityIndicator", () => ({
  AppActivityIndicator: () => null,
}));
vi.mock("../../components/ui/AppSymbol", () => ({
  SymbolView: ({ name }: { name: string }) => <span data-icon={name} />,
}));
vi.mock("../../components/ui/Button", () => ({ Button: () => null }));
vi.mock("../../components/ui/Menu", () => ({ Menu: () => null }));
vi.mock("../../connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("../../state/atom-registry", () => ({ appAtomRegistry: {} }));
vi.mock("./useOpenThreadLink", () => ({ useOpenThreadLink: () => () => {} }));

import { SessionMessageEditor } from "./SessionMessageEditor";

const ref = {
  environmentId: EnvironmentId.make("env-1"),
  threadId: ThreadId.make("thread-1"),
};

function render(node: ReactNode) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() => root.render(node));
  return {
    container,
    unmount: () => act(() => root.unmount()),
  };
}

it("renders the pencil as an action button in the message row, beside Copy", () => {
  harness.state = null;
  harness.open.mockClear();
  const { container, unmount } = render(
    <div>
      <button type="button">Copy</button>
      <SessionMessageEditor
        {...ref}
        messageId="msg-1"
        action={{ button: 28, icon: 13, tintColor: "#000000" }}
      />
    </div>,
  );
  try {
    const buttons = [...container.querySelectorAll("button")];
    const edit = buttons.find((button) => button.getAttribute("aria-label") === "Edit session");
    expect(edit).toBeDefined();
    expect(edit?.querySelector('[data-icon="pencil"]')).not.toBeNull();
    // Same row container as Copy, after it: the pencil is a row action, not its own line.
    expect(edit?.parentElement).toBe(buttons[0]?.parentElement);
    expect(buttons.indexOf(edit!)).toBe(buttons.indexOf(buttons[0]!) + 1);
    act(() => edit!.click());
    expect(harness.open).toHaveBeenCalledWith("msg-1", expect.anything());
  } finally {
    unmount();
  }
});

it("renders nothing from the bare mount when no editor is active", () => {
  harness.state = null;
  const { container, unmount } = render(<SessionMessageEditor {...ref} messageId="msg-1" />);
  try {
    expect(container.querySelector('[aria-label="Edit session"]')).toBeNull();
    expect(container.querySelector('[data-icon="pencil"]')).toBeNull();
    expect(container.textContent).toBe("");
  } finally {
    unmount();
  }
});

it("hides the action pencil while this message's own editor is active", () => {
  harness.state = { messageId: "msg-1" };
  const { container, unmount } = render(
    <SessionMessageEditor
      {...ref}
      messageId="msg-1"
      action={{ button: 28, icon: 13, tintColor: "#000000" }}
    />,
  );
  try {
    expect(container.querySelector('[aria-label="Edit session"]')).toBeNull();
  } finally {
    harness.state = null;
    unmount();
  }
});
