import { useAtomValue } from "@effect/atom-react";
import {
  getEnvironmentSpeechStatus,
  prewarmEnvironmentSpeech,
  VoiceTranscriptionError,
  voiceInputBlocksSubmission,
} from "@t3tools/client-runtime/voice-input";
import type {
  EnvironmentPresentation as BaseEnvironmentPresentation,
  PreparedConnection,
} from "@t3tools/client-runtime/connection";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { CLOUD_SPEECH_LABELS, type EnvironmentSpeechStatus } from "@t3tools/contracts/speech";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { encodeSpeechWav } from "@t3tools/shared/speech";
import { useNavigate } from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import { translatableMessage } from "@t3tools/client-runtime/errors";
import {
  type AttachmentAddition,
  beginAttachmentAddition,
  endAttachmentAddition,
} from "@t3tools/client-runtime/state/attachments";
import { useMessages, msg, useGT } from "gt-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { toastManager } from "../components/ui/toast";

import {
  getClientSettings,
  readEnvironmentSettings,
  useClientSettingsHydrated,
} from "../hooks/useSettings";
import { useIsClientHostEnvironment } from "../state/clientHostEnvironment";
import { usePrimaryEnvironmentId } from "../state/environments";
import { environmentPresentations } from "../state/presentation";
import { useEnvironmentScope, usePreparedConnection } from "../state/session";
import { useAppleSpeechLocales } from "./appleSpeech";
import { runEnvironmentSpeech } from "./runEnvironmentSpeech";
import {
  bindAudioGrant,
  chooseAudioDestination,
  useAudioChoice,
  useRawAudioChoice,
} from "./voiceConsent";
import {
  IDLE_VOICE_STATE,
  presentVoiceOwner,
  useRetainedVoiceInputSession,
  useVoiceInputSessionActivity,
  useVoiceInputSessionSnapshot,
  type VoiceInputSessionActivity,
  type VoiceInputTarget,
} from "./voiceInputSession";
import { reportVoiceUnavailable } from "./reportVoiceUnavailable";
import { hasStoredAudioChoice } from "./voiceConsent";

/** A product name, shown untranslated. */
export const APPLE_SPEECH_LABEL = "Apple Speech";

const NULL_PRESENTATION_ATOM = Atom.make<BaseEnvironmentPresentation | null>(null);

/** Why the composer's microphone cannot record; each one is shown on the button instead of hiding it. */
export type VoiceUnavailableReason =
  | "off"
  | "connecting"
  | "browser"
  | "apple-speech-unavailable"
  | "environment-missing"
  | "environment-offline"
  | "environment-unsupported"
  | "no-permission"
  | "busy";

/** How long a chosen environment must stay unconnected before the microphone says it is offline. */
const UNREACHABLE_SETTLE_MS = 5_000;

/** True once `active` has held for `ms` without a break. */
function useSettledFor(active: boolean, ms: number): boolean {
  // Each stretch of `active` gets its own generation, so a timer from an earlier one never counts.
  const [stretch, setStretch] = useState({ active, generation: 0 });
  let generation = stretch.generation;
  if (stretch.active !== active) {
    generation += 1;
    setStretch({ active, generation });
  }
  const [settledGeneration, setSettledGeneration] = useState<number | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer marks a condition that has lasted, which render cannot know
  useEffect(() => {
    if (!active) return;
    const timer = window.setTimeout(() => setSettledGeneration(generation), ms);
    return () => window.clearTimeout(timer);
  }, [active, ms, generation]);
  return active && settledGeneration === generation;
}

export type VoiceUnavailable = {
  readonly reason: VoiceUnavailableReason;
  /** The chosen transcription destination, when the person picked one. */
  readonly destinationLabel: string | null;
};

// Every mounted editor shares one status probe per destination; starting a recording refreshes it.
const statusProbes = new WeakMap<PreparedConnection, Promise<EnvironmentSpeechStatus>>();
function probeSpeechStatus(prepared: PreparedConnection, refresh = false) {
  const cached = refresh ? undefined : statusProbes.get(prepared);
  if (cached) return cached;
  const probe = runEnvironmentSpeech(getEnvironmentSpeechStatus(prepared));
  statusProbes.set(prepared, probe);
  probe.catch(() => {
    if (statusProbes.get(prepared) === probe) statusProbes.delete(prepared);
  });
  return probe;
}

