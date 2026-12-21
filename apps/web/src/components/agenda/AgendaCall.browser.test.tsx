import "~/index.css";
import {
  CallPortError,
  createCallDriver,
  type CallCapture,
  type CallDriver,
} from "@t3tools/client-runtime/conversation/callDriver";
import { expect, it } from "vite-plus/test";
import type { EnvironmentId } from "@t3tools/contracts";

import { AgendaButton } from "./AgendaButton";
import { closeAgenda, useAgenda } from "./agendaStore";
import { assistantConversationDisabled } from "./WorkspaceAssistantPanel";
import { act, render } from "../../../test/render";
import { CallOrb, CallRow, isCallLive, useCallState } from "./AgendaChrome";

/** The orb until a call runs, then the call row, as the Agenda binds them to one driver. */
function AgendaCallView({ driver }: { driver: CallDriver }) {
  const state = useCallState(driver);
  return isCallLive(state) ? (
    <CallRow driver={driver} />
  ) : (
    <CallOrb driver={driver} disabled={false} />
  );
}

/** A call driver on fake ports: the test sets the microphone level and finishes playback itself. */
function fakeCall(options: { capture?: () => Promise<CallCapture> } = {}) {
  const level = { value: 0 };
  const tasks = new Set<() => void>();
  const clock = { now: 0 };
  let endPlayback: () => void = () => {};
  const driver = createCallDriver({
    now: () => clock.now,
    every: (_ms, tick) => {
      tasks.add(tick);
      return () => tasks.delete(tick);
    },
    openCapture:
      options.capture ??
      (async () => ({
        level: () => level.value,
        stop: async () => "pick the second one",
        cancel: () => {},
      })),
    send: async () => {},
    play: (_text, signal) =>
      new Promise<void>((resolve) => {
        endPlayback = resolve;
        signal.addEventListener("abort", () => resolve(), { once: true });
      }),
  });
  const tick = async (ms: number) => {
    for (let elapsed = 0; elapsed < ms; elapsed += 50) {
      clock.now += 50;
      await act(async () => {
        for (const task of tasks) task();
        await Promise.resolve();
      });
    }
    await act(async () => {
      await Promise.resolve();
    });
  };
  return { driver, level, tick, endPlayback: () => endPlayback() };
}

const phaseOf = (container: Element) =>
  container.querySelector("[data-agenda-call]")?.getAttribute("data-agenda-call") ?? "none";

it("walks the orb and call row through every phase of a call", async () => {
  const call = fakeCall();
  await using screen = await render(<AgendaCallView driver={call.driver} />);
  const orb = screen.getByRole("button", { name: /^Talk it through/ });
  await expect.element(orb).toBeVisible();

  await act(async () => call.driver.start());
  await expect.element(screen.getByRole("status")).toHaveTextContent("Listening");
  expect(phaseOf(screen.container)).toBe("listening");

  call.level.value = 0.3;
  await call.tick(300);
  expect(phaseOf(screen.container)).toBe("hearing");
  call.level.value = 0;
  await call.tick(1000);
  await expect.element(screen.getByRole("status")).toHaveTextContent("Thinking");

  await act(async () => call.driver.deliverReply(1, "Picked it. Anything else?"));
  await expect.element(screen.getByRole("status")).toHaveTextContent("Speaking");

  await act(async () => call.driver.focus("a", 2, 7, "Release notes"));
  await expect.element(screen.getByText("Item 2 of 7: Release notes")).toBeVisible();

  await screen.getByRole("button", { name: "Pause" }).click();
  await expect.element(screen.getByRole("status")).toHaveTextContent("Paused");
  await screen.getByRole("button", { name: "Resume" }).click();
  await expect.element(screen.getByRole("status")).toHaveTextContent("Speaking");

  await screen.getByRole("button", { name: "Type" }).click();
  await expect.element(screen.getByRole("textbox", { name: "Type your answer" })).toBeVisible();
  await screen.getByRole("textbox", { name: "Type your answer" }).fill("later please");
  await screen.getByRole("button", { name: "Send" }).click();
  await expect.element(screen.getByRole("status")).toHaveTextContent("Thinking");

  await screen.getByRole("button", { name: "End call" }).click();
  await expect.element(screen.getByRole("button", { name: /^Talk it through/ })).toBeVisible();
  expect(phaseOf(screen.container)).toBe("none");
});

it("shows the item line without a title when the assistant gave none", async () => {
  const call = fakeCall();
  await using screen = await render(<AgendaCallView driver={call.driver} />);
  await act(async () => call.driver.start());
  await act(async () => call.driver.focus("a", 1, 3));
  await expect.element(screen.getByText("Item 1 of 3")).toBeVisible();
});

const failures = [
  ["mic_denied", "Microphone access is off"],
  ["unreachable", "Cannot reach the host"],
  ["voice_unavailable", "Voice model could not load"],
  ["call_dropped", "Call dropped"],
] as const;

it.each(failures)(
  "shows %s in the source's words with Retry and End call",
  async (kind, message) => {
    const call = fakeCall();
    await using screen = await render(<AgendaCallView driver={call.driver} />);
    await act(async () => call.driver.start());
    await act(async () => call.driver.fail(kind, message));
    await expect.element(screen.getByRole("status")).toHaveTextContent(message);
    expect(phaseOf(screen.container)).toBe("failed");
    await expect.element(screen.getByRole("button", { name: "Retry" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "End call" })).toBeVisible();
    await screen.getByRole("button", { name: "Retry" }).click();
    await expect.element(screen.getByRole("status")).toHaveTextContent("Listening");
  },
);

it("shows a refused microphone from the capture port as that failure", async () => {
  const call = fakeCall({
    capture: async () => {
      throw new CallPortError({ kind: "mic_denied", message: "Microphone access is off" });
    },
  });
  await using screen = await render(<AgendaCallView driver={call.driver as CallDriver} />);
  await act(async () => call.driver.start());
  await expect.element(screen.getByRole("status")).toHaveTextContent("Microphone access is off");
});

it("opens the assistant directly and switches to Agenda without starting a call", async () => {
  await using view = await render(<AgendaButton />);
  try {
    const assistant = view.getByRole("button", { name: "Assistant" });
    const agenda = view.getByRole("button", { name: "Agenda" });
    await assistant.click();
    await expect.element(assistant).toHaveAttribute("aria-expanded", "true");
    await expect.element(agenda).toHaveAttribute("aria-expanded", "false");
    expect(useAgenda.getState().pendingCallToggle).toBe(false);
    await agenda.click();
    await expect.element(assistant).toHaveAttribute("aria-expanded", "false");
    await expect.element(agenda).toHaveAttribute("aria-expanded", "true");
    await agenda.click();
    expect(useAgenda.getState().open).toBe(false);
  } finally {
    closeAgenda();
  }
});

it("keeps a live Assistant call stoppable after operate permission drops", () => {
  expect(
    assistantConversationDisabled({
      live: true,
      canSend: false,
      environmentId: "env-1" as EnvironmentId,
    }),
  ).toBe(false);
  expect(
    assistantConversationDisabled({
      live: false,
      canSend: false,
      environmentId: "env-1" as EnvironmentId,
    }),
  ).toBe(true);
});
