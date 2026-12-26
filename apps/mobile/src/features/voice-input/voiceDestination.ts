import { translatableMessage, errorText } from "@t3tools/client-runtime/errors";
import { msg } from "gt-react-native";

import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { VoiceTranscriptionDestination } from "@t3tools/contracts/settings";
import {
  type CloudSpeechModelId,
  type CloudSpeechProvider,
  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
} from "@t3tools/contracts/speech";
import {
  ensureEnvironmentSpeechModel,
  getEnvironmentSpeechModels,
  getEnvironmentSpeechStreamUrl,
  openSpeechStream,
  getCloudSpeechKeys,
  getCloudSpeechModels,
  requireCloudSpeechKey,
  transcribeCloudPcm,
  getEnvironmentSpeechStatus,
  prewarmEnvironmentSpeech,
  transcribeEnvironmentPcm,
  VoiceTranscriptionError,
} from "@t3tools/client-runtime/voice-input";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as HttpClient from "effect/http/HttpClient";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { voiceM4aMode, effectiveSpeechLanguage } from "@t3tools/shared/speech";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { requireOptionalNativeModule } from "expo";
import { fetch as expoFetch } from "expo/fetch";
import { File, FileMode } from "expo-file-system";

import { appAtomRegistry } from "../../state/atom-registry";
import { environmentPresentations } from "../../state/presentation";
import { environmentSession, sessionHasScope } from "../../state/session";
import { connectionAtomRuntime } from "../../connection/runtime";
import { uuidv4 } from "../../lib/uuid";
import { createEnvironmentTranscriber } from "./environmentTranscriber";
import { followPcmFile } from "./pcmTail";
import { speechInstallStore, speechPreviewStore } from "./speechInstall";
import {
  readVoiceDestinationChosen,
  readVoiceGrant,
  writeVoiceDestinationChosen,
  writeVoiceGrant,
  type VoiceGrant,
} from "./voiceGrantStorage";

const storedGrant = Atom.make(Effect.promise(readVoiceGrant)).pipe(Atom.keepAlive);
const choice = Atom.make<VoiceGrant | null | undefined>(undefined).pipe(Atom.keepAlive);
export const voiceGrantAtom = Atom.make((get) => {
  const chosen = get(choice);
  if (chosen !== undefined) return chosen;
  return AsyncResult.getOrElse(get(storedGrant), () => null);
});

const storedChosen = Atom.make(Effect.promise(readVoiceDestinationChosen)).pipe(Atom.keepAlive);
const chosenFlag = Atom.make(false).pipe(Atom.keepAlive);
// Loading or unreadable counts as chosen: the host default must never overwrite a real choice.
const destinationChosenAtom = Atom.make(
  (get) =>
    get(chosenFlag) ||
    get(voiceGrantAtom) !== null ||
    AsyncResult.getOrElse(get(storedChosen), () => true),
);

let choiceRevision = 0;

type CloudDestination = Extract<VoiceTranscriptionDestination, { kind: "cloud" }>;
/** OpenRouter has no default model, so a cloud choice without one is no choice at all. */
function cloudVoiceDestination(
  environmentId: EnvironmentId,
  provider: CloudSpeechProvider,
  model?: CloudSpeechModelId,
): CloudDestination | null {
  if (provider === "openrouter")
    return model ? { kind: "cloud", environmentId, provider, model } : null;
  return { kind: "cloud", environmentId, provider };
}

export function chooseVoiceDestination(
  environmentId: EnvironmentId | null,
  provider?: CloudSpeechProvider,
  model?: CloudSpeechModelId,
) {
  choiceRevision++;
  appAtomRegistry.set(chosenFlag, true);
  // A failed change must not leave the old destination armed in this session.
  appAtomRegistry.set(choice, null);
  const destination: VoiceTranscriptionDestination | null =
    environmentId === null
      ? null
      : provider
        ? cloudVoiceDestination(environmentId, provider, model)
        : { kind: "environment", environmentId };
  const grant: VoiceGrant | null = destination && { id: uuidv4(), destination };
  writeVoiceGrant(grant);
  writeVoiceDestinationChosen();
  appAtomRegistry.set(choice, grant);
}

/**
 * Until a destination is chosen, dictation goes to the host the composer's thread runs on, which is
 * the person's own environment. Settings → Voice keeps on-device and every other destination.
 */
