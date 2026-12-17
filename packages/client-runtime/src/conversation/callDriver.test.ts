import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createCallDriver, CallPortError, type CallCapture, type CallPorts } from "./callDriver.ts";

/** A capture whose level the test sets and whose transcript is fixed when stopped. */
function fakeCapture(transcript: string) {
  let level = 0;
  const capture: CallCapture & { setLevel: (value: number) => void; cancelled: boolean } = {
    cancelled: false,
    level: () => level,
    stop: async () => transcript,
    cancel() {
      capture.cancelled = true;
    },
    setLevel(value) {
      level = value;
    },
  };
  return capture;
}

function setup(options: { transcripts?: string[]; sendFails?: boolean } = {}) {
  const transcripts = options.transcripts ?? ["pick the second one"];
  const captures: ReturnType<typeof fakeCapture>[] = [];
  const sent: { turn: number; text: string }[] = [];
  const played: { text: string; signal: AbortSignal }[] = [];
  let finishPlayback: (() => void) | null = null;
  const ports: CallPorts = {
    openCapture: async () => {
      const capture = fakeCapture(transcripts[Math.min(captures.length, transcripts.length - 1)]!);
      captures.push(capture);
      return capture;
    },
    send: async (turn, text) => {
      if (options.sendFails) throw new CallPortError("unreachable", "Cannot reach the host");
      sent.push({ turn, text });
    },
    play: (text, signal) =>
      new Promise<void>((resolve) => {
        played.push({ text, signal });
        finishPlayback = resolve;
        signal.addEventListener("abort", () => resolve(), { once: true });
      }),
    now: () => performance.now(),
  };
  const driver = createCallDriver(ports);
  return {
    driver,
    captures,
    sent,
    played,
    endPlayback: () => finishPlayback?.(),
    latest: () => captures.at(-1)!,
  };
}

const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);

async function speakOneTurn(h: ReturnType<typeof setup>) {
  h.latest().setLevel(0.3);
  await tick(300);
  h.latest().setLevel(0);
  await tick(1000);
}

describe("call driver", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("runs a spoken turn: listen, end of turn, transcript sent, reply played, listening again", async () => {
    const h = setup();
    await h.driver.start();
    expect(h.driver.getState().phase).toBe("listening");
    await speakOneTurn(h);
    expect(h.sent).toEqual([{ turn: 1, text: "pick the second one" }]);
    expect(h.driver.getState().phase).toBe("thinking");
    h.driver.deliverReply(1, "Done, I picked the second one.");
    expect(h.driver.getState().phase).toBe("speaking");
    expect(h.played[0]?.text).toBe("Done, I picked the second one.");
    h.endPlayback();
    await tick(0);
    expect(h.driver.getState().phase).toBe("listening");
  });

  it("silences playback within one poll tick when the user talks over it", async () => {
    const h = setup();
    await h.driver.start();
    await speakOneTurn(h);
    h.driver.deliverReply(1, "A long answer that goes on");
    expect(h.driver.getState().phase).toBe("speaking");
    h.latest().setLevel(0.3);
    await tick(200);
    expect(h.played[0]?.signal.aborted).toBe(true);
    expect(h.driver.getState().phase).toBe("hearing");
  });

  it("closes the microphone on pause and listens again on resume", async () => {
    const h = setup();
    await h.driver.start();
    const first = h.latest();
    h.driver.pause();
    expect(first.cancelled).toBe(true);
    expect(h.driver.getState().phase).toBe("paused");
    await h.driver.resume();
    expect(h.captures.length).toBe(2);
    expect(h.driver.getState().phase).toBe("listening");
  });

  it("shows a send that cannot reach the host as that failure", async () => {
    const h = setup({ sendFails: true });
    await h.driver.start();
    await speakOneTurn(h);
    const state = h.driver.getState();
    expect(state.phase).toBe("failed");
    expect(state.failure).toEqual({ kind: "unreachable", message: "Cannot reach the host" });
  });

  it("shows a microphone refusal as mic_denied in the source's words", async () => {
    const h = setup();
    h.driver.ports.openCapture = async () => {
      throw new CallPortError("mic_denied", "Microphone access is off");
    };
    await h.driver.start();
    expect(h.driver.getState().failure).toEqual({
      kind: "mic_denied",
      message: "Microphone access is off",
    });
  });

  it("type sends the typed words as the next turn and end releases everything", async () => {
    const h = setup();
    await h.driver.start();
    h.driver.type();
    expect(h.latest().cancelled).toBe(true);
    await h.driver.typed("later please");
    expect(h.sent).toEqual([{ turn: 1, text: "later please" }]);
    h.driver.end();
    expect(h.driver.getState().phase).toBe("ended");
    expect(h.latest().cancelled).toBe(true);
  });

  it("records when each phase began, for timing the call", async () => {
    const h = setup();
    await h.driver.start();
    await speakOneTurn(h);
    h.driver.deliverReply(1, "ok");
    const phases = h.driver.trace().map((entry) => entry.phase);
    expect(phases).toEqual(
      expect.arrayContaining([
        "starting",
        "listening",
        "hearing",
        "transcribing",
        "thinking",
        "speaking",
      ]),
    );
  });
});