// A mic press that granted the local destination is dropped if recording cannot start this soon.
const GRANT_RESUME_WINDOW_MS = 5_000;

type DraftInput = {
  readonly text: string;
  readonly selection: { readonly start: number; readonly end: number };
};

export type VoiceInputPersistentDraft = {
  readonly readStoredText: () => string | null;
  readonly commitStoredText: (text: string) => void;
  readonly open: () => void;
};

type HookInput = {
  /** Model support gates starting a recording. The same draft can still finish it after a switch. */
  readonly acceptsAudio?: boolean;
  readonly attachAudio?:
    | ((wav: Uint8Array<ArrayBuffer>, addition: AttachmentAddition) => Promise<void>)
    | undefined;
  /** The draft's own environment. Optional transcript cleanup runs there, never on the audio destination. */
  readonly environmentId: EnvironmentId;
  /** The draft's project: its vocabulary on that environment and its name become recognition hints. */
  readonly projectId?: ProjectId | null | undefined;
  readonly projectName?: string | null | undefined;
  readonly ownerKey: string;
  readonly disabled?: boolean | undefined;
  /**
   * Until a destination is chosen, voice input is offered and its first gesture opens Voice
   * settings. False hides it instead, for editors whose draft would not survive the navigation.
   */
  readonly offerSetup?: boolean | undefined;
  /** False for editors that do not show live text, sparing them its updates and the stream's partial text. */
  readonly readsActivity?: boolean | undefined;
  readonly allowDraftEdits?: boolean;
  /** True for editors that draw the microphone level from this hook; each level re-renders them. */
  readonly readsLevel?: boolean | undefined;
  /** False keeps the transcript off the cleanup provider even when cleanup is on; the model test uses it. */
  readonly cleanup?: boolean | undefined;
  readonly waitForDraft?: VoiceInputTarget["waitForDraft"];
  readonly waitForSubmission?: VoiceInputTarget["waitForSubmission"];
  readonly echoCancellation?: boolean | undefined;
  readonly readDraft: () => DraftInput;
  readonly commitDraft: (
    text: string,
    selection: { readonly start: number; readonly end: number },
  ) => void;
  /** Names the draft in the indicator shown while a recording's editor is off screen. */
  readonly label?: string | null | undefined;
  /** False while the editor stays mounted out of sight, so the indicator still shows. */
  readonly presented?: boolean | undefined;
  /**
   * A draft that is stored outside its editor keeps recording when the editor shows another
   * owner or unmounts; the transcript lands in the stored draft instead.
   */
  readonly persistentDraft?: VoiceInputPersistentDraft | undefined;
};

/**
 * Dictation audio leaves this device only for the environment the person chose, and the
 * recording is abandoned the moment that choice changes or its connection drops. Apple Speech
 * ("device") and `localDefaultEnvironmentId`, the environment on this same machine, keep audio
 * on the device; the latter becomes a grant only on a mic press.
 */
