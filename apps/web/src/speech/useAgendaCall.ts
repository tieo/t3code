import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  CallPortError,
  clientCallOwnership,
  createCallDriver,
  type CallDriver,
} from "@t3tools/client-runtime/conversation/callDriver";
import { awaitValue } from "@t3tools/client-runtime/conversation/awaitValue";
import { latestFocus, replyOf, spokenForm } from "@t3tools/client-runtime/conversation/callText";
import {
  CommandId,
  MessageId,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import { getLocale, getMessages, msg, useMessages } from "gt-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { useOpenThreadFamily } from "~/components/ThreadRouteView";
import { CONVERSATION_PLAYBACK_PREFIX } from "~/speech/readAloud";
import { useScratchProject } from "~/hooks/useScratchProject";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useClientSettings } from "~/hooks/useSettings";
import { randomUUID } from "~/lib/utils";
import { resolveProjectDefaultProviderModelSelection } from "~/providerInstances";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  useQuietThreadProjection,
  useThreadShell,
  useThreadVisibleTurnItems,
} from "~/state/entities";
import { orchestrationEnvironment } from "~/state/orchestration";
import { environmentServerConfigsAtom } from "~/state/server";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { agendaVoiceSettings, readAloudController } from "./readAloud";
import { useEnvironmentSpeechInput } from "./useEnvironmentSpeechInput";

const EMPTY_DRAFT = { text: "", selection: { start: 0, end: 0 } };
/** How long a turn may wait for the assistant's reply before the call counts as dropped. */
const REPLY_TIMEOUT_MS = 5 * 60_000;
/** How long a sent turn waits for the assistant thread to load before the call shows it unreachable. */
const SHELL_WAIT_MS = 15_000;
/** Marks a message as transcribed from a call, which the assistant's voice-call skill reads. */
const SPOKEN_PREFIX = "[spoken] ";

