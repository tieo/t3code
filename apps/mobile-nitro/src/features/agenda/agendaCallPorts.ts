import { CallPortError, type CallCapture } from "@t3tools/client-runtime/conversation/callDriver";
import { spokenForm } from "@t3tools/client-runtime/conversation/callText";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { createEnvironmentReadAloud } from "@t3tools/client-runtime/read-aloud";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  CommandId,
  DEFAULT_READ_ALOUD_SETTINGS,
  EnvironmentId,
  MessageId,
  ThreadId,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { msg } from "gt-i18n";

import { currentFormattingLocale, m } from "../../i18n/messages.ts";
import { randomUUID } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { orchestrationEnvironment } from "../../state/orchestration.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { environmentSession } from "../../state/server.ts";
import { environmentServerConfigsAtom } from "../../state/threadList.ts";
import { environmentThreadDetails, sendMessage } from "../../state/threads.ts";
import { runSpeech } from "../../state/voice.ts";
import { createAudioPlayer } from "../../ui/AudioPlayer.ts";
import { buildModelOptions } from "../modelPicker/modelOptions.ts";
import { globalVoiceSession } from "../voice/voiceSession.ts";
import type {
  AgendaCallDeps,
  AgendaCallThread,
} from "@t3tools/client-runtime/conversation/agendaCallAdapter";

const unreachable = (message: string) => new CallPortError({ kind: "unreachable", message });
const CALL_OWNER = "agenda-call";
/** How long a stopped recording may take to turn into words. */
const TRANSCRIPT_WAIT_MS = 60_000;

export function agendaFailureWords(cause: Cause.Cause<unknown>) {
  const error = Cause.squash(cause);
  return errorDisplayMessage(error, m) ?? (error instanceof Error ? error.message : String(error));
}

const refOf = (environmentId: string, threadId: string) => ({
  environmentId: EnvironmentId.make(environmentId),
  threadId: ThreadId.make(threadId),
});

/** The assistant's thread on a host, created in a scratch project when the host has none yet. */
async function ensureAssistantThread(environmentIdText: string): Promise<string> {
  const environmentId = EnvironmentId.make(environmentIdText);
  const locate = () =>
    runAtomCommand(
      appAtomRegistry,
      orchestrationEnvironment.workspaceAssistant,
      { environmentId, input: {} },
      { reportFailure: false },
    );
  const found = await locate();
  if (found._tag === "Failure") throw unreachable(agendaFailureWords(found.cause));
  const { threadId: id, exists } = found.value;
  if (exists) return id;
  const scratch = await runAtomCommand(
    appAtomRegistry,
    projectEnvironment.openScratch,
    { environmentId, input: {} },
    { reportFailure: false },
  );
  if (scratch._tag === "Failure") throw unreachable(agendaFailureWords(scratch.cause));
  const project = scratch.value;
  const config = appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId);
  if (!config) throw unreachable(m(msg("T3 Code could not open the assistant")));
  const { settings } = resolveProjectSettings(config.settings, project.id, project);
  const defaultSelection =
    settings.defaultModelSelection ??
    buildModelOptions(config, null, project.id)[0]?.selection ??
    null;
  const { selection } = resolveNewThreadModelSelection({
    defaultSelection,
    modelChain: config.settings.modelChain,
    providers: config.providers,
    settings: config.settings,
    projectId: project.id,
    runtimeMode: settings.defaultRuntimeMode,
    now: Date.now(),
  });
  if (!selection) throw unreachable(m(msg("No provider available")));
  const created = await runAtomCommand(
    appAtomRegistry,
    orchestrationEnvironment.launchThread,
    {
      environmentId,
      input: {
        commandId: CommandId.make(`launch:${id}`),
        threadId: ThreadId.make(id),
        projectId: project.id,
        title: m(msg("Assistant")),
        modelSelection: selection,
        runtimeMode: settings.defaultRuntimeMode,
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
      },
    },
    { reportFailure: false },
  );
  if (created._tag === "Failure") {
    // Another client can win creation, or the acknowledgement can be lost.
    const check = await locate();
    if (check._tag === "Failure" || !check.value.exists || check.value.threadId !== id) {
      throw unreachable(agendaFailureWords(created.cause));
    }
  }
  return id;
}

function readThread(environmentId: string, threadId: string): AgendaCallThread | null {
  const ref = refOf(environmentId, threadId);
  const runs = appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(ref))?.projection?.runs;
  if (!runs) return null;
  const items = appAtomRegistry.get(environmentThreadDetails.visibleTurnItemsAtom(ref));
  return { runs, items: items.map((entry) => entry.item) };
}

function watchThread(environmentId: string, threadId: string, onChange: () => void) {
  const ref = refOf(environmentId, threadId);
  const stops = [
    appAtomRegistry.subscribe(environmentThreadDetails.quietThreadAtom(ref), onChange),
    appAtomRegistry.subscribe(environmentThreadDetails.visibleTurnItemsAtom(ref), onChange),
  ];
  return () => {
    for (const stop of stops) stop();
  };
}

