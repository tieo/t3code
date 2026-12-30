import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { act, fakeTimers, render } from "../../../test/render";
import type { PendingUserInput } from "../../session-logic";
import type { ChatComposerHandle } from "./ChatComposer";
import { ComposerPendingUserInputPanel } from "./ComposerPendingUserInputPanel";
import { HtmlRenderDialog } from "./HtmlRenderDialog";
import { useChatShortcuts } from "./useChatShortcuts";

const threadRef = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };

const prompt: PendingUserInput = {
  requestId: RuntimeRequestId.make("question-shortcuts"),
  createdAt: "2026-10-31T00:00:00.000Z",
  dismissible: false,
  responseCapability: "live",
  questions: [
    {
      id: "question",
      header: "Rollout",
      question: "How should this ship?",
      options: [{ label: "Incremental", description: "One module at a time" }],
      multiSelect: true,
    },
  ],
};

it("keeps a decision draft answerable while its visual is unavailable", async () => {
  const request: PendingUserInput = {
    ...prompt,
    responseCapability: "message",
    responseMode: "message",
    dismissible: true,
    questions: [
      {
        ...prompt.questions[0]!,
        multiSelect: false,
        options: [
          ...prompt.questions[0]!.options,
          { label: "All at once", description: "One release" },
        ],
        decision: {
          context: "The phone and web client share a release.",
          htmlRender: { title: "Rollout preview", attachmentId: "thread-a-html", height: 120 },
          recommendation: { choice: 1, confidence: 85, reason: "One module can be rolled back." },
        },
      },
    ],
  };
  const toggle = vi.fn(() => true);
  const advance = vi.fn();
  const view = (selected: boolean) => (
    <ComposerPendingUserInputPanel
      pendingUserInputs={[request]}
      cwd={undefined}
      threadRef={threadRef}
      respondingRequestIds={[]}
      questionIndex={0}
      answers={
        selected
          ? { question: { customAnswer: "Only on staging", selectedOptionValues: ["Incremental"] } }
          : {}
      }
      onToggleOption={toggle}
      onAdvance={advance}
      onDismiss={vi.fn()}
    />
  );
  await using screen = await render(view(false));
  await expect.element(screen.getByText("The phone and web client share a release.")).toBeVisible();
  expect(screen.container.querySelector("iframe")).toBeNull();
  const option = screen.getByRole("button", { name: /Incremental/ });
  await expect.element(option.getByText("85 %")).toBeVisible();
  await expect.element(screen.getByRole("img", { name: "Recommended 85 %" })).toBeVisible();
  await expect.element(option.getByText("One module can be rolled back.")).toBeVisible();
  expect(option.element().textContent?.match(/Incremental/g)).toHaveLength(1);
  expect(
    screen
      .getByRole("button", { name: /All at once/ })
      .element()
      .querySelector('[role="img"]'),
  ).toBeNull();
  using _timers = fakeTimers();
  await option.click();
  expect(toggle).toHaveBeenCalledWith("question", "Incremental");
  await act(() => vi.advanceTimersByTime(200));
  await screen.rerender(view(true));
  await expect.element(option).toHaveAttribute("aria-pressed", "true");
  expect(advance).not.toHaveBeenCalled();
  await screen.rerender(<div />);
  await screen.rerender(view(true));
  await expect
    .element(screen.getByRole("button", { name: /Incremental/ }))
    .toHaveAttribute("aria-pressed", "true");
  await expect.element(screen.getByRole("img", { name: "Recommended 85 %" })).toBeVisible();
});

function panel(onToggleOption: (questionId: string, optionValue: string) => boolean) {
  return (
    <ComposerPendingUserInputPanel
      pendingUserInputs={[prompt]}
      cwd={undefined}
      threadRef={threadRef}
      respondingRequestIds={[]}
      answers={{}}
      questionIndex={0}
      onToggleOption={onToggleOption}
      onAdvance={vi.fn()}
      onDismiss={vi.fn()}
    />
  );
}