export function useVoiceTranscriptionDestination() {
  const gt = useGT();
  const hydrated = useClientSettingsHydrated();
  const choice = useAudioChoice();
  const grant = choice === "off" ? null : choice;
  const appleSpeechAvailable = useAppleSpeechLocales().length > 0;
  const device = hydrated && grant?.destination.kind === "device";
  const environmentId =
    hydrated && grant && grant.destination.kind !== "device"
      ? grant.destination.environmentId
      : null;
  const environmentPresentationAtom =
    environmentId === null
      ? NULL_PRESENTATION_ATOM
      : environmentPresentations.presentationAtom(environmentId);
  const environmentLabel = useAtomValue(
    environmentPresentationAtom,
    (presentation) => presentation?.entry?.target.label ?? null,
  );
  const clientHost = useIsClientHostEnvironment(environmentId);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const primaryIsClientHost = useIsClientHostEnvironment(primaryEnvironmentId);
  const primaryTranscribes = useAtomValue(
    primaryEnvironmentId === null
      ? NULL_PRESENTATION_ATOM
      : environmentPresentations.presentationAtom(primaryEnvironmentId),
    (presentation) =>
      presentation?.serverConfig?.environment.capabilities.voiceTranscription === true,
  );
  const connection = Option.getOrNull(usePreparedConnection(environmentId));
  const canDictate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const cloud = grant?.destination.kind === "cloud" ? grant.destination : undefined;
  const provider = cloud?.provider;
  const model = cloud?.provider === "openrouter" ? cloud.model : undefined;
  const supported = useAtomValue(
    environmentPresentationAtom,
    (presentation) =>
      presentation?.serverConfig?.environment.capabilities[
        provider ? "cloudVoiceTranscription" : "voiceTranscription"
      ] === true,
  );
  const phase = useAtomValue(
    environmentPresentationAtom,
    (presentation) => presentation?.connection?.phase ?? null,
  );
  // A connection still opening is not unreachable; it counts once it has stayed down a while.
  const unreachable = useSettledFor(
    phase !== null && connection === null && phase !== "unsupported",
    phase === "offline" || phase === "error" ? 0 : UNREACHABLE_SETTLE_MS,
  );
  const capabilitiesKnown = useAtomValue(
    environmentPresentationAtom,
    (presentation) => presentation?.serverConfig != null,
  );
  function blockedReason(): VoiceUnavailableReason | null {
    if (!hydrated) return "connecting";
    if (choice === "off") return "off";
    if (device) return appleSpeechAvailable ? null : "apple-speech-unavailable";
    if (environmentId === null) return null;
    if (phase === null) return "environment-missing";
    if (phase === "unsupported") return "environment-unsupported";
    if (connection === null) return unreachable ? "environment-offline" : "connecting";
    if (!capabilitiesKnown) return "connecting";
    if (!supported) return "environment-unsupported";
    return canDictate ? null : "no-permission";
  }
  return {
    blocked: blockedReason(),
    ...(hydrated && choice === null ? { offerFirstRunSetup: true } : {}),
    ...(hydrated && choice === null && primaryIsClientHost && primaryTranscribes
      ? { localDefaultEnvironmentId: primaryEnvironmentId }
      : {}),
    // The chosen environment runs on this machine.
    ...(clientHost ? { clientHost: true } : {}),
    environmentId,
    ...(device ? { device: true, onDevice: appleSpeechAvailable } : {}),
    ...(provider ? { cloudProvider: provider } : {}),
    ...(model ? { cloudModel: model } : {}),
    grantId: grant?.id ?? null,
    label: device
      ? APPLE_SPEECH_LABEL
      : provider && environmentLabel !== null
        ? gt`${{ provider: CLOUD_SPEECH_LABELS[provider] }} via ${{ environment: environmentLabel }}`
        : environmentLabel,
    prepared: supported && canDictate ? connection : null,
  };
}

const selectPreview = (activity: VoiceInputSessionActivity) => activity.preview;
const selectLevel = (activity: VoiceInputSessionActivity) => activity.level;
const selectInstall = (activity: VoiceInputSessionActivity) => activity.install;

