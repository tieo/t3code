import "~/index.css";
import { expect, it, vi } from "vite-plus/test";
import { readAloudController } from "~/speech/readAloud";
import { render } from "../../../test/render";
import { ZenConversation } from "./ZenConversation";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";

const localSpeech = vi.hoisted(() => ({ start: vi.fn() }));

vi.mock("@t3tools/client-runtime/read-aloud", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/client-runtime/read-aloud")>()),
  createEnvironmentReadAloud: () => ({ start: localSpeech.start, warm: vi.fn() }),
}));

it("plays local speech on the decision's environment when the system voice fails", async () => {
  const environmentId = EnvironmentId.make("home");
  const reply = "Review this drawing.";
  const speak = vi.spyOn(speechSynthesis, "speak").mockImplementation((utterance) => {
    queueMicrotask(() =>
      utterance.dispatchEvent(
        new SpeechSynthesisErrorEvent("error", { error: "synthesis-unavailable", utterance }),
      ),
    );
  });
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async function (
    this: HTMLMediaElement,
  ) {
    queueMicrotask(() => this.dispatchEvent(new Event("ended")));
  });
  localSpeech.start.mockResolvedValue({
    url: "data:audio/wav;base64,",
    rate: (speed: number) => speed,
    timedWords: () => ({ refresh() {}, subscribe: () => () => {}, stop() {} }),
  });
  try {
    await using screen = await render(
      <ZenConversation
        cardKey="decision:voice"
        lines={[reply]}
        optionCount={0}
        canStep={false}
        onStep={vi.fn()}
        environmentId={environmentId}
      />,
    );
    await screen.getByRole("button", { name: "Conversation mode" }).click();
    await expect.poll(() => play.mock.calls.length).toBe(1);
    expect(speak).toHaveBeenCalledOnce();
    expect(localSpeech.start).toHaveBeenCalledExactlyOnceWith(
      reply,
      expect.objectContaining({ provider: "local", environmentId, voice: "", model: "" }),
      expect.any(AbortSignal),
      undefined,
    );
    await expect.poll(() => readAloudController.getSnapshot().status).toBe("idle");
  } finally {
    readAloudController.stop();
    speak.mockRestore();
    play.mockRestore();
    localSpeech.start.mockReset();
  }
});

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