it.each<{ focus: string; control: ReactNode; toggles: boolean }>([
  { focus: "a page button", control: <button type="button" aria-label="Focused" />, toggles: true },
  {
    focus: "a dialog",
    control: (
      <div role="dialog">
        <button type="button" aria-label="Focused" />
      </div>
    ),
    toggles: false,
  },
])(
  "digit shortcut with focus in $focus toggles an option: $toggles",
  async ({ control, toggles }) => {
    const onToggleOption = vi.fn(() => true);
    await using screen = await render(
      <>
        {control}
        {panel(onToggleOption)}
      </>,
    );
    await expect.element(screen.getByText("Incremental")).toBeVisible();
    screen.getByLabelText("Focused").element().focus();

    await userEvent.keyboard("1");

    expect(onToggleOption.mock.calls).toEqual(toggles ? [["question", "Incremental"]] : []);
  },
);

it("picks an option with Alt+1 from the answer box while keeping bare digits typing", async () => {
  const onToggleOption = vi.fn(() => true);
  await using screen = await render(
    <>
      <button type="button" aria-label="Outside" />
      <div contentEditable data-testid="composer-editor" role="textbox" aria-label="Answer" />
      {panel(onToggleOption)}
    </>,
  );
  const optionButton = screen.getByRole("button", { name: /Incremental/ });
  await expect.element(optionButton.getByText(/^1$/)).toBeVisible();

  screen.getByLabelText("Answer").element().focus();
  await expect.element(optionButton.getByText(/^(?:⌥|Alt\+)1$/)).toBeVisible();

  await userEvent.keyboard("{Alt>}1{/Alt}");
  expect(onToggleOption.mock.calls).toEqual([["question", "Incremental"]]);
  expect(screen.getByLabelText("Answer").element().textContent).toBe("");

  await userEvent.keyboard("{Meta>}1{/Meta}{Alt>}{Shift>}1{/Shift}{/Alt}1");
  expect(onToggleOption.mock.calls).toEqual([["question", "Incremental"]]);
  expect(screen.getByLabelText("Answer").element().textContent).toBe("1");

  screen.getByLabelText("Outside").element().focus();
  await expect.element(optionButton.getByText(/^1$/)).toBeVisible();
});

it("ignores option shortcuts while the prompt stash drawer is open", async () => {
  const onToggleOption = vi.fn(() => true);
  const view = (drawerOpen: boolean) => (
    <>
      <button type="button" aria-label="Trigger" />
      <div contentEditable data-testid="composer-editor" role="textbox" aria-label="Answer" />
      {drawerOpen ? <div data-composer-stash-drawer="true" /> : null}
      {panel(onToggleOption)}
    </>
  );
  await using screen = await render(view(true));
  await expect.element(screen.getByText("Incremental")).toBeVisible();
  const pressShortcuts = async () => {
    screen.getByLabelText("Trigger").element().focus();
    await userEvent.keyboard("1");
    screen.getByLabelText("Answer").element().focus();
    await userEvent.keyboard("{Alt>}1{/Alt}");
  };

  await pressShortcuts();
  expect(onToggleOption).not.toHaveBeenCalled();

  await screen.rerender(view(false));
  await pressShortcuts();
  expect(onToggleOption).toHaveBeenCalledTimes(2);
});

it.each<{ focus: string; html: string; nested?: boolean; typed: string; toggles: boolean }>([
  {
    focus: "a file editor",
    html: '<div data-focus contenteditable="true"></div>',
    typed: "1",
    toggles: false,
  },
])(
  "digit shortcut with focus in $focus inside a shadow root toggles an option: $toggles",
  async ({ html, nested, typed, toggles }) => {
    const onToggleOption = vi.fn(() => true);
    await using screen = await render(
      <>
        <div data-testid="shadow-host" />
        {panel(onToggleOption)}
      </>,
    );
    await expect.element(screen.getByText("Incremental")).toBeVisible();
    let root = screen.getByTestId("shadow-host").element().attachShadow({ mode: "open" });
    if (nested)
      root = root.appendChild(document.createElement("div")).attachShadow({ mode: "open" });
    root.innerHTML = html;
    const focused = root.querySelector<HTMLElement>("[data-focus]")!;
    focused.focus();

    await userEvent.keyboard("1");

    expect(onToggleOption.mock.calls).toEqual(toggles ? [["question", "Incremental"]] : []);
    expect("value" in focused ? focused.value : focused.textContent).toBe(typed);
  },
);

