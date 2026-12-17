import { CallPortError } from "@t3tools/client-runtime/conversation/callDriver";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  REPLY_TIMEOUT_MS,
  SPOKEN_PREFIX,
  createAgendaCallAdapter,
  type AgendaCallDeps,
  type AgendaCallThread,
} from "./agendaCallAdapter";

function harness(over: Partial<AgendaCallDeps> = {}) {
  let thread: AgendaCallThread | null = null;
  let clock = 0;
  const watchers = new Set<() => void>();
  const ticks = new Set<() => void>();
  const stopWatch = vi.fn();
  const sent: { messageId: string; text: string; threadId: string }[] = [];
  const hold = async (_text: string, signal: AbortSignal) => {
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
  };
  const play = vi.fn(over.play ?? hold);
  const deps: AgendaCallDeps = {
    environmentId: () => "env",
    ensureThread: async () => "assistant-thread",
    sendMessage: async (input) => {
      sent.push(input);
    },
    readThread: () => thread,
    watchThread: (_env, _thread, onChange) => {
      watchers.add(onChange);
      return () => {
        watchers.delete(onChange);
        stopWatch();
      };
    },
    openCapture: async () => ({ level: () => 0, stop: async () => "", cancel: () => {} }),
    play,
    now: () => clock,
    every: (_ms, tick) => {
      ticks.add(tick);
      return () => ticks.delete(tick);
    },
    newId: () => "message-1",
    words: { noEnvironment: "No environment", notTaken: "Not taken", dropped: "Call dropped" },
    ...over,
  };
  const adapter = createAgendaCallAdapter(deps);
  return {
    adapter,
    sent,
    play,
    stopWatch,
    setThread: (next: AgendaCallThread | null) => {
      thread = next;
      for (const watcher of watchers) watcher();
    },
    advance: (ms: number) => {
      clock += ms;
      for (const tick of ticks) tick();
    },
    async talk(text: string) {
      await adapter.driver.start();
      adapter.driver.type();
      await adapter.driver.typed(text);
      await Promise.resolve();
    },
  };
}

const answered = (runStatus: string, text = "Two items need you.") => ({
  runs: [{ id: "run-1", userMessageId: "message-1", status: runStatus }],
  items: [{ type: "assistant_message", runId: "run-1", streaming: false, text }],
});

describe("agenda call adapter", () => {
  it("sends the spoken words into the assistant's thread as a chat message", async () => {
    const h = harness();
    await h.talk("what is open");
    expect(h.sent).toEqual([
      {
        environmentId: "env",
        threadId: "assistant-thread",
        messageId: "message-1",
        text: SPOKEN_PREFIX + "what is open",
      },
    ]);
    expect(h.adapter.driver.getState().phase).toBe("thinking");
  });

  it("plays the reply once its run completes, and nothing before", async () => {
    const h = harness();
    await h.talk("what is open");
    h.setThread({
      runs: [{ id: "run-1", userMessageId: "message-1", status: "running" }],
      items: [],
    });
    expect(h.play).not.toHaveBeenCalled();
    h.setThread(answered("completed"));
    expect(h.play).toHaveBeenCalledWith("Two items need you.", expect.any(AbortSignal));
    expect(h.adapter.driver.getState().phase).toBe("speaking");
    h.setThread(answered("completed"));
    expect(h.play).toHaveBeenCalledTimes(1);
  });

  it("speaks the reply sentence by sentence while it streams, each sentence once", async () => {
    const spoken: string[] = [];
    const h = harness({
      play: async (text) => {
        spoken.push(text);
      },
    });
    await h.talk("what is open");
    const streaming = (text: string, done: boolean) => ({
      runs: [{ id: "run-1", userMessageId: "message-1", status: done ? "completed" : "running" }],
      items: [{ type: "assistant_message", runId: "run-1", streaming: !done, text }],
    });
    h.setThread(streaming("Two items need you. The first is a deci", false));
    await Promise.resolve();
    expect(spoken).toEqual(["Two items need you."]);
    h.setThread(streaming("Two items need you. The first is a decision.", true));
    await Promise.resolve();
    await Promise.resolve();
    expect(spoken).toEqual(["Two items need you.", "The first is a decision."]);
    h.setThread(streaming("Two items need you. The first is a decision.", true));
    await Promise.resolve();
    expect(spoken).toHaveLength(2);
  });

  it("a run that ends without a reply drops the call in the call's own words", async () => {
    const h = harness();
    await h.talk("what is open");
    h.setThread({
      runs: [{ id: "run-1", userMessageId: "message-1", status: "failed" }],
      items: [],
    });
    expect(h.adapter.driver.getState()).toMatchObject({
      phase: "failed",
      failure: { kind: "call_dropped", message: "Call dropped" },
    });
  });

  it("a reply that never comes drops the call after five minutes", async () => {
    const h = harness();
    await h.talk("what is open");
    h.advance(REPLY_TIMEOUT_MS - 1000);
    expect(h.adapter.driver.getState().phase).toBe("thinking");
    h.advance(2000);
    expect(h.adapter.driver.getState().failure?.kind).toBe("call_dropped");
  });

  it("follows the item the assistant focuses", async () => {
    const h = harness();
    await h.talk("what is open");
    h.setThread({
      runs: [{ id: "run-1", userMessageId: "message-1", status: "running" }],
      items: [
        {
          type: "dynamic_tool",
          toolName: "mcp__t3__agenda_focus",
          input: { itemId: "item-7", position: 2, total: 5, title: "Ship the release" },
        },
      ],
    });
    expect(h.adapter.driver.getState().subject).toMatchObject({
      itemId: "item-7",
      index: 2,
      total: 5,
      title: "Ship the release",
    });
  });

  it("without a host the call fails with the source's words", async () => {
    const h = harness({ environmentId: () => null });
    await h.talk("hello");
    expect(h.adapter.driver.getState()).toMatchObject({
      phase: "failed",
      failure: { kind: "unreachable", message: "No environment" },
    });
    expect(h.sent).toEqual([]);
  });

  it("a message the host did not take fails the call and stops watching", async () => {
    const h = harness({
      sendMessage: async () => {
        throw new Error("offline");
      },
    });
    await h.talk("hello");
    expect(h.adapter.driver.getState().failure).toEqual({
      kind: "unreachable",
      message: "Not taken",
    });
    expect(h.stopWatch).toHaveBeenCalled();
  });

  it("a denied microphone keeps the words of the recorder", async () => {
    const h = harness({
      openCapture: async () => {
        throw new CallPortError({ kind: "mic_denied", message: "Microphone access is off" });
      },
    });
    await h.adapter.driver.start();
    await Promise.resolve();
    expect(h.adapter.driver.getState()).toMatchObject({
      phase: "failed",
      failure: { kind: "mic_denied", message: "Microphone access is off" },
    });
  });

  it("ending the call drops every watch on the thread", async () => {
    const h = harness();
    await h.talk("what is open");
    h.adapter.dispose();
    expect(h.stopWatch).toHaveBeenCalledTimes(1);
    expect(h.adapter.driver.getState().phase).toBe("ended");
  });
});