/** Reads one reply aloud and stops the playback when the call aborts it. */
async function playAloud(
  playbackId: string,
  text: string,
  settings: Awaited<ReturnType<typeof agendaVoiceSettings>>,
  signal: AbortSignal,
) {
  const stop = () => readAloudController.interrupt(playbackId, "stop");
  signal.addEventListener("abort", stop, { once: true });
  try {
    await readAloudController.start(playbackId, spokenForm(text, settings.language), settings);
    const state = readAloudController.getSnapshot();
    if (state.id === playbackId && state.status === "error") {
      const m = await getMessages();
      throw new CallPortError({
        kind: "voice_unavailable",
        message: state.error ?? m(msg("Playback unavailable")),
      });
    }
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

/**
 * One spoken conversation with the Agenda assistant of an environment. The returned driver holds
 * the call's state and timings; `state` re-renders on every change.
 */
export function useAgendaCall(input: {
  readonly environmentId: EnvironmentId | null;
  readonly projectId?: ProjectId | null;
}) {
  const m = useMessages();
  const { environmentId } = input;
  const preferences = useClientSettings((settings) => settings.readAloud);
  const { openScratchProject } = useScratchProject();
  const locate = useAtomCommand(orchestrationEnvironment.workspaceAssistant, {
    reportFailure: false,
  });
  const create = useAtomCommand(orchestrationEnvironment.launchThread, { reportFailure: false });
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn);
  const [owner, setOwner] = useState<ReturnType<typeof scopeThreadRef> | null>(null);
  const ref = owner?.environmentId === environmentId ? owner : null;
  const threadId = ref?.threadId ?? null;
  const shell = useThreadShell(ref);
  useOpenThreadFamily(ref, shell === null);
  const items = useThreadVisibleTurnItems(ref);
  const runs = useQuietThreadProjection(ref)?.projection?.runs;

  const playbackId = `${CONVERSATION_PLAYBACK_PREFIX}agenda-call:${environmentId ?? "none"}`;
  const transcript = useRef("");
  const recording = useEnvironmentSpeechInput({
    environmentId: environmentId ?? ("none" as EnvironmentId),
    projectId: input.projectId ?? null,
    ownerKey: playbackId,
    cleanup: false,
    echoCancellation: true,
    disabled: environmentId === null,
    readDraft: () => EMPTY_DRAFT,
    commitDraft: (value) => {
      transcript.current = value.trim();
    },
  });

  const sentMessages = useRef(new Map<number, { id: MessageId; at: number }>());
  const delivered = useRef(new Set<number>());

  const ensureThread = useStableCallback(async (): Promise<ThreadId> => {
    if (!environmentId)
      throw new CallPortError({
        kind: "unreachable",
        message: m(msg("No environment to talk to")),
      });
    const request = { environmentId, input: {} };
    const found = await locate(request);
    if (found._tag === "Failure") {
      throw new CallPortError({
        kind: "unreachable",
        message: m(msg("Cannot reach the assistant")),
      });
    }
    const { threadId: id, exists } = found.value;
    if (!exists) {
      const project = await openScratchProject(environmentId);
      const config = appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId);
      if (!project || !config) {
        throw new CallPortError({
          kind: "unreachable",
          message: m(msg("T3 Code could not open the assistant")),
        });
      }
      const { settings } = resolveProjectSettings(config.settings, project.id, project);
      const { selection } = resolveNewThreadModelSelection({
        defaultSelection:
          settings.defaultModelSelection ??
          resolveProjectDefaultProviderModelSelection(
            config.providers,
            config.settings,
            project.id,
          ),
        modelChain: config.settings.modelChain,
        providers: config.providers,
        settings: config.settings,
        projectId: project.id,
        runtimeMode: settings.defaultRuntimeMode,
        now: Date.now(),
      });
      if (!selection)
        throw new CallPortError({ kind: "unreachable", message: m(msg("No provider available")) });
      const created = await create({
        environmentId,
        input: {
          commandId: CommandId.make(`launch:${id}`),
          threadId: id,
          projectId: project.id,
          title: m(msg("Assistant")),
          modelSelection: selection,
          runtimeMode: settings.defaultRuntimeMode,
          interactionMode: "default",
          workspaceStrategy: { type: "root" },
        },
      });
      if (created._tag === "Failure") {
        // Another client can win creation, or the acknowledgement can be lost.
        const check = await locate(request);
        if (check._tag === "Failure" || !check.value.exists || check.value.threadId !== id) {
          throw new CallPortError({
            kind: "unreachable",
            message: m(msg("Cannot reach the assistant")),
          });
        }
      }
    }
    setOwner(scopeThreadRef(environmentId, id));
    return id;
  });

  const readLevel = useStableCallback(() => recording.level);

  const openCapture = useStableCallback(async () => {
    const voice = recording;
    if (!voice.canStart) {
      throw new CallPortError({
        kind: "mic_denied",
        message: m(msg("Voice input is not available")),
      });
    }
    transcript.current = "";
    const capture = voice.bindRecording();
    await voice.start();
    const started = capture.getState();
    if (started.phase !== "recording") {
      throw new CallPortError({
        kind: "mic_denied",
        message: started.error ?? m(msg("Voice input is not available")),
      });
    }
    return {
      level: readLevel,
      cancel: () => capture.cancel(),
      stop: async () => {
        await capture.stop();
        const result = capture.getState();
        if (result.phase === "error" && result.errorCode !== "no-speech") {
          throw new CallPortError({
            kind: "unreachable",
            message: result.error ?? m(msg("Voice input is not available")),
          });
        }
        const text = transcript.current;
        transcript.current = "";
        return text;
      },
    };
  });

  const readShell = useStableCallback((host: EnvironmentId, id: ThreadId) =>
    environmentId === host && shell?.id === id ? shell : null,
  );

  const restore = useStableCallback(async (signal: AbortSignal) => {
    if (!environmentId) return;
    const found = await locate({ environmentId, input: {} });
    if (signal.aborted) return;
    if (found._tag === "Failure")
      throw new CallPortError({
        kind: "unreachable",
        message: m(msg("Cannot reach the assistant")),
      });
    if (found.value.exists) setOwner(scopeThreadRef(environmentId, found.value.threadId));
  });

  const sendTurn = useStableCallback(async (turn: number | null, text: string) => {
    const id = await ensureThread();
    const thread = scopeThreadRef(environmentId!, id);
    // The thread's own modes decide how it runs: wait for its shell, never assume them.
    const loaded = await awaitValue(() => readShell(thread.environmentId, id), {
      every: (ms, tick) => {
        const handle = window.setInterval(tick, ms);
        return () => window.clearInterval(handle);
      },
      now: () => performance.now(),
      timeoutMs: SHELL_WAIT_MS,
    }).catch(() => {
      throw new CallPortError({
        kind: "unreachable",
        message: m(msg("Cannot reach the assistant")),
      });
    });
    const messageId = MessageId.make(randomUUID());
    if (turn !== null) sentMessages.current.set(turn, { id: messageId, at: performance.now() });
    const result = await startTurn({
      environmentId: thread.environmentId,
      input: {
        commandId: CommandId.make(randomUUID()),
        threadId: id,
        message: {
          messageId,
          role: "user",
          text: turn === null ? text : SPOKEN_PREFIX + text,
          attachments: [],
        },
        runtimeMode: loaded.runtimeMode,
        interactionMode: loaded.interactionMode,
        dispatchMode: "auto",
        createdAt: new Date().toISOString(),
        resendAfterSocketLoss: false,
      },
    });
    if (result._tag !== "Success") {
      throw new CallPortError({
        kind: "unreachable",
        message: m(msg("The assistant did not take the message")),
      });
    }
  });

  const play = useStableCallback(async (text: string, signal: AbortSignal) => {
    const settings = await agendaVoiceSettings(preferences, environmentId, getLocale(), signal);
    if (!signal.aborted) await playAloud(playbackId, text, settings, signal);
  });

  const [driver] = useState<CallDriver>(() =>
    createCallDriver({
      ownership: clientCallOwnership,
      now: () => performance.now(),
      every: (ms, tick) => {
        const handle = window.setInterval(tick, ms);
        return () => window.clearInterval(handle);
      },
      openCapture,
      send: sendTurn,
      play,
    }),
  );

  const state = useSyncExternalStore(driver.subscribe, driver.getState, driver.getState);

  // The assistant's reply to each sent turn arrives as its run completes; the focus follows its tool calls.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- feeds the call driver from the assistant thread's store, an external system
  useEffect(() => {
    if (!runs) return;
    const turnItems = items.map((entry) => entry.item);
    for (const [turn, sent] of sentMessages.current) {
      if (delivered.current.has(turn)) continue;
      const reply = replyOf(sent.id, runs, turnItems);
      if (reply.status === "text") {
        if (reply.done) delivered.current.add(turn);
        driver.deliverReply(turn, reply.text, reply.done);
      } else if (reply.status === "failed") {
        delivered.current.add(turn);
        driver.fail("call_dropped", m(msg("Call dropped")));
      } else if (performance.now() - sent.at > REPLY_TIMEOUT_MS) {
        delivered.current.add(turn);
        driver.fail("call_dropped", m(msg("Call dropped")));
      }
    }
    const focus = latestFocus(turnItems);
    const current = driver.getState().subject;
    if (
      focus &&
      (current?.itemId !== focus.itemId ||
        current.index !== focus.index ||
        current.title !== focus.title)
    ) {
      driver.focus(focus.itemId, focus.index, focus.total, focus.title ?? undefined);
    }
  }, [driver, items, m, runs]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a hidden page cannot keep the microphone, and an unmounted call must release it
  useEffect(() => {
    const hidden = () => {
      if (document.hidden) driver.pause();
    };
    document.addEventListener("visibilitychange", hidden);
    return () => {
      document.removeEventListener("visibilitychange", hidden);
      driver.end();
    };
  }, [driver]);

  return {
    driver,
    state,
    threadId,
    /** The model this assistant thread runs on, for the panel's header. */
    model: shell?.modelSelection.model ?? null,
    unavailable: recording.unavailable,
    level: readLevel,
    restore,
    items,
    sendText: (text: string) => sendTurn(null, text),
  };
}
