import "~/index.css";
import { useSyncExternalStore } from "react";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { readAloudController } from "~/speech/readAloud";
import { render } from "../../../test/render";
import { ZenConversation } from "./ZenConversation";
import { ChatHandsFree } from "../chat/ChatHandsFree";
import { handsFreeConfirmation } from "../chat/chatHandsFree.logic";

const capture = vi.hoisted(() => {
  const idle = { level: 0, state: { phase: "idle", error: null } };
  let snapshot = idle;
  let transcript = "";
  let next: string[] = [];
  let confirm = false;
  let commit = (_text: string) => {};
  const listeners = new Set<() => void>();
  let quietTimer: ReturnType<typeof setTimeout> | null = null;
  const publish = (nextSnapshot: typeof idle) => {
    snapshot = nextSnapshot;
    for (const listener of listeners) listener();
  };
  const cancel = () => {
    if (quietTimer !== null) clearTimeout(quietTimer);
    quietTimer = null;
    publish(idle);
  };
  const releaseQuiet = () => publish({ ...snapshot, level: 0 });
  return {
    subscribe(callback: () => void) {
      listeners.add(callback);
      return () => {
        listeners.delete(callback);
      };
    },
    snapshot: () => snapshot,
    reset(values: string[]) {
      next = [...values];
      confirm = false;
    },
    setCommit(callback: (text: string) => void) {
      commit = callback;
    },
    async start() {
      transcript = next.shift() ?? "";
      publish({ level: 0.2, state: { phase: "recording", error: null } });
      if (!confirm) quietTimer = setTimeout(releaseQuiet, 300);
      confirm = true;
    },
    async stop() {
      commit(transcript);
      cancel();
    },
    cancel,
    releaseQuiet,
  };
});

vi.mock("~/speech/useEnvironmentSpeechInput", () => ({
  useEnvironmentSpeechInput: (input: { commitDraft: (text: string) => void }) => {
    const snapshot = useSyncExternalStore(capture.subscribe, capture.snapshot);
    return {
      ...snapshot,
      available: true,
      start: async () => {
        capture.setCommit(input.commitDraft);
        await capture.start();
      },
      cancel: capture.cancel,
      bindRecording: () => ({
        getState: () => capture.snapshot().state,
        stop: capture.stop,
      }),
    };
  },
}));

it.each([320, 720, 1280])(
  "opens a Zen-level player at %d px without hiding the decision",
  async (width) => {
    const start = vi.spyOn(readAloudController, "start").mockResolvedValue();
    const step = vi.fn();
    try {
      await using screen = await render(
        <article className="relative max-w-full" style={{ width }}>
          <h2>Decision</h2>
          <ZenConversation
            cardKey="decision:first"
            lines={["Read the decision first.", "Then choose an option."]}
            optionCount={1}
            canStep
            onStep={step}
          />
        </article>,
      );
      await screen.getByRole("button", { name: "Conversation mode" }).click();
      expect(start).toHaveBeenCalledWith(
        "zen-conversation:decision:first",
        "Read the decision first.\n\nThen choose an option.",
        expect.objectContaining({ provider: "system" }),
      );
      const heading = screen.getByRole("heading", { name: "Decision" }).element();
      const toolbar = screen.getByRole("toolbar", { name: "Conversation mode" }).element();
      expect(toolbar.getBoundingClientRect().top).toBeGreaterThanOrEqual(
        heading.getBoundingClientRect().bottom,
      );
      await screen.getByRole("button", { name: "Next" }).click();
      expect(step).toHaveBeenCalledWith(1);
      await screen.getByRole("button", { name: "Previous" }).click();
      expect(step).toHaveBeenCalledWith(-1);
      await screen.getByRole("button", { name: "Close" }).click();
      await expect
        .element(screen.getByRole("toolbar", { name: "Conversation mode" }))
        .not.toBeInTheDocument();
    } finally {
      start.mockRestore();
    }
  },
);

it("waits for a separate spoken confirmation, then reads the response to that send", async () => {
  const spoken: string[] = [];
  const start = vi
    .spyOn(readAloudController, "start")
    .mockImplementation(async (_id, text, _settings, _from, options) => {
      spoken.push(text);
      options?.onComplete?.();
    });
  const send = vi.fn<(text: string, id: MessageId) => Promise<void>>().mockResolvedValue();
  const onSent = vi.fn();
  const onClose = vi.fn();
  const thread = {
    environmentId: EnvironmentId.make("home"),
    threadId: ThreadId.make("cad"),
  };
  capture.reset(["Send it is part of the dictated reply.", "Send it."]);
  try {
    await using screen = await render(
      <ChatHandsFree
        threadKey="home:cad"
        thread={thread}
        projectId={null}
        initialReply="Review this drawing."
        reply={undefined}
        send={send}
        onSent={onSent}
        onClose={onClose}
      />,
    );
    await expect.element(screen.getByText("Listening for confirmation")).toBeVisible();
    expect(send).not.toHaveBeenCalled();
    capture.releaseQuiet();
    await expect.element(screen.getByText("Waiting for reply")).toBeVisible();
    expect(send).toHaveBeenCalledExactlyOnceWith(
      "Send it is part of the dictated reply.",
      expect.any(String),
    );
    expect(onSent).toHaveBeenCalledExactlyOnceWith(send.mock.calls[0]?.[1]);
    expect(spoken[0]).toBe("Review this drawing.");
    expect(spoken[1]).toContain("Send it is part of the dictated reply.");
    capture.reset([""]);
    await screen.rerender(
      <ChatHandsFree
        threadKey="home:cad"
        thread={thread}
        projectId={null}
        initialReply="Review this drawing."
        reply="The drawing is ready for the next check."
        send={send}
        onSent={onSent}
        onClose={onClose}
      />,
    );
    await expect.element(screen.getByText("Listening", { exact: true })).toBeVisible();
    expect(spoken.at(-1)).toBe("The drawing is ready for the next check.");
    expect(send).toHaveBeenCalledTimes(1);
  } finally {
    capture.cancel();
    start.mockRestore();
  }
});

it("requires a standalone confirmation phrase", () => {
  expect(handsFreeConfirmation("Send it.")).toBe("send");
  expect(handsFreeConfirmation("I said send it earlier")).toBeNull();
  expect(handsFreeConfirmation("no, send it")).toBeNull();
  expect(handsFreeConfirmation("Try again")).toBe("retry");
  expect(handsFreeConfirmation("abbrechen")).toBe("cancel");
});