/** The send path needs the thread loaded; a freshly launched assistant thread arrives a moment later. */
function threadLoaded(environmentId: string, threadId: string, timeoutMs: number) {
  const atom = environmentThreadDetails.threadAtom(refOf(environmentId, threadId));
  if (appAtomRegistry.get(atom) !== null) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      stop();
      resolve(false);
    }, timeoutMs);
    const stop = appAtomRegistry.subscribe(atom, (thread) => {
      if (thread === null) return;
      clearTimeout(timer);
      stop();
      resolve(true);
    });
  });
}

/** The microphone: the app's one voice input, with its transcript kept for the call. */
async function openCapture(): Promise<CallCapture> {
  let transcript = "";
  await globalVoiceSession.start({
    ownerKey: CALL_OWNER,
    recordingHandler: null,
    label: m(msg("Agenda call")),
    readDraft: () => ({ ownerKey: CALL_OWNER, text: "", selection: { start: 0, end: 0 } }),
    commitDraft: (text) => {
      transcript = text.trim();
    },
  });
  const started = globalVoiceSession.getSnapshot().state;
  if (started.phase !== "recording") {
    throw new CallPortError({
      kind: started.errorAction === "settings" ? "mic_denied" : "unreachable",
      message: started.error ?? m(msg("Voice input is not available")),
    });
  }
  const settled = () =>
    new Promise<void>((resolve) => {
      const done = () => {
        const { phase } = globalVoiceSession.getSnapshot().state;
        if (phase === "idle" || phase === "error") {
          stop();
          clearTimeout(timer);
          resolve();
        }
      };
      const stop = globalVoiceSession.subscribe(done);
      const timer = setTimeout(() => {
        stop();
        resolve();
      }, TRANSCRIPT_WAIT_MS);
      done();
    });
  return {
    level: () => Math.max(0, ...globalVoiceSession.getSnapshot().levels),
    cancel: () => globalVoiceSession.cancel(CALL_OWNER),
    async stop() {
      globalVoiceSession.stop();
      await settled();
      const result = globalVoiceSession.getSnapshot().state;
      if (result.phase === "error" && result.errorCode !== "no-speech") {
        throw unreachable(result.error ?? m(msg("Voice input is not available")));
      }
      const text = transcript;
      transcript = "";
      return text;
    },
  };
}

const readAloud = createEnvironmentReadAloud({
  connection: (environmentId) =>
    Option.getOrNull(
      appAtomRegistry.get(environmentSession.preparedConnectionValueAtom(environmentId)),
    ),
  run: runSpeech,
});

/** Speaks `text` with the host's own voice and plays the streamed audio on the device. */
async function play(environmentId: string | null, text: string, signal: AbortSignal) {
  if (environmentId === null) {
    throw new CallPortError({
      kind: "voice_unavailable",
      message: m(msg("No environment to talk to")),
    });
  }
  const player = createAudioPlayer();
  try {
    const settings = await readAloud.conversationSettings(
      DEFAULT_READ_ALOUD_SETTINGS,
      EnvironmentId.make(environmentId),
      currentFormattingLocale(),
      signal,
      "local",
    );
    if (signal.aborted) return;
    const speech = await readAloud.start(
      spokenForm(text, settings.language),
      settings,
      signal,
      undefined,
    );
    if (signal.aborted) return;
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => resolve();
      signal.addEventListener("abort", onAbort, { once: true });
      player.setOnStatus((status) => {
        if (status.error) {
          signal.removeEventListener("abort", onAbort);
          reject(new Error(status.error));
        } else if (status.didJustFinish) {
          signal.removeEventListener("abort", onAbort);
          resolve();
        }
      });
      player.load(speech.url);
      player.play();
    });
  } catch (cause) {
    if (signal.aborted) return;
    throw new CallPortError({
      kind: "voice_unavailable",
      message:
        cause instanceof Error && cause.message ? cause.message : m(msg("Playback unavailable")),
    });
  } finally {
    player.setOnStatus(undefined);
    player.release();
  }
}

export function agendaCallPorts(environmentId: () => string | null): AgendaCallDeps {
  return {
    environmentId,
    ensureThread: ensureAssistantThread,
    async sendMessage({ environmentId: env, threadId, messageId, text }) {
      if (!(await threadLoaded(env, threadId, 10_000))) {
        throw unreachable(m(msg("The assistant did not take the message")));
      }
      const result = await sendMessage({
        ...refOf(env, threadId),
        text,
        messageId: MessageId.make(messageId),
      });
      if (result === null || result._tag !== "Success") {
        throw unreachable(m(msg("The assistant did not take the message")));
      }
    },
    readThread,
    watchThread,
    openCapture,
    play: (text, signal) => play(environmentId(), text, signal),
    now: () => Date.now(),
    every: (ms, tick) => {
      const handle = setInterval(tick, ms);
      return () => clearInterval(handle);
    },
    newId: randomUUID,
    words: {
      noEnvironment: m(msg("No environment to talk to")),
      notTaken: m(msg("The assistant did not take the message")),
      dropped: m(msg("Call dropped")),
    },
  };
}