function PanelWithChatShortcuts({
  composerKeys,
  onToggleOption,
}: {
  composerKeys: string[];
  onToggleOption: (questionId: string, optionValue: string) => boolean;
}) {
  useChatShortcuts({
    enabled: true,
    keybindings: [],
    scriptKeybindings: [],
    getShortcutContext: () => ({
      terminalFocus: false,
      terminalOpen: false,
      previewFocus: false,
      previewOpen: false,
      isWeb: true,
      isDesktop: false,
      modelPickerOpen: false,
    }),
    threadFindActive: false,
    composerRef: {
      current: {
        insertTextAtEnd: (key: string) => {
          composerKeys.push(key);
          return true;
        },
      } as Partial<ChatComposerHandle> as ChatComposerHandle,
    },
    branchToolbarRef: { current: null },
    closeThreadFind: () => {},
    commands: {},
    fallback: () => undefined,
  });
  return (
    <>
      <div tabIndex={0} aria-label="Timeline">
        Timeline
      </div>
      {panel(onToggleOption)}
    </>
  );
}

it("lets active option digits answer the question before type-to-focus types into the composer", async () => {
  const composerKeys: string[] = [];
  const onToggleOption = vi.fn(() => true);
  await using screen = await render(
    <PanelWithChatShortcuts composerKeys={composerKeys} onToggleOption={onToggleOption} />,
  );
  await expect.element(screen.getByText("Incremental")).toBeVisible();

  await userEvent.click(screen.getByLabelText("Timeline"));
  await userEvent.keyboard("12a");

  expect(onToggleOption.mock.calls).toEqual([["question", "Incremental"]]);
  expect(composerKeys).toEqual(["2", "a"]);

  await userEvent.click(screen.getByTitle("Hide the question and its options"));
  await userEvent.click(screen.getByLabelText("Timeline"));
  await userEvent.keyboard("1");

  expect(onToggleOption.mock.calls).toEqual([["question", "Incremental"]]);
  expect(composerKeys).toEqual(["2", "a", "1"]);
});

it("shows the next question from the top after the previous one was scrolled", async () => {
  const tallQuestion = (index: number) => ({
    id: `tall-${index}`,
    header: `Topic ${index + 1}`,
    question: `Question ${index + 1} text`,
    decision: { context: "Compare all twelve options." },
    options: Array.from({ length: 12 }, (_, option) => ({
      label: `Option ${index + 1}.${option + 1}`,
      description: "A description long enough to make the card taller than its scroll area.",
    })),
    multiSelect: false,
  });
  const tallPrompt: PendingUserInput = { ...prompt, questions: [tallQuestion(0), tallQuestion(1)] };
  const tallPanel = (questionIndex: number) => (
    <div style={{ height: 400 }}>
      <ComposerPendingUserInputPanel
        pendingUserInputs={[tallPrompt]}
        cwd={undefined}
        threadRef={threadRef}
        respondingRequestIds={[]}
        answers={{}}
        questionIndex={questionIndex}
        onToggleOption={vi.fn(() => true)}
        onAdvance={vi.fn()}
        onDismiss={vi.fn()}
      />
    </div>
  );
  await using screen = await render(tallPanel(0));
  await expect.element(screen.getByText("Question 1 text")).toBeVisible();
  const optionsViewport = () =>
    screen.getByRole("group").element().closest<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
  const viewport = optionsViewport();
  expect(viewport.scrollHeight).toBeGreaterThan(viewport.clientHeight);
  viewport.scrollTop = viewport.scrollHeight;
  expect(viewport.scrollTop).toBeGreaterThan(0);
  const last = screen.getByRole("button", { name: /Option 1\.12/ });
  await expect.element(last.getByText(/^12$/)).toBeVisible();

  await screen.rerender(tallPanel(1));
  await expect.element(screen.getByText("Question 2 text")).toBeInTheDocument();

  expect(optionsViewport().scrollTop).toBe(0);
  const first = screen.getByRole("button", { name: /Option 2\.1 / });
  await expect.element(first.getByText(/^1$/)).toBeVisible();
});

