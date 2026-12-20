import { CallPortError, type CallCapture } from "@t3tools/client-runtime/conversation/callDriver";
import { spokenForm } from "@t3tools/client-runtime/conversation/callText";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  CommandId,
  DEFAULT_READ_ALOUD_SETTINGS,
  EnvironmentId,
  MessageId,
  ThreadId,
  type ReadAloudSettings,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import { getLocale, getMessages, mSource, msg } from "gt-react-native";
import { AsyncResult } from "effect/reactivity";
import type { MessageResolver } from "../../i18n/messages";
import { uuidv4 } from "../../lib/uuid";
import { buildModelOptions, resolveDefaultableModelSelection } from "../../lib/modelOptions";
import { appAtomRegistry } from "../../state/atom-registry";
import { orchestrationEnvironment } from "../../state/orchestration";
import { mobilePreferencesAtom } from "../../state/preferences";
import { projectEnvironment } from "../../state/projects";
import { environmentServerConfigsAtom } from "../../state/server";
import { environmentThreadDetails } from "../../state/threads";
import { enqueueThreadOutboxMessage } from "../../state/thread-outbox";
import { agendaVoiceSettings, readAloudController } from "../read-aloud/playback";
import { voiceInputAtom } from "../voice-input/VoiceInputProvider";
import { agendaFailureWords } from "./agendaServerActionsLive";
import type {
  AgendaCallDeps,
  AgendaCallThread,
} from "@t3tools/client-runtime/conversation/agendaCallAdapter";

const unreachable = (message: string) => new CallPortError({ kind: "unreachable", message });
const CALL_OWNER = "agenda-call";
const PLAYBACK_ID = "agenda-call:playback";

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
  const m = await getMessages();
  const project = scratch.value;
  const config = appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId);
  if (!config) throw unreachable(m(msg("T3 Code could not open the assistant")));
  const { settings } = resolveProjectSettings(config.settings, project.id, project);
  const defaultSelection =
    resolveDefaultableModelSelection(config, settings.defaultModelSelection ?? null, project.id) ??
    buildModelOptions(config, null, undefined, project.id)[0]?.selection ??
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

const refOf = (environmentId: string, threadId: string) => ({
  environmentId: EnvironmentId.make(environmentId),
  threadId: ThreadId.make(threadId),
});

function readThread(environmentId: string, threadId: string): AgendaCallThread | null {
  const ref = refOf(environmentId, threadId);
  const structure = appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(ref));
  const runs = structure?.projection?.runs;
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

/** The microphone: the app's one voice input, with its transcript kept for the call. */
async function openCapture(label: string): Promise<CallCapture> {
  const { session, audioLevels } = appAtomRegistry.get(voiceInputAtom);
  let transcript = "";
  await session.start({
    ownerKey: CALL_OWNER,
    label,
    readDraft: () => ({ ownerKey: CALL_OWNER, text: "", selection: { start: 0, end: 0 } }),
    commitDraft: (text) => {
      transcript = text.trim();
    },
  });
  const m = await getMessages();
  const started = session.controller.currentState;
  if (started.phase !== "recording") {
    throw new CallPortError({
      kind: started.errorAction === "settings" ? "mic_denied" : "unreachable",
      message: started.error ?? m(msg("Voice input is not available")),
    });
  }
  return {
    level: () => Math.max(0, ...audioLevels.get()),
    cancel: () => session.cancel(CALL_OWNER),
    async stop() {
      await session.controller.stop();
      const result = session.controller.currentState;
      if (result.phase === "error" && result.errorCode !== "no-speech") {
        throw unreachable(result.error ?? m(msg("Voice input is not available")));
      }
      const text = transcript;
      transcript = "";
      return text;
    },
  };
}

function readAloudSettings(): ReadAloudSettings {
  const preferences = appAtomRegistry.get(mobilePreferencesAtom);
  const settings = AsyncResult.isSuccess(preferences)
    ? (preferences.value.readAloud ?? DEFAULT_READ_ALOUD_SETTINGS)
    : DEFAULT_READ_ALOUD_SETTINGS;
  return settings;
}

async function play(environmentId: string | null, text: string, signal: AbortSignal) {
  const settings = await agendaVoiceSettings(
    readAloudSettings(),
    environmentId === null ? null : EnvironmentId.make(environmentId),
    getLocale(),
    signal,
  );
  if (signal.aborted) return;
  const stop = () => readAloudController.interrupt(PLAYBACK_ID, "stop");
  signal.addEventListener("abort", stop, { once: true });
  try {
    await readAloudController.start(PLAYBACK_ID, spokenForm(text, settings.language), settings);
  } finally {
    signal.removeEventListener("abort", stop);
  }
  const state = readAloudController.getSnapshot();
  if (state.id === PLAYBACK_ID && state.status === "error") {
    const m = await getMessages();
    throw new CallPortError({
      kind: "voice_unavailable",
      message: state.error ?? m(msg("Playback unavailable")),
    });
  }
}

export function agendaCallPorts(
  environmentId: () => string | null,
  m: MessageResolver = mSource,
): AgendaCallDeps {
  return {
    environmentId,
    ensureThread: ensureAssistantThread,
    async sendMessage({ environmentId: env, threadId, messageId, text }) {
      await enqueueThreadOutboxMessage({
        environmentId: EnvironmentId.make(env),
        threadId: ThreadId.make(threadId),
        messageId: MessageId.make(messageId),
        commandId: CommandId.make(uuidv4()),
        text,
        attachments: [],
        dispatchMode: "queue",
        createdAt: new Date().toISOString(),
      });
    },
    readThread,
    watchThread,
    openCapture: () => openCapture(m(msg("Agenda call"))),
    play: (text, signal) => play(environmentId(), text, signal),
    now: () => performance.now(),
    every: (ms, tick) => {
      const handle = setInterval(tick, ms);
      return () => clearInterval(handle);
    },
    newId: uuidv4,
    words: {
      noEnvironment: m(msg("No environment to talk to")),
      notTaken: m(msg("The assistant did not take the message")),
      dropped: m(msg("Call dropped")),
    },
  };
}
