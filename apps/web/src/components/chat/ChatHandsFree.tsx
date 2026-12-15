import type { MessageId, ProjectId, ScopedThreadRef } from "@t3tools/contracts";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { useGT } from "gt-react";
import { MicOffIcon, RotateCcwIcon, SendIcon, XIcon } from "lucide-react";
import { useClientSettings } from "~/hooks/useSettings";
import { newMessageId } from "~/lib/utils";
import { useStableCallback } from "~/hooks/useStableCallback";
import { CONVERSATION_PLAYBACK_PREFIX, readAloudController } from "~/speech/readAloud";
import { useEnvironmentSpeechInput } from "~/speech/useEnvironmentSpeechInput";
import { Button } from "../ui/button";
import { handsFreeConfirmation } from "./chatHandsFree.logic";

type Phase =
  | "speaking"
  | "listening"
  | "transcribing"
  | "confirming"
  | "review"
  | "sending"
  | "waiting";
const EMPTY_DRAFT = { text: "", selection: { start: 0, end: 0 } };

export function ChatHandsFree({
  threadKey,
  thread,
  projectId,
  initialReply,
  reply,
  send,
  onSent,
  onClose,
}: {
  readonly threadKey: string;
  readonly thread: ScopedThreadRef;
  readonly projectId: ProjectId | null;
  readonly initialReply: string;
  readonly reply: string | null | undefined;
  readonly send: (text: string, messageId: MessageId) => Promise<void>;
  readonly onSent: (id: MessageId) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const preferences = useClientSettings((settings) => settings.readAloud);
  const playbackId = `${CONVERSATION_PLAYBACK_PREFIX}hands-free:${threadKey}`;
  const [phase, setPhase] = useState<Phase>("speaking");
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const current = useRef<AbortController | null>(null);
  const transcribed = useRef("");
  const submission = useRef(false);
  const retryMessage = useRef<{ text: string; id: MessageId } | null>(null);
  const stopRequested = useRef(false);
  const recording = useEnvironmentSpeechInput({
    environmentId: thread.environmentId,
    projectId,
    ownerKey: playbackId,
    offerSetup: false,
    cleanup: false,
    readDraft: () => EMPTY_DRAFT,
    commitDraft: (value) => {
      transcribed.current = value.trim();
    },
  });
  const readRecording = useStableCallback(() => ({
    available: recording.available,
    level: recording.level,
  }));

  async function speak(text: string, signal: AbortSignal) {
    if (signal.aborted) return false;
    let completed = false;
    await readAloudController.start(
      playbackId,
      text,
      preferences.provider === "off" ? { ...preferences, provider: "system" } : preferences,
      undefined,
      {
        onComplete: () => {
          completed = true;
        },
      },
    );
    return completed && !signal.aborted;
  }

  async function listen(signal: AbortSignal, confirmation: boolean) {
    if (signal.aborted || document.hidden) return "";
    if (!readRecording().available) throw new Error(gt`Voice input is not available`);
    setPhase(confirmation ? "confirming" : "listening");
    transcribed.current = "";
    stopRequested.current = false;
    const capture = recording.bindRecording();
    await recording.start();
    if (signal.aborted) return "";
    const state = capture.getState();
    if (state.phase !== "recording")
      throw new Error(state.error ?? gt`Voice input is not available`);
    await new Promise<void>((resolve) => {
      const began = performance.now();
      let heardAt: number | null = null;
      const timer = window.setInterval(() => {
        const { level } = readRecording();
        const now = performance.now();
        if (level >= 0.045) heardAt = now;
        const quiet = heardAt !== null && now - heardAt >= (confirmation ? 900 : 2_000);
        if (
          signal.aborted ||
          stopRequested.current ||
          capture.getState().phase !== "recording" ||
          quiet ||
          now - began >= (confirmation ? 8_000 : heardAt === null ? 12_000 : 60_000)
        ) {
          clearInterval(timer);
          resolve();
        }
      }, 100);
    });
    if (signal.aborted) return "";
    setPhase("transcribing");
    await capture.stop();
    const result = capture.getState();
    if (result.phase === "error" && result.errorCode !== "no-speech") {
      throw new Error(result.error ?? gt`Voice input is not available`);
    }
    return signal.aborted ? "" : transcribed.current;
  }

  async function submit(text: string, signal: AbortSignal) {
    if (submission.current || signal.aborted || document.hidden) return;
    submission.current = true;
    setPhase("sending");
    try {
      const previous = retryMessage.current;
      const messageId = previous?.text === text ? previous.id : newMessageId();
      retryMessage.current = { text, id: messageId };
      await send(text, messageId);
      retryMessage.current = null;
      if (signal.aborted) return;
      setDraft("");
      onSent(messageId);
      setPhase("waiting");
    } catch (cause) {
      if (!signal.aborted) {
        setError(cause instanceof Error ? cause.message : gt`Could not send the voice reply.`);
        setPhase("review");
      }
    }
    submission.current = false;
  }

  async function converse(text: string, signal: AbortSignal) {
    try {
      setError(null);
      setPhase("speaking");
      if (!(await speak(text, signal))) {
        if (!signal.aborted) {
          setError(gt`Playback unavailable`);
          setPhase("review");
        }
        return;
      }
      while (!signal.aborted) {
        const message = await listen(signal, false);
        if (!message) break;
        setDraft(message);
        setPhase("speaking");
        if (!(await speak(`${message}\n\n${gt`Say “Send it”, “Try again”, or “Cancel”.`}`, signal)))
          break;
        const confirmation = handsFreeConfirmation(await listen(signal, true));
        if (confirmation === "send") {
          await submit(message, signal);
          return;
        }
        if (confirmation === "cancel") {
          setDraft("");
          onClose();
          return;
        }
        if (confirmation !== "retry") break;
        setDraft("");
        setPhase("speaking");
        if (!(await speak(gt`Go ahead with your reply.`, signal))) break;
      }
      if (!signal.aborted) setPhase("review");
    } catch (cause) {
      if (signal.aborted) return;
      setError(cause instanceof Error ? cause.message : gt`Voice input is not available`);
      setPhase("review");
    }
  }

  const next = useEffectEvent((text: string) => {
    const controller = current.current;
    if (controller) void converse(text, controller.signal);
  });
  const stop = useStableCallback(() => {
    current.current?.abort();
    recording.cancel();
    readAloudController.interrupt(playbackId, "stop");
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- this panel owns the foreground audio session and cancels it when hidden or unmounted
  useEffect(() => {
    const controller = new AbortController();
    current.current = controller;
    const visibilityChanged = () => {
      if (!document.hidden) return;
      stop();
      setPhase("review");
    };
    document.addEventListener("visibilitychange", visibilityChanged);
    next(initialReply);
    return () => {
      document.removeEventListener("visibilitychange", visibilityChanged);
      stop();
    };
  }, [initialReply, stop]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the stored reply to the exact sent message starts the next spoken turn
  useEffect(() => {
    if (phase === "waiting" && reply != null) next(reply);
  }, [phase, reply]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- bounds an abandoned or unanswered hands-free turn
  useEffect(() => {
    if (phase !== "waiting" || reply === null) return;
    const timeout = window.setTimeout(() => {
      setError(gt`No reply is ready to read.`);
      setPhase("review");
    }, 5 * 60_000);
    return () => clearTimeout(timeout);
  }, [gt, phase, reply]);

  const replyFailed = phase === "waiting" && reply === null;
  const reviewing = phase === "review" || replyFailed;
  const status =
    (replyFailed ? gt`No reply is ready to read.` : error) ??
    {
      speaking: gt`Speaking`,
      listening: gt`Listening`,
      transcribing: gt`Transcribing`,
      confirming: gt`Listening for confirmation`,
      sending: gt`Sending…`,
      waiting: gt`Waiting for reply`,
      review: gt`Paused`,
    }[phase];

  return (
    <div className="relative size-7">
      <div
        role="toolbar"
        aria-label={gt`Conversation mode`}
        className="absolute end-0 top-full flex w-60 flex-col gap-1 rounded-lg border bg-background p-2 shadow-md"
      >
        <div className="flex items-center gap-1">
          <span role="status" className="min-w-0 flex-1 text-sm">
            {status}
          </span>
          {recording.state.phase === "recording" ? (
            <Button
              size="icon-sm"
              variant="ghost-muted"
              aria-label={gt`Stop recording`}
              onClick={() => {
                stopRequested.current = true;
              }}
            >
              <MicOffIcon />
            </Button>
          ) : null}
          {reviewing ? (
            <Button
              size="icon-sm"
              variant="ghost-muted"
              aria-label={gt`Try again`}
              onClick={() => {
                const controller = new AbortController();
                current.current = controller;
                void converse(gt`Go ahead with your reply.`, controller.signal);
              }}
            >
              <RotateCcwIcon />
            </Button>
          ) : null}
          {reviewing && draft ? (
            <Button
              size="icon-sm"
              variant="ghost-muted"
              aria-label={gt`Send`}
              onClick={() => {
                const controller = new AbortController();
                current.current = controller;
                void submit(draft, controller.signal);
              }}
            >
              <SendIcon />
            </Button>
          ) : null}
          <Button size="icon-sm" variant="ghost-muted" aria-label={gt`Close`} onClick={onClose}>
            <XIcon />
          </Button>
        </div>
        {draft ? <p className="max-h-28 overflow-auto break-words text-sm">{draft}</p> : null}
      </div>
    </div>
  );
}