export function useEnvironmentSpeechInput(input: HookInput) {
  const m = useStableCallback(useMessages());
  const navigate = useNavigate();
  const [rawAudioChoice, setRawAudioChoice] = useRawAudioChoice();
  const destination = useVoiceTranscriptionDestination();
  const prepared = destination.prepared;
  const onDevice = destination.onDevice === true;
  const grantId = destination.grantId;
  const cloudProvider = destination.cloudProvider;
  const cloudModel = destination.cloudModel;
  const draftPresentationAtom = environmentPresentations.presentationAtom(input.environmentId);
  const draftTranscribes = useAtomValue(
    draftPresentationAtom,
    (presentation) =>
      presentation?.serverConfig?.environment.capabilities.voiceTranscription === true,
  );
  const draftSupportsCleanup = useAtomValue(draftPresentationAtom, (presentation) => {
    const capabilities = presentation?.serverConfig?.environment.capabilities;
    return (
      capabilities?.voiceTranscription === true || capabilities?.cloudVoiceTranscription === true
    );
  });
  const originatingConnection = Option.getOrNull(usePreparedConnection(input.environmentId));
  const canCleanUp = useEnvironmentScope(input.environmentId, AuthOrchestrationOperateScope);
  const cleanupPrepared = canCleanUp && draftSupportsCleanup ? originatingConnection : null;
  const [status, setStatus] = useState<{
    readonly prepared: PreparedConnection;
    readonly value: EnvironmentSpeechStatus | null;
  } | null>(null);
  const [previousDestination, setPreviousDestination] = useState({ prepared, grantId });
  const [previousOwner, setPreviousOwner] = useState({
    key: input.ownerKey,
    disabled: input.disabled,
  });
  if (previousDestination.prepared !== prepared || previousDestination.grantId !== grantId) {
    setPreviousDestination({ prepared, grantId });
  }
  if (previousOwner.key !== input.ownerKey || previousOwner.disabled !== input.disabled) {
    setPreviousOwner({ key: input.ownerKey, disabled: input.disabled });
  }

  const { session, destinationSession } = useRetainedVoiceInputSession({
    prepared,
    environmentId: destination.environmentId,
    grantId,
    onDevice,
    cloudProvider,
    cloudModel,
  });
  const snapshot = useVoiceInputSessionSnapshot(session);
  const owns = snapshot.target?.ownerKey === input.ownerKey;
  const preview = useVoiceInputSessionActivity(
    input.readsActivity === false ? null : session,
    input.ownerKey,
    selectPreview,
  );
  const level = useVoiceInputSessionActivity(
    input.readsLevel ? session : null,
    input.ownerKey,
    selectLevel,
  );
  const install = useVoiceInputSessionActivity(session, input.ownerKey, selectInstall);
  const state = owns ? snapshot.state : IDLE_VOICE_STATE;
  const retryingDictation =
    state.phase === "error" &&
    state.errorCode === "transcription-failed" &&
    !snapshot.target?.attachRecording;
  const rawAudio = voiceInputBlocksSubmission(state)
    ? Boolean(snapshot.target?.attachRecording)
    : !retryingDictation && rawAudioChoice === true && input.acceptsAudio === true;
  // One microphone: another draft's recording leaves this editor without voice input until it ends.
  const busyElsewhere = !owns && voiceInputBlocksSubmission(snapshot.state);

  const startRequestRef = useRef(0);
  const grantedPressRef = useRef<{ readonly owner: string; readonly settle: () => void } | null>(
    null,
  );
  // Ends a granted press that will not start, so whoever awaits `start()` stops waiting.
  const dropGrantedPress = (owner?: string) => {
    const press = grantedPressRef.current;
    if (!press || (owner !== undefined && press.owner !== owner)) return;
    grantedPressRef.current = null;
    press.settle();
  };
  const latest = {
    input,
    cleanupPrepared,
    session,
    destinationSession,
    rawAudio,
  };
  const latestRef = useRef(latest);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes committed props before an async completion can read them through the session
  useLayoutEffect(() => {
    if (rawAudio && !latestRef.current.rawAudio) startRequestRef.current += 1;
    latestRef.current = latest;
  });
  const mountedRef = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- invalidate setup requests when their transcription destination changes or the editor unmounts
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      startRequestRef.current += 1;
    };
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- release a recording that cannot outlive its editor, even when it belongs to a previous destination
  useEffect(() => () => session?.ownerChanged(latestRef.current.input.ownerKey), [session]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the global indicator this draft is on screen
  useEffect(
    () => (input.presented === false ? undefined : presentVoiceOwner(input.ownerKey)),
    [input.ownerKey, input.presented],
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- probes the chosen environment's speech status once its connection is available
  useEffect(() => {
    if (rawAudio || !prepared || cloudProvider) return;
    let disposed = false;
    void probeSpeechStatus(prepared)
      .then((value) => {
        if (!disposed) setStatus({ prepared, value });
      })
      .catch(() => {
        if (!disposed) setStatus({ prepared, value: null });
      });
    return () => {
      disposed = true;
    };
  }, [prepared, cloudProvider, rawAudio]);
  const currentStatus = !cloudProvider && status?.prepared === prepared ? status.value : null;

  const previousOwnerRef = useRef(input.ownerKey);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ends a recording whose editor changed draft or stopped taking input, keeping its words
  useEffect(() => {
    const previous = previousOwnerRef.current;
    if (previous === input.ownerKey && !input.disabled) return;
    previousOwnerRef.current = input.ownerKey;
    startRequestRef.current += 1;
    if (previous !== input.ownerKey) session?.ownerChanged(previous);
    else session?.editorDisabled(input.ownerKey);
  }, [input.ownerKey, input.disabled, session]);

  const submitAfterDictation = useStableCallback((submit: (text: string) => void) => {
    if (latestRef.current.input.disabled || state.phase === "preparing") return;
    if (!session || !voiceInputBlocksSubmission(state)) {
      submit(latestRef.current.input.readDraft().text);
      return;
    }
    session.queueSubmission(latestRef.current.input.ownerKey, submit);
  });

  const createTarget = useStableCallback((): VoiceInputTarget => {
    const owner = latestRef.current.input.ownerKey;
    const readContext = () => {
      const current = latestRef.current;
      return {
        environmentId: current.input.environmentId,
        projectName: current.input.projectName ?? null,
        projectWords: resolveProjectSettings(
          readEnvironmentSettings(current.input.environmentId),
          current.input.projectId ?? null,
        ).settings.speechProjectCustomWords,
        clientSettings: getClientSettings(),
        cleanup: current.input.cleanup !== false,
        cleanupPrepared: current.cleanupPrepared,
        partialText: current.input.readsActivity !== false,
      };
    };
    // Once this editor shows another draft, its environment and cleanup must not see this one.
    const startContext = readContext();
    const persistent = latestRef.current.input.persistentDraft ?? null;
    // While this editor shows the owner, the live editor is the draft; otherwise the stored one.
    const live = () => mountedRef.current && latestRef.current.input.ownerKey === owner;
    return {
      ownerKey: owner,
      attachRecording: rawAudio
        ? (uri, { signal }) => {
            // The recording has ended: what joins the draft while it is read goes behind it.
            const addition = beginAttachmentAddition();
            const attach = async () => {
              const response = await fetch(uri, { signal });
              const samples = new Float32Array(await response.arrayBuffer());
              signal.throwIfAborted();
              const current = latestRef.current.input;
              if (!live() || current.disabled || !current.attachAudio) {
                throw new VoiceTranscriptionError({
                  code: "unavailable",
                  ...translatableMessage(msg("This draft is no longer available.")),
                });
              }
              await current.attachAudio(encodeSpeechWav(samples), addition);
            };
            return attach().finally(() => endAttachmentAddition(addition));
          }
        : null,
      echoCancellation: latestRef.current.input.echoCancellation,
      label: latestRef.current.input.label ?? null,
      persistent: persistent !== null,
      open: persistent?.open ?? null,
      waitForSubmission: latestRef.current.input.waitForSubmission,
      waitForDraft: (signal) =>
        live() ? latestRef.current.input.waitForDraft?.(signal) : undefined,
      readDraft: () => {
        // A disabled editor takes no words: the transcript is kept until it can.
        if (live())
          return latestRef.current.input.disabled ? null : latestRef.current.input.readDraft();
        const text = persistent?.readStoredText();
        return text == null ? null : { text, selection: { start: text.length, end: text.length } };
      },
      commitDraft: (text, selection) => {
        if (!live()) {
          persistent?.commitStoredText(text);
          return;
        }
        if (latestRef.current.input.disabled) return;
        latestRef.current.input.commitDraft(text, selection);
      },
      readContext: () => (live() ? readContext() : startContext),
    };
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a remounted editor takes over its draft's running recording so a queued Send still sees the transcript
  useEffect(() => {
    if (session?.ownerKey === input.ownerKey && voiceInputBlocksSubmission(session.state))
      session.adopt(createTarget());
  }, [session, input.ownerKey, createTarget]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a recording kept from a lost connection or an earlier page lands in its draft once that draft's editor is mounted
  useEffect(() => {
    // Keyed by the draft: the editor stays mounted when it switches threads.
    if (!session || input.disabled || !input.ownerKey) return;
    return session.offerTarget(createTarget());
  }, [session, input.disabled, input.ownerKey, createTarget]);
  const start = useStableCallback(async () => {
    if (latestRef.current.input.disabled || (session && voiceInputBlocksSubmission(session.state)))
      return;
    if (session !== destinationSession && session?.state.phase === "error") session.cancel();
    if (rawAudio) {
      if (destinationSession) await destinationSession.start(createTarget());
      return;
    }
    if (!grantId) {
      // Nothing chosen yet: this machine's environment, else the host this draft's thread runs
      // on, which is the person's own environment. Settings → Voice keeps every other destination.
      const defaultEnvironmentId =
        destination.localDefaultEnvironmentId ??
        (destination.offerFirstRunSetup &&
        latestRef.current.input.offerSetup !== false &&
        !hasStoredAudioChoice() &&
        canCleanUp &&
        draftTranscribes
          ? input.environmentId
          : null);
      if (defaultEnvironmentId) {
        // This press is the consent. Recording starts once the grant's session exists, and the
        // returned promise waits for it so a held shortcut's release still lands after preparation.
        dropGrantedPress();
        await new Promise<void>((settle) => {
          const press = { owner: latestRef.current.input.ownerKey, settle };
          grantedPressRef.current = press;
          window.setTimeout(() => {
            if (grantedPressRef.current === press) dropGrantedPress();
          }, GRANT_RESUME_WINDOW_MS);
          chooseAudioDestination({ kind: "environment", environmentId: defaultEnvironmentId });
        });
        return;
      }
      if (destination.offerFirstRunSetup && latestRef.current.input.offerSetup !== false)
        await navigate({ to: "/settings/voice", hash: "voice-transcription-destination" });
      return;
    }
    if (!destinationSession) return;
    if (rawAudioChoice === null && input.acceptsAudio) {
      setRawAudioChoice(false);
      toastManager.add({
        type: "info",
        title: m(msg("This model accepts audio. You can turn on raw audio in Voice settings.")),
        timeout: 8000,
        actionProps: {
          children: m(msg("Voice settings")),
          onClick: () => void navigate({ to: "/settings/voice", hash: "voice-raw-audio" }),
        },
      });
    }
    const request = ++startRequestRef.current;
    const owner = latestRef.current.input.ownerKey;
    if (onDevice || cloudProvider) {
      await destinationSession.start(createTarget());
      return;
    }
    if (!prepared) return;
    const stillCurrent = () =>
      request === startRequestRef.current &&
      latestRef.current.destinationSession === destinationSession &&
      latestRef.current.input.ownerKey === owner &&
      !latestRef.current.input.disabled;
    const handleStatus = async (latestStatus: EnvironmentSpeechStatus) => {
      if (!stillCurrent()) return;
      setStatus({ prepared, value: latestStatus });
      if (!latestStatus.supported) {
        destinationSession.cancel();
        toastManager.add({
          type: "error",
          title: m(msg("Voice input is not available")),
          description: latestStatus.reason,
        });
      }
    };

    await destinationSession.start(
      createTarget(),
      (latestStatus) => void handleStatus(latestStatus),
    );
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- continues the mic press that granted this machine as the destination once that grant's session and connection exist
  useEffect(() => {
    const press = grantedPressRef.current;
    if (!press) return;
    const canResume = press.owner === input.ownerKey && !input.disabled && !rawAudio;
    // The status probe decides between recording and the model download, so the press waits for it.
    if (
      canResume &&
      (!grantId || !destinationSession || !prepared || status?.prepared !== prepared)
    )
      return;
    grantedPressRef.current = null;
    if (canResume) void start().finally(press.settle);
    else press.settle();
  }, [
    grantId,
    destinationSession,
    prepared,
    status,
    input.ownerKey,
    input.disabled,
    rawAudio,
    start,
  ]);

  const destinationReady =
    grantId === null
      ? Boolean(destination.localDefaultEnvironmentId) ||
        (Boolean(destination.offerFirstRunSetup) && input.offerSetup !== false)
      : onDevice ||
        (prepared !== null &&
          (cloudProvider !== undefined ||
            (status?.prepared === prepared && status.value?.supported !== false)));
  const browserCanRecord =
    typeof navigator !== "undefined" &&
    Boolean(navigator.mediaDevices?.getUserMedia) &&
    typeof AudioWorkletNode !== "undefined";
  const available = (rawAudio || destinationReady) && !busyElsewhere && browserCanRecord;
  const canStart =
    available ||
    (prepared !== null && status?.prepared !== prepared && !busyElsewhere && browserCanRecord);
  // One reason per field: the destination's own problem first, since Voice settings can fix it.
  const unavailableReason: VoiceUnavailableReason | null =
    available || input.offerSetup === false
      ? null
      : (destination.blocked ??
        (grantId !== null && status?.prepared === prepared && status.value?.supported === false
          ? "environment-unsupported"
          : !browserCanRecord && (grantId !== null || destination.offerFirstRunSetup === true)
            ? "browser"
            : busyElsewhere
              ? "busy"
              : "connecting"));
  const unavailable: VoiceUnavailable | null =
    unavailableReason === null
      ? null
      : { reason: unavailableReason, destinationLabel: destination.label };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reports to the server log why voice input is unavailable, once per change
  useEffect(() => {
    if (unavailableReason === "connecting") return;
    reportVoiceUnavailable(
      unavailableReason === "off" ? null : unavailableReason,
      destination.environmentId,
    );
  }, [unavailableReason, destination.environmentId]);
  return {
    available,
    canStart,
    unavailable,
    status: currentStatus,
    transcriptionEnvironmentId: destination.environmentId,
    transcriptionEnvironmentLabel: destination.label,
    state,
    preview: state.phase === "recording" || state.phase === "transcribing" ? preview : null,
    level,
    install,
    recordingStartedAt: owns ? snapshot.recordingStartedAt : null,
    draftHadText: owns && snapshot.draftHadText,
    preparing: state.phase === "preparing",
    busyElsewhere,
    blocksSubmission: voiceInputBlocksSubmission(state),
    freezesEditor:
      voiceInputBlocksSubmission(state) && (!input.allowDraftEdits || snapshot.sendPending),
    start,
    rawAudio,
    prewarm: useStableCallback(() => {
      if (rawAudio || !grantId || !prepared || cloudProvider || onDevice || state.phase !== "idle")
        return;
      // A cached missing-model status can predate a model selection; the environment decides.
      if (currentStatus?.supported === false) return;
      prewarmEnvironmentSpeech(prepared, runEnvironmentSpeech, bindAudioGrant(grantId));
    }),
    submitAfterDictation,
    stop: useStableCallback(() => (owns && session ? session.stop() : Promise.resolve())),
    /** Controls this draft's recording later, even once the editor shows another draft. */
    bindRecording: useStableCallback(() => {
      const owner = latestRef.current.input.ownerKey;
      // Read late: a first press that grants this machine gets its session a moment after binding.
      const bound = () => {
        dropGrantedPress(owner);
        const current = latestRef.current.session;
        const target = current?.getSnapshot().target;
        return target?.ownerKey === owner && Boolean(target.attachRecording) === rawAudio
          ? current
          : null;
      };
      return {
        getState: () => bound()?.state ?? IDLE_VOICE_STATE,
        stop: () => bound()?.stop() ?? Promise.resolve(),
        cancel: () => bound()?.cancel(),
      };
    }),
    cancel: useStableCallback(() => {
      dropGrantedPress();
      if (!rawAudio) startRequestRef.current += 1;
      if (owns) session?.cancel();
    }),
    skipPostProcessing: useStableCallback(() => {
      if (owns) session?.skipPostProcessing();
    }),
  };
}