export function adoptHostVoiceDestination(environmentId: EnvironmentId) {
  if (appAtomRegistry.get(destinationChosenAtom)) return;
  if (appAtomRegistry.get(voiceConnectionAtom(environmentId)) === null) return;
  chooseVoiceDestination(environmentId);
}

export function pendingCloudVoiceChoice(
  id: EnvironmentId,
  provider: CloudSpeechProvider,
  model?: CloudSpeechModelId,
) {
  const revision = ++choiceRevision;
  return () => {
    if (revision === choiceRevision) chooseVoiceDestination(id, provider, model);
  };
}

const native = requireOptionalNativeModule<{
  decodeRecording?: (uri: string) => Promise<Uint8Array>;
}>("T3VoiceTranscription");
export const hasEnvironmentVoiceCapture = typeof native?.decodeRecording === "function";

export function decodeRecording(uri: string) {
  if (!native?.decodeRecording)
    throw new VoiceTranscriptionError({
      code: "unavailable",
      ...translatableMessage(msg("Update T3 Code to transcribe on an environment.")),
    });
  return native.decodeRecording(uri);
}

const voiceConnections = (capability: "voiceTranscription" | "cloudVoiceTranscription") =>
  Atom.family((id: EnvironmentId) =>
    Atom.make((get) => {
      const environment = get(environmentPresentations.presentationAtom(id));
      if (
        !hasEnvironmentVoiceCapture ||
        environment?.connection.phase !== "connected" ||
        !environment.serverConfig?.environment.capabilities[capability] ||
        !sessionHasScope(
          get(environmentSession.sessionStateAtom(id)),
          AuthOrchestrationOperateScope,
        )
      )
        return null;
      return Option.getOrNull(get(environmentSession.preparedConnectionValueAtom(id)));
    }),
  );
export const voiceConnectionAtom = voiceConnections("voiceTranscription");
export const cloudVoiceConnectionAtom = voiceConnections("cloudVoiceTranscription");

// React Native's XMLHttpRequest fetch follows redirects. Expo's native transport honors redirect: "error".
export function runSpeech<A, E>(
  effect: Effect.Effect<A, E, HttpClient.HttpClient>,
  signal?: AbortSignal,
  canSend: () => boolean = () => true,
) {
  return Effect.runPromise(
    AtomRegistry.getResult(appAtomRegistry, connectionAtomRuntime).pipe(
      Effect.flatMap((context) =>
        effect.pipe(
          Effect.provideService(FetchHttpClient.Fetch, async (url, options) => {
            if (signal?.aborted || !canSend())
              throw new VoiceTranscriptionError({
                code: "cancelled",
                ...translatableMessage(msg("Your transcription choice changed.")),
              });
            return expoFetch(url, { ...options, redirect: "error" });
          }),
          Effect.provide(context),
        ),
      ),
    ),
    { signal },
  );
}

/** The granted environment's connection while it can load a local speech model. */
export const voicePrewarmConnectionAtom = Atom.make((get) => {
  const grant = get(voiceGrantAtom);
  return grant?.destination.kind === "environment"
    ? get(voiceConnectionAtom(grant.destination.environmentId))
    : null;
});

/** Loads the granted environment's model while a composer's mic is on screen. */
export function prewarmVoiceDestination(prepared: PreparedConnection, canStart: () => boolean) {
  prewarmEnvironmentSpeech(
    prepared,
    (effect) => runSpeech(effect),
    () => canStart() && appAtomRegistry.get(voicePrewarmConnectionAtom) === prepared,
  );
}

