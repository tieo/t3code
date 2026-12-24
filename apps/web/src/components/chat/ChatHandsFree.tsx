import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { MessageId, ProjectId, ScopedThreadRef } from "@t3tools/contracts";
import { use, useEffect, useEffectEvent, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { useGT } from "gt-react";
import { RotateCcwIcon, XIcon } from "lucide-react";
import { useClientSettings } from "~/hooks/useSettings";
import { useStableCallback } from "~/hooks/useStableCallback";
import { newMessageId } from "~/lib/utils";
import {
  CONVERSATION_PLAYBACK_PREFIX,
  conversationReadAloudSettings,
  readAloudController,
} from "~/speech/readAloud";
import { useEnvironmentSpeechInput } from "~/speech/useEnvironmentSpeechInput";
import { Button } from "../ui/button";
import { ComposerSpeechUnavailableButton } from "./ComposerSpeechButton";
import { useChatCanvas } from "./ChatCanvasContext";
import { conversationGutter } from "./chatConversationGutter";
import { ConversationPresentationContext } from "./ConversationPresentationContext";

type Phase =
  | "starting"
  | "listening"
  | "speaking"
  | "transcribing"
  | "sending"
  | "waiting"
  | "paused";
const EMPTY_DRAFT = { text: "", selection: { start: 0, end: 0 } };

export function ChatHandsFree({
  threadKey,
  thread,
  projectId,
  replyTo,
  reply,
  send,
  onSent,
  onClose,
}: {
  readonly threadKey: string;
  readonly thread: ScopedThreadRef;
  readonly projectId: ProjectId | null;
  readonly replyTo: MessageId | null;
  readonly reply: string | null | undefined;
  readonly send: (text: string, messageId: MessageId) => Promise<void>;
  readonly onSent: (messageId: MessageId) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const gutter = conversationGutter(useChatCanvas());
  const presentation = use(ConversationPresentationContext);
  const holdSession = presentation?.holdSession;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retain this thread across Zen navigation until its microphone owner unmounts
  useEffect(() => holdSession?.(threadKey), [holdSession, threadKey]);
  const [canvas, setCanvas] = useState<HTMLElement | null>(null);
  const attach = useStableCallback((element: HTMLSpanElement | null) => {
    setCanvas(element?.closest<HTMLElement>("[data-chat-canvas]") ?? null);
  });
  const preferences = useClientSettings((settings) => settings.readAloud);
  const playbackId = `${CONVERSATION_PLAYBACK_PREFIX}hands-free:${threadKey}`;
  const [phase, setPhase] = useState<Phase>("starting");
  const [error, setError] = useState<string | null>(null);
  const current = useRef<AbortController | null>(null);
  const transcript = useRef("");
  const recording = useEnvironmentSpeechInput({
    environmentId: thread.environmentId,
    projectId,
    ownerKey: playbackId,
    cleanup: false,
    echoCancellation: true,
    readDraft: () => EMPTY_DRAFT,
    commitDraft: (value) => {
      transcript.current = value.trim();
    },
  });
  const readLevel = useStableCallback(() => recording.level);
  const readReply = useStableCallback((id: MessageId) => (replyTo === id ? reply : undefined));
  const readPreferences = useStableCallback(() =>
    conversationReadAloudSettings(preferences, thread.environmentId),
  );
  const stop = useStableCallback(() => {
    current.current?.abort();
    recording.cancel();
    readAloudController.interrupt(playbackId, "stop");
  });

  async function converse() {
    stop();
    const controller = new AbortController();
    const { signal } = controller;
    current.current = controller;
    setError(null);
    setPhase("starting");
    type PendingReply = { readonly id: MessageId; readonly expires: number };
    let pending: PendingReply | null = null;
    let playbackError: Error | undefined;
    const fail = (message: string) => {
      stop();
      setError(message);
      setPhase("paused");
    };
    if (!recording.canStart) {
      fail(gt`Voice input is not available`);
      return;
    }
    try {
      while (!signal.aborted) {
        transcript.current = "";
        const capture = recording.bindRecording();
        await recording.start();
        signal.throwIfAborted();
        const started = capture.getState();
        if (started.phase !== "recording") {
          fail(started.error ?? gt`Voice input is not available`);
          return;
        }
        setPhase(pending ? "waiting" : "listening");

        const began = performance.now();
        let loudSince: number | null = null;
        let heardAt: number | null = null;
        let speaking = false;
        let speechInterrupted = false;
        const heard = await new Promise<boolean>((resolve, reject) => {
          const finish = (heardSpeech: boolean) => {
            window.clearInterval(timer);
            signal.removeEventListener("abort", cancel);
            resolve(heardSpeech);
          };
          const cancel = () => finish(false);
          const timer = window.setInterval(() => {
            const now = performance.now();
            const captureState = capture.getState();
            if (playbackError || captureState.phase !== "recording") {
              window.clearInterval(timer);
              signal.removeEventListener("abort", cancel);
              reject(
                playbackError ?? new Error(captureState.error ?? gt`Voice input is not available`),
              );
              return;
            }

            if (readLevel() >= 0.045) {
              loudSince = loudSince ?? now;
              if (now - loudSince >= 90) {
                if (heardAt === null) {
                  speechInterrupted = speaking;
                  if (speaking) readAloudController.interrupt(playbackId, "stop");
                  setPhase("listening");
                }
                heardAt = now;
              }
            } else {
              loudSince = null;
            }

            if (!speaking && heardAt === null && loudSince === null && pending) {
              const next = readReply(pending.id);
              if (next === null || (next === undefined && now >= pending.expires)) {
                pending = null;
                setError(gt`No reply is ready to read.`);
                setPhase("listening");
              } else if (next !== undefined) {
                pending = null;
                speaking = true;
                setPhase("speaking");
                void readAloudController.start(playbackId, next, readPreferences()).then(() => {
                  speaking = false;
                  if (signal.aborted || speechInterrupted) return;
                  const state = readAloudController.getSnapshot();
                  if (state.id === playbackId && state.status === "error") {
                    playbackError = new Error(state.error ?? gt`Playback unavailable`);
                  } else {
                    setPhase("listening");
                  }
                });
              }
            }

            if (heardAt !== null && (now - heardAt >= 800 || now - began >= 60_000)) {
              finish(true);
            } else if (
              !speaking &&
              heardAt === null &&
              loudSince === null &&
              now - began >= 60_000
            ) {
              finish(false);
            }
          }, 50);
          signal.addEventListener("abort", cancel, { once: true });
        });
        signal.throwIfAborted();
        if (!heard) {
          capture.cancel();
          continue;
        }

        setPhase("transcribing");
        await capture.stop();
        signal.throwIfAborted();
        const result = capture.getState();
        if (result.phase === "error" && result.errorCode !== "no-speech") {
          fail(result.error ?? gt`Voice input is not available`);
          return;
        }
        const message = transcript.current;
        if (!message) {
          setPhase(pending ? "waiting" : "listening");
          continue;
        }

        const id = newMessageId();
        setError(null);
        setPhase("sending");
        await send(message, id);
        signal.throwIfAborted();
        pending = { id, expires: performance.now() + 5 * 60_000 };
        onSent(id);
        setPhase("waiting");
      }
    } catch (cause) {
      if (signal.aborted) return;
      fail(thrownErrorMessage(cause) ?? gt`Voice input is not available`);
    }
  }

  const start = useEffectEvent(() => void converse());
  const close = useEffectEvent(() => {
    stop();
    onClose();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- this panel owns the foreground audio session and cancels it when hidden or unmounted
  useEffect(() => {
    const visibilityChanged = () => {
      if (document.hidden) close();
    };
    let mounted = true;
    document.addEventListener("visibilitychange", visibilityChanged);
    queueMicrotask(() => {
      if (mounted && !document.hidden) start();
    });
    return () => {
      mounted = false;
      document.removeEventListener("visibilitychange", visibilityChanged);
      stop();
    };
  }, [stop]);

  const status =
    error ??
    {
      starting: gt`Starting…`,
      listening: gt`Listening`,
      speaking: gt`Speaking`,
      transcribing: gt`Transcribing`,
      sending: gt`Sending…`,
      waiting: gt`Waiting for reply`,
      paused: gt`Paused`,
    }[phase];

  const closeConversation = () => {
    stop();
    onClose();
  };
  const closeOnEscape = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return;
    event.stopPropagation();
    closeConversation();
  };
  const unavailable = phase === "paused" ? recording.unavailable : null;
  const recovery = unavailable ? (
    <ComposerSpeechUnavailableButton unavailable={unavailable} size="compact" />
  ) : null;
  const retry =
    phase === "paused" ? (
      <Button size="icon-sm" variant="ghost-muted" aria-label={gt`Try again`} onClick={converse}>
        <RotateCcwIcon />
      </Button>
    ) : null;
  const zenHost = presentation?.zenHost ?? null;
  const position = canvas && gutter;
  const orbHost = zenHost ?? (position ? canvas : null);
  return (
    <>
      <span ref={attach} aria-hidden />
      {orbHost ? (
        createPortal(
          <div
            role="toolbar"
            aria-label={gt`Conversation mode`}
            data-conversation-gutter={zenHost ? undefined : true}
            data-conversation-zen={zenHost ? true : undefined}
            className={
              zenHost
                ? "flex min-w-0 max-w-full flex-col items-center gap-4 px-5 text-center"
                : "absolute z-10 flex min-w-0 flex-col items-center gap-2 text-center"
            }
            style={zenHost ? undefined : (position ?? undefined)}
            onKeyDown={closeOnEscape}
          >
            <span
              className={
                zenHost ? "conversation-orb size-32 sm:size-48" : "conversation-orb size-24"
              }
              data-phase={phase}
              aria-hidden
            />
            <span role="status" className="w-full text-sm wrap-break-word">
              {status}
            </span>
            <div className="flex items-center justify-center gap-1">
              {recovery}
              {retry}
              <Button
                size="icon-sm"
                variant="ghost-muted"
                aria-label={gt`Close`}
                onClick={closeConversation}
              >
                <XIcon />
              </Button>
            </div>
          </div>,
          orbHost,
        )
      ) : (
        <div
          role="toolbar"
          aria-label={gt`Conversation mode`}
          className="flex shrink-0 items-center"
          onKeyDown={closeOnEscape}
        >
          <span role="status" className="sr-only">
            {status}
          </span>
          {recovery}
          {retry}
          <Button
            size="icon-sm"
            variant="ghost-muted"
            aria-label={gt`Close`}
            title={status}
            onClick={closeConversation}
          >
            <span className="conversation-orb size-4" data-phase={phase} aria-hidden />
          </Button>
        </div>
      )}
    </>
  );
}