// state:ui.viewport=wide,narrow
it("marks only the decision visual that widens the composer card", async () => {
  const withVisual: PendingUserInput = {
    ...prompt,
    questions: [
      {
        ...prompt.questions[0]!,
        decision: {
          context: "The phone and web client share a release.",
          htmlRender: { title: "Rollout preview", attachmentId: "thread-a-html", height: 120 },
        },
      },
    ],
  };
  const view = (request: PendingUserInput) => (
    <ComposerPendingUserInputPanel
      pendingUserInputs={[request]}
      cwd={undefined}
      threadRef={threadRef}
      respondingRequestIds={[]}
      answers={{}}
      questionIndex={0}
      onToggleOption={vi.fn(() => true)}
      onAdvance={vi.fn()}
      onDismiss={vi.fn()}
    />
  );
  await using screen = await render(view(withVisual));
  await expect.element(screen.getByText("How should this ship?")).toBeVisible();
  expect(screen.container.querySelector("[data-html-render-frame]")).not.toBeNull();

  await screen.rerender(view(prompt));
  expect(screen.container.querySelector("[data-html-render-frame]")).toBeNull();
});

// state:ui.viewport=narrow,wide
it("takes the full available height at a phone viewport with a five-question decision stack", async () => {
  const longContext = Array.from(
    { length: 24 },
    () =>
      "A long decision context paragraph that keeps going so the card needs its full height and scrolls internally when the content outgrows it.",
  ).join("\n\n");
  const fiveQuestions: PendingUserInput = {
    ...prompt,
    questions: Array.from({ length: 5 }, (_, index) => ({
      id: `stack-${index}`,
      header: `Decision ${index + 1}`,
      question: `Push these branches as draft PRs into dev? (${index + 1})`,
      options: [
        { label: "Push as draft PRs", description: "Four branches into dev" },
        { label: "Hold off", description: "Wait for review" },
      ],
      multiSelect: false,
      decision: { context: longContext },
    })),
  };
  await using screen = await render(
    <div>
      <p>Thread content above the card</p>
      <ComposerPendingUserInputPanel
        pendingUserInputs={[fiveQuestions]}
        cwd={undefined}
        threadRef={threadRef}
        respondingRequestIds={[]}
        answers={{}}
        questionIndex={0}
        onToggleOption={vi.fn(() => true)}
        onAdvance={vi.fn()}
        onDismiss={vi.fn()}
      />
    </div>,
  );
  await expect.element(screen.getByText("1/5")).toBeVisible();
  await expect.element(screen.getByText("Thread content above the card")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: /Push as draft PRs/ })).toBeVisible();
  const toggle = document.querySelector<HTMLElement>("[data-pending-user-input-toggle]")!;
  const panel = toggle.parentElement!.parentElement!;
  const panelHeight = panel.getBoundingClientRect().height;
  // The scroll area may use the full viewport minus the header row, so with
  // this much content the panel fills most of the screen instead of a slice.
  expect(panelHeight).toBeGreaterThan(window.innerHeight * 0.75);
});

it("requests fullscreen on the preview box once the popup mounts it", async () => {
  const calls: Element[] = [];
  const original = Element.prototype.requestFullscreen;
  Element.prototype.requestFullscreen = function (this: Element) {
    calls.push(this);
    return Promise.resolve();
  };
  try {
    await using screen = await render(
      <HtmlRenderDialog
        src="about:blank"
        htmlRender={{ title: "Rollout preview", attachmentId: "thread-a-html", height: 120 }}
        onClose={vi.fn()}
      />,
    );
    await expect.element(screen.getByRole("dialog")).toBeVisible();
    await vi.waitFor(() => expect(calls.length).toBeGreaterThan(0));
    const box = document.querySelector('[class*="96vw"]');
    expect(box).not.toBeNull();
    expect(calls).toContain(box);
  } finally {
    Element.prototype.requestFullscreen = original;
  }
});

it("keeps the capped dialog when fullscreen is refused", async () => {
  const original = Element.prototype.requestFullscreen;
  Element.prototype.requestFullscreen = function () {
    return Promise.reject(new Error("denied"));
  };
  try {
    await using screen = await render(
      <HtmlRenderDialog
        src="about:blank"
        htmlRender={{ title: "Rollout preview", attachmentId: "thread-a-html", height: 120 }}
        onClose={vi.fn()}
      />,
    );
    await expect.element(screen.getByRole("dialog")).toBeVisible();
    expect(document.querySelector('[class*="96vw"]')).not.toBeNull();
  } finally {
    Element.prototype.requestFullscreen = original;
  }
});