function environmentTranscriber(
  prepared: PreparedConnection,
  canSend: () => boolean,
  cloud?: CloudDestination,
) {
  const provider = cloud?.provider;
  const model = cloud?.provider === "openrouter" ? cloud.model : undefined;
  const mode = voiceM4aMode(prepared.descriptor?.capabilities);
  const useM4a = mode === "decode" || (mode === "passthrough" && provider !== undefined);
  // Set by each recording's status read: whether this environment decodes audio as it arrives.
  let streamable = false;
  return createEnvironmentTranscriber({
    canSend,
    prepare: async (signal) => {
      if (provider) {
        await runSpeech(requireCloudSpeechKey(prepared, provider), signal, canSend);
        return "auto";
      }
      let status = await runSpeech(getEnvironmentSpeechStatus(prepared), signal, canSend);
      if (!status.supported)
        throw new VoiceTranscriptionError({ code: "unavailable", message: status.reason });
      if (status.state === "missing-model") {
        // Recording is already running; the transcript waits for the environment's own install.
        try {
          const installed = await runSpeech(
            ensureEnvironmentSpeechModel(prepared, speechInstallStore.set),
            signal,
            canSend,
          );
          status = installed;
        } finally {
          speechInstallStore.set(null);
        }
      }
      streamable =
        status.supported && (status.supportsStreaming || status.supportsBufferedStreaming === true);
      return status.languages
        ? effectiveSpeechLanguage(
            {
              languages: status.languages,
              supportsLanguageDetection: status.supportsLanguageDetection ?? false,
            },
            "auto",
          )
        : "auto";
    },
    readM4a: useM4a ? (uri) => new File(uri).bytes() : undefined,
    // The live recorder writes raw 16 kHz PCM; the compressed recorder needs decoding.
    decode: (uri) => (uri.endsWith(".pcm") ? new File(uri).bytes() : decodeRecording(uri)),
    live: async (uri, signal) => {
      if (provider || !streamable || !uri.endsWith(".pcm")) return null;
      const url = await runSpeech(getEnvironmentSpeechStreamUrl(prepared), signal, canSend);
      const stream = openSpeechStream({
        url,
        options: DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        signal,
        canSend,
        onText: speechPreviewStore.set,
        onError: () => speechPreviewStore.set(null),
      });
      const handle = new File(uri).open(FileMode.ReadOnly);
      const follower = followPcmFile({
        read: (max) => handle.readBytes(max),
        feed: stream.feed,
        signal,
      });
      const release = () => {
        speechPreviewStore.set(null);
        handle.close();
      };
      signal.addEventListener("abort", release, { once: true });
      return {
        finish: async () => {
          try {
            await follower.finish();
            return await stream.finish();
          } finally {
            signal.removeEventListener("abort", release);
            release();
          }
        },
      };
    },
    upload: async (pcm, signal) =>
      (
        await runSpeech(
          provider
            ? transcribeCloudPcm(
                prepared,
                provider,
                pcm,
                DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
                canSend,
                model,
              )
            : transcribeEnvironmentPcm(
                prepared,
                pcm,
                DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
                canSend,
              ),
          signal,
          canSend,
        )
      ).text,
  });
}

const speechAtom = <A, E>(
  id: EnvironmentId,
  read: (prepared: PreparedConnection) => Effect.Effect<A, E, HttpClient.HttpClient>,
  connectionAtom = voiceConnectionAtom,
) =>
  Atom.make((get) => {
    const prepared = get(connectionAtom(id));
    return prepared
      ? Effect.tryPromise({
          try: (signal) => runSpeech(read(prepared), signal),
          catch: (cause) =>
            new VoiceTranscriptionError({
              code: "unavailable",
              message: errorText(cause),
            }),
        })
      : Effect.succeed(null);
  });

export const voiceSpeechStatusAtom = Atom.family((id: EnvironmentId) =>
  speechAtom(id, getEnvironmentSpeechStatus),
);
export const cloudVoiceKeysAtom = Atom.family((id: EnvironmentId) =>
  speechAtom(id, getCloudSpeechKeys, cloudVoiceConnectionAtom),
);
export const cloudVoiceModelsAtom = Atom.family((id: EnvironmentId | null) =>
  id === null
    ? Atom.make(Effect.succeed(null))
    : speechAtom(id, getCloudSpeechModels, cloudVoiceConnectionAtom),
);
export const voiceSpeechModelsAtom = Atom.family((id: EnvironmentId) =>
  speechAtom(id, (prepared) => getEnvironmentSpeechModels(prepared)),
);
// Fetched once for the model sheet; download progress polls the lighter list above.
export const voiceSpeechBenchmarksAtom = Atom.family((id: EnvironmentId) =>
  speechAtom(id, (prepared) => getEnvironmentSpeechModels(prepared, true)),
);

// null selects on-device; a grant with no usable transcriber must never fall back.
export const voiceRouteAtom = Atom.make((get) => {
  const grant = get(voiceGrantAtom);
  if (!grant) return null;
  const cloud = grant.destination.kind === "cloud" ? grant.destination : undefined;
  const connectionAtom = (cloud ? cloudVoiceConnectionAtom : voiceConnectionAtom)(
    grant.destination.environmentId,
  );
  const connection = get(connectionAtom);
  const registry = get.registry;
  return {
    transcriber:
      connection &&
      environmentTranscriber(
        connection,
        () => registry.get(voiceGrantAtom) === grant && registry.get(connectionAtom) === connection,
        cloud,
      ),
  };
});
