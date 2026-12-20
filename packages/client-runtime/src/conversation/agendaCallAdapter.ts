import * as Schema from "effect/Schema";
import { CallPortError, createCallDriver, type CallCapture, type CallPorts } from "./callDriver.ts";
import {
  latestFocus,
  replyOf,
  type FocusSource,
  type ReplyItem,
  type ReplyRun,
} from "./callText.ts";

const isCallPortError = Schema.is(CallPortError);

/** How long a turn may wait for the assistant's reply before the call counts as dropped. */
export const REPLY_TIMEOUT_MS = 5 * 60_000;
/** Marks a message as transcribed from a call, which the assistant's voice-call skill reads. */
export const SPOKEN_PREFIX = "[spoken] ";
const TIMEOUT_CHECK_MS = 1_000;

export type AgendaCallThread = {
  readonly runs: readonly ReplyRun[];
  readonly items: readonly (ReplyItem & FocusSource)[];
};

export type AgendaCallDeps = {
  readonly ownership?: CallPorts["ownership"];
  /** The host the call talks to, or null when none is connected. */
  readonly environmentId: () => string | null;
  /** The assistant's thread on that host, created when it has none. */
  readonly ensureThread: (environmentId: string) => Promise<string>;
  readonly sendMessage: (input: {
    readonly environmentId: string;
    readonly threadId: string;
    readonly messageId: string;
    readonly text: string;
  }) => Promise<void>;
  readonly readThread: (environmentId: string, threadId: string) => AgendaCallThread | null;
  readonly watchThread: (
    environmentId: string,
    threadId: string,
    onChange: () => void,
  ) => () => void;
  readonly openCapture: () => Promise<CallCapture>;
  readonly play: (text: string, signal: AbortSignal) => Promise<void>;
  readonly now: () => number;
  readonly every: (ms: number, tick: () => void) => () => void;
  readonly newId: () => string;
  /** The words the call shows for failures it raises itself. */
  readonly words: {
    readonly noEnvironment: string;
    readonly notTaken: string;
    readonly dropped: string;
  };
};

type Sent = {
  readonly messageId: string;
  readonly at: number;
  readonly environmentId: string;
  readonly threadId: string;
  delivered: boolean;
  stop: () => void;
};

/**
 * Runs the call driver against the Agenda assistant's thread: each spoken turn goes in as a chat
 * message, the reply is delivered when that message's run completes, and the item the assistant
 * focuses follows its tool calls.
 */
export function createAgendaCallAdapter(deps: AgendaCallDeps) {
  const sent = new Map<number, Sent>();
  let stopTimeouts: (() => void) | null = null;

  function check() {
    for (const [turn, entry] of sent) {
      if (entry.delivered) continue;
      const thread = deps.readThread(entry.environmentId, entry.threadId);
      if (thread) {
        const reply = replyOf(entry.messageId, thread.runs, thread.items);
        if (reply.status === "text") {
          // The reply streams in: each delivery carries all of it so far, and the driver speaks what completes.
          if (reply.done) settle(turn, entry);
          driver.deliverReply(turn, reply.text, reply.done);
        } else if (reply.status === "failed") {
          settle(turn, entry);
          driver.fail("call_dropped", deps.words.dropped);
        }
      }
      if (!entry.delivered && deps.now() - entry.at > REPLY_TIMEOUT_MS) {
        settle(turn, entry);
        driver.fail("call_dropped", deps.words.dropped);
      }
    }
    for (const entry of sent.values()) {
      const thread = deps.readThread(entry.environmentId, entry.threadId);
      const focus = thread ? latestFocus(thread.items) : null;
      const subject = driver.getState().subject;
      if (
        focus &&
        (subject?.itemId !== focus.itemId ||
          subject.index !== focus.index ||
          subject.title !== focus.title)
      ) {
        driver.focus(focus.itemId, focus.index, focus.total, focus.title ?? undefined);
      }
    }
    if (![...sent.values()].some((entry) => !entry.delivered)) {
      stopTimeouts?.();
      stopTimeouts = null;
    }
  }

  function settle(_turn: number, entry: Sent) {
    entry.delivered = true;
    entry.stop();
  }

  const driver = createCallDriver({
    ...(deps.ownership && { ownership: deps.ownership }),
    now: deps.now,
    every: deps.every,
    openCapture: deps.openCapture,
    play: deps.play,
    async send(turn, text) {
      const environmentId = deps.environmentId();
      if (environmentId === null) {
        throw new CallPortError({ kind: "unreachable", message: deps.words.noEnvironment });
      }
      const threadId = await deps.ensureThread(environmentId);
      const entry: Sent = {
        messageId: deps.newId(),
        at: deps.now(),
        environmentId,
        threadId,
        delivered: false,
        stop: deps.watchThread(environmentId, threadId, check),
      };
      sent.set(turn, entry);
      stopTimeouts ??= deps.every(TIMEOUT_CHECK_MS, check);
      try {
        await deps.sendMessage({
          environmentId,
          threadId,
          messageId: entry.messageId,
          text: SPOKEN_PREFIX + text,
        });
      } catch (cause) {
        settle(turn, entry);
        if (isCallPortError(cause)) throw cause;
        throw new CallPortError({ kind: "unreachable", message: deps.words.notTaken });
      }
      check();
    },
  });

  return {
    driver,
    /** Ends the call and drops every watch on the assistant's thread. */
    dispose() {
      driver.end();
      for (const entry of sent.values()) entry.stop();
      sent.clear();
      stopTimeouts?.();
      stopTimeouts = null;
    },
  };
}
