import {
  postProcessEnvironmentTranscript,
  VoiceInputController,
  resolveVoiceInputState,
  voiceInputBlocksSubmission,
  type SpeechModelInstallProgress,
  type VoiceDraftSnapshot,
  type VoiceInputControllerDependencies,
  type VoiceInputFailure,
  type VoiceInputState,
} from "@t3tools/client-runtime/voice-input";
import {
  type AttachmentAddition,
  beginAttachmentAddition,
  endAttachmentAddition,
} from "@t3tools/client-runtime/state/attachments";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentInternalError } from "@t3tools/contracts/environmentHttp";
import { type ClientSettings, DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type {
  CloudSpeechModelId,
  CloudSpeechProvider,
  EnvironmentSpeechStatus,
  SpeechCustomWords,
  SpeechPostProcessingOptions,
  SpeechStreamText,
  SpeechTranscriptionOptions,
} from "@t3tools/contracts/speech";
import { encodeSpeechWav, resolveSpeechVocabulary } from "@t3tools/shared/speech";
import * as Schema from "effect/Schema";
import { useEffect, useSyncExternalStore } from "react";

import { toastManager } from "../components/ui/toast";
import { chooseRecordingMicrophone } from "./browserMicrophones";
import {
  createAppleSpeechVoiceInputPlatform,
  createBrowserVoiceInputPlatform,
} from "./browserVoiceInput";
import { runEnvironmentSpeech } from "./runEnvironmentSpeech";
import {
  forgetRecording,
  keepRecording,
  keptRecordingScope,
  markKeptRecordingAttempt,
  releaseKeptRecording,
  takeKeptRecordings,
} from "./keptRecordings";
import {
  bindAudioGrant,
  readCleanupGrant,
  readRawAudioChoice,
  useRawAudioChoice,
} from "./voiceConsent";
import { getMessages, msg, useMessages } from "gt-react";
import { translatableError } from "@t3tools/client-runtime/errors";

const isEnvironmentInternalError = Schema.is(EnvironmentInternalError);

export const IDLE_VOICE_STATE: VoiceInputState = { phase: "idle", error: null, errorAction: null };

type DraftInput = {
  readonly text: string;
  readonly selection: { readonly start: number; readonly end: number };
};

/** What a recording needs from its editor, read once when it starts. */
export type VoiceRecordingContext = {
  readonly environmentId: EnvironmentId;
  readonly projectName: string | null;
  readonly projectWords: SpeechCustomWords;
  readonly clientSettings: ClientSettings;
  readonly cleanup: boolean;
  readonly cleanupPrepared: PreparedConnection | null;
  /** False when the editor shows no live transcript, so the stream skips partial text. */
  readonly partialText: boolean;
};

export type VoiceInputTarget = {
  readonly attachRecording?:
    | ((wav: Uint8Array<ArrayBuffer>, addition: AttachmentAddition) => Promise<void>)
    | null;
  readonly ownerKey: string;
  readonly echoCancellation?: boolean | undefined;
  /** Names the draft in the indicator shown while its editor is off screen. */
  readonly label: string | null;
  /** A target that can outlive its editor (a thread draft) keeps recording when the owner changes. */
  readonly persistent: boolean;
  readonly open: (() => void) | null;
  readonly waitForDraft?: VoiceInputControllerDependencies["waitForDraft"];
  readonly waitForSubmission?: VoiceInputControllerDependencies["waitForDraft"];
  readonly readDraft: () => DraftInput | null;
  readonly commitDraft: (text: string, selection: DraftInput["selection"]) => void;
  readonly readContext: () => VoiceRecordingContext;
};

export type VoiceInputSessionSnapshot = {
  readonly state: VoiceInputState;
  readonly target: VoiceInputTarget | null;
  /** Wall-clock start of the current recording, so every view shows the same elapsed time. */
  readonly recordingStartedAt: number | null;
  /** The draft already held text when this recording began, so its meter must not cover it. */
  readonly draftHadText: boolean;
  readonly sendPending: boolean;
};

export type VoiceInputSessionActivity = {
  readonly level: number;
  /** Counts levels received, so a meter redraws its scrolling history even when the level repeats. */
  readonly levels: number;
  readonly preview: SpeechStreamText | null;
  /** The environment installing its transcription model for this recording, from its own status. */
  readonly install: SpeechModelInstallProgress | null;
};

type SessionKey = {
  /** Apple Speech and attachment-only sessions don't need an environment. */
  readonly environmentId: string | null;
  readonly grantId: string | null;
  readonly cloudProvider: CloudSpeechProvider | undefined;
  readonly cloudModel: CloudSpeechModelId | undefined;
};

const SILENT_ACTIVITY: VoiceInputSessionActivity = {
  level: 0,
  levels: 0,
  preview: null,
  install: null,
};
/** Waits between automatic transcription retries of a kept recording; the last one repeats. */
const RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 30_000, 60_000];
/** Failures a later attempt can get past (a lost connection, a restarting server). */
function retriesByItself(state: VoiceInputState): boolean {
  return (
    state.errorCode === undefined ||
    state.errorCode === "transcription-failed" ||
    state.errorCode === "start-failed" ||
    state.errorCode === "unavailable" ||
    state.errorCode === "still-transcribing"
  );
}
/** More levels than any meter draws at once, newest last. */
const VOICE_LEVEL_HISTORY = 512;
export const SILENT_LEVEL_HISTORY: Float32Array = new Float32Array(VOICE_LEVEL_HISTORY);

function cleanupContext({ text, selection }: DraftInput): DraftInput {
  const limit = 1_024;
  const start = Math.max(0, Math.min(selection.start, text.length));
  const end = Math.max(start, Math.min(selection.end, text.length));
  const before = text.slice(Math.max(0, start - limit), start);
  const selected = text.slice(start, Math.min(end, start + limit));
  return {
    text: before + selected + text.slice(end, end + limit),
    selection: { start: before.length, end: before.length + selected.length },
  };
}

/**
 * The browser has one microphone, so every editor shares one dictation per destination. The
 * recording belongs to the target that started it, not to whichever editor is mounted now.
 */
export class VoiceInputSession {
  readonly key: SessionKey;
  private readonly controller: VoiceInputController;
  private target: VoiceInputTarget | null = null;
  private pendingSubmission: {
    readonly ownerKey: string;
    readonly submit: (text: string) => void;
    text?: string;
  } | null = null;
  private snapshot: VoiceInputSessionSnapshot = {
    state: IDLE_VOICE_STATE,
    target: null,
    recordingStartedAt: null,
    draftHadText: false,
    sendPending: false,
  };
  private activity = SILENT_ACTIVITY;
  // Kept here, not in a meter, so a meter that remounts (a thread switch) draws the same recording.
  private readonly levelHistory = new Float32Array(VOICE_LEVEL_HISTORY);
  private readonly listeners = new Set<() => void>();
  private readonly activityListeners = new Set<() => void>();
  private readonly levelListeners = new Set<() => void>();
  private disposed = false;
  /** Kept recordings waiting for their draft's editor, oldest first. */
  private parked: Array<{
    readonly uri: string;
    readonly ownerKey: string;
    readonly attempts?: number;
  }> = [];
  /** The last editor seen for each draft, so a kept recording can land in it. */
  private readonly offeredTargets = new Map<string, VoiceInputTarget>();
  private retryTimer: number | null = null;
  /** IndexedDB writes of finished recordings still in flight. */
  private readonly keeping = new Set<Promise<void>>();
  private onKeep: (() => void) | null = null;
  /** The destination's connection; it is replaced on reconnect and null while offline. */
  private prepared: PreparedConnection | null = null;
  private readonly takeKept: () => void;
  private retryAttempt = 0;
  private readonly onOnline = () => this.retryNow();
  readonly hasAudioConsent: () => boolean;
  private onSpeechStatus: ((status: EnvironmentSpeechStatus) => void) | undefined;

  constructor(key: SessionKey) {
    this.key = key;
    const scope = keptRecordingScope({
      environmentId: key.environmentId,
      grantId: key.grantId ?? "",
      cloudProvider: key.cloudProvider,
      cloudModel: key.cloudModel,
    });
    const hasAudioConsent = key.grantId ? bindAudioGrant(key.grantId) : () => false;
    this.hasAudioConsent = hasAudioConsent;
    let recordingPreferences:
      | {
          readonly cleanup: SpeechPostProcessingOptions | null;
          readonly cleanupGrant: string | null;
          readonly cleanupPrepared: PreparedConnection | null;
        }
      | undefined;
    const platformInput = {
      hasAudioConsent,
      getStatusListener: () => this.onSpeechStatus,
      getStreamingEnabled: () =>
        this.target?.readContext().clientSettings.speechStreaming ??
        DEFAULT_CLIENT_SETTINGS.speechStreaming,
      getPartialText: () => this.target?.readContext().partialText ?? true,
      getTranscriptionOptions: (): SpeechTranscriptionOptions => {
        const context = this.target?.readContext();
        if (!context) throw translatableError(msg("Voice input has no draft to record into."));
        const settings = context.clientSettings;
        const cleanupGrant = context.cleanup ? readCleanupGrant() : null;
        const cleanupEnabled = cleanupGrant !== null;
        const cue = cleanupEnabled && context.cleanupPrepared ? settings.speechCorrectionWord : "";
        const { speechCustomWords, speechHints } = resolveSpeechVocabulary({
          personal: settings.speechCustomWords,
          project: context.projectWords,
          hints: [cue, context.projectName ?? ""],
        });
        recordingPreferences = {
          cleanupGrant,
          cleanupPrepared: context.cleanupPrepared,
          cleanup: cleanupEnabled
            ? {
                speechCustomWords,
                speechPostProcessingPrompt: settings.speechPostProcessingPrompt,
                ...(cue.trim() ? { speechCorrectionWord: cue } : {}),
              }
            : null,
        };
        return {
          speechLanguage: settings.speechLanguage,
          speechTranslateToEnglish: settings.speechTranslateToEnglish,
          speechCustomWords,
          ...(speechHints.length > 0 ? { speechHints } : {}),
          speechRemoveFillerWords: settings.speechRemoveFillerWords,
          ...(cue.trim() ? { speechCorrectionWord: cue } : {}),
          speechSilenceFiltering: settings.speechSilenceFiltering,
        };
      },
      getMicrophoneId: chooseRecordingMicrophone,
      needsEchoCancellation: () => this.target?.echoCancellation === true,
      onLevel: (level: number) => {
        this.levelHistory.copyWithin(0, 1);
        this.levelHistory[VOICE_LEVEL_HISTORY - 1] = level;
        for (const listener of this.levelListeners) listener();
        this.publishActivity({ ...this.activity, level, levels: this.activity.levels + 1 });
      },
      onError: (failure: VoiceInputFailure) => {
        if (!this.disposed) void this.controller.interruptRecording(failure);
      },
    };
    const platform = key.environmentId
      ? createBrowserVoiceInputPlatform({
          ...platformInput,
          getPrepared: () => this.prepared,
          cloudProvider: key.cloudProvider,
          cloudModel: key.cloudModel,
          onText: (preview) => {
            if (!this.disposed) this.publishActivity({ ...this.activity, preview });
          },
          onInstallProgress: (install) => {
            if (!this.disposed) this.publishActivity({ ...this.activity, install });
          },
        })
      : createAppleSpeechVoiceInputPlatform(platformInput);
    const postProcess: NonNullable<VoiceInputControllerDependencies["postProcess"]> = (
      transcript,
      options,
    ) => {
      const preferences = recordingPreferences;
      if (
        !preferences?.cleanup ||
        !hasAudioConsent() ||
        preferences.cleanupGrant !== readCleanupGrant() ||
        this.target?.ownerKey !== options.draft.ownerKey
      )
        return null;
      if (!preferences.cleanupPrepared)
        return Promise.reject(
          translatableError(msg("The draft's environment is unavailable for transcript cleanup.")),
        );
      return runEnvironmentSpeech(
        postProcessEnvironmentTranscript(
          preferences.cleanupPrepared,
          transcript,
          cleanupContext(options.draft),
          preferences.cleanup,
          () => hasAudioConsent() && preferences.cleanupGrant === readCleanupGrant(),
        ),
        options,
      ).then((result) => result.text);
    };
    this.controller = new VoiceInputController({
      retryFailedRecording: true,
      recorder: platform.recorder,
      canStart: () => !this.target?.attachRecording || readRawAudioChoice() === true,
      getRecordingHandler: () => {
        if (!this.target?.attachRecording) return null;
        const startedTarget = this.target;
        return async (uri, options) => {
          // The recording has ended: what joins the draft while it is read goes behind it.
          const addition = beginAttachmentAddition();
          try {
            const response = await fetch(uri, { signal: options.signal });
            const samples = new Float32Array(await response.arrayBuffer());
            options.signal.throwIfAborted();
            // An editor that remounted during the read has replaced the target for the same
            // draft; a different draft now showing must not receive this recording, whose
            // own target routes it to the original draft's stored audio.
            const attachTarget =
              this.target?.ownerKey === startedTarget.ownerKey ? this.target : startedTarget;
            const attach = attachTarget?.attachRecording;
            if (!attach) throw translatableError(msg("This draft is no longer available."));
            await attach(encodeSpeechWav(samples), addition);
          } finally {
            endAttachmentAddition(addition);
          }
          const target = this.target;
          if (!target) return;
          const waiting = this.pendingSubmission && target.waitForSubmission?.(options.signal);
          if (waiting) await waiting;
          if (!options.signal.aborted && this.pendingSubmission?.ownerKey === target.ownerKey) {
            const draft = target.readDraft();
            if (draft) this.pendingSubmission.text = draft.text;
          }
        };
      },
      getTranscriber: () => (key.grantId ? platform.transcriber : null),
      requestPermission: async () => ({ granted: true, canAskAgain: true }),
      configureRecording: async () => undefined,
      releaseRecording: async () => platform.cancelRecording(),
      deleteRecording: (uri) => {
        // A closing session keeps what it did not transcribe for the next one.
        if (this.disposed) releaseKeptRecording(uri);
        else forgetRecording(uri);
        platform.deleteRecording(uri);
      },
      keepRecording: (uri, ownerKey) => {
        const write = keepRecording(uri, ownerKey, scope).then(() => markKeptRecordingAttempt(uri));
        this.keeping.add(write);
        void write.finally(() => this.keeping.delete(write));
        this.onKeep?.();
      },
      parkRecording: (uri, ownerKey) => this.parked.push({ uri, ownerKey }),
      postProcess,
      onPostProcessingError: async (error) => {
        const m = await getMessages();
        const added = m(msg("The original transcript was added."));
        const detail = isEnvironmentInternalError(error) ? error.detail : undefined;
        toastManager.add({
          type: "warning",
          title: m(msg("Transcript cleanup failed")),
          description: detail ? `${detail} ${added}` : added,
        });
      },
      waitForDraft: (signal) => {
        const target = this.target;
        const waiting = this.pendingSubmission && target?.waitForSubmission?.(signal);
        if (!waiting) return target?.waitForDraft?.(signal);
        return waiting.then(() =>
          signal.aborted ? undefined : this.target?.waitForDraft?.(signal),
        );
      },
      readDraft: (): VoiceDraftSnapshot | null => {
        const target = this.target;
        const draft = target?.readDraft();
        return target && draft ? { ownerKey: target.ownerKey, ...draft } : null;
      },
      commitDraft: (text, selection) => {
        const ownerKey = this.target?.ownerKey ?? null;
        this.target?.commitDraft(text, selection);
        if (ownerKey !== null && this.pendingSubmission?.ownerKey === ownerKey) {
          this.pendingSubmission.text = text;
        }
      },
      onStateChange: (state) => {
        if (this.disposed) return;
        const recordingStartedAt =
          state.phase !== "recording" ? null : (this.snapshot.recordingStartedAt ?? Date.now());
        this.publish({
          ...this.snapshot,
          state,
          recordingStartedAt,
          sendPending: voiceInputBlocksSubmission(state) && this.pendingSubmission !== null,
        });
        if (this.target?.attachRecording) {
          for (const listener of registryListeners) listener();
        }
        if (state.phase !== "recording" && state.phase !== "transcribing")
          this.publishActivity(SILENT_ACTIVITY);
        if (state.phase === "error") {
          this.pendingSubmission = null;
          if (this.controller.hasRetainedRecording && retriesByItself(state)) this.scheduleRetry();
          return;
        }
        if (state.phase === "idle") {
          this.retryAttempt = 0;
          queueMicrotask(() => this.resumeParked());
        }
        if (state.phase === "idle" && this.pendingSubmission !== null) {
          const pending = this.pendingSubmission;
          this.pendingSubmission = null;
          if (pending.text !== undefined) pending.submit(pending.text);
        }
      },
    });
    window.addEventListener("online", this.onOnline);
    this.takeKept = () =>
      void takeKeptRecordings(scope).then((kept) => {
        if (this.disposed) {
          for (const { uri } of kept) {
            releaseKeptRecording(uri);
            URL.revokeObjectURL(uri);
          }
          // Taken while closing (a remount replaced this session): the live ones take them now.
          if (kept.length > 0) for (const take of keptElsewhere) take();
          return;
        }
        this.parked.push(...kept);
        this.resumeParked();
      });
    keptElsewhere.add(this.takeKept);
    this.takeKept();
  }

  /**
   * An editor showing `target`'s draft is mounted; a recording kept for that draft is
   * transcribed into it now.
   */
  offerTarget(target: VoiceInputTarget): () => void {
    if (this.disposed) return () => {};
    this.offeredTargets.set(target.ownerKey, target);
    const state = this.controller.currentState;
    if (state.phase === "error" && this.controller.retainedOwnerKey === target.ownerKey) {
      this.target = target;
      this.publish({ ...this.snapshot, target });
      if (!retriesByItself(state)) void this.controller.start();
    } else {
      this.resumeParked();
    }
    return () => {
      if (this.offeredTargets.get(target.ownerKey) === target)
        this.offeredTargets.delete(target.ownerKey);
    };
  }

  private resumeParked(): void {
    if (this.disposed) return;
    const phase = this.controller.currentState.phase;
    if ((phase !== "idle" && phase !== "error") || this.controller.hasRetainedRecording) return;
    const index = this.parked.findIndex(({ ownerKey }) => this.offeredTargets.has(ownerKey));
    if (index < 0) return;
    const [next] = this.parked.splice(index, 1);
    const target = this.offeredTargets.get(next!.ownerKey)!;
    if (
      !this.controller.restoreRecording(next!.uri, next!.ownerKey, {
        failed: (next!.attempts ?? 0) >= 1,
      })
    ) {
      this.parked.unshift(next!);
      return;
    }
    this.target = target;
    this.publish({ ...this.snapshot, target });
    if ((next!.attempts ?? 0) < 1) {
      void this.controller.start();
    }
  }

  private scheduleRetry(): void {
    if (this.retryTimer !== null || this.disposed) return;
    if (this.retryAttempt >= RETRY_DELAYS_MS.length) return;
    const delay = RETRY_DELAYS_MS[this.retryAttempt]!;
    this.retryAttempt += 1;
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = null;
      this.retryNow();
    }, delay);
  }

  private retryNow(): void {
    if (this.retryTimer !== null) {
      window.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (
      this.disposed ||
      this.controller.currentState.phase !== "error" ||
      !this.controller.hasRetainedRecording ||
      !this.target
    )
      return;
    void this.controller.start();
  }

  get state(): VoiceInputState {
    return this.controller.currentState;
  }

  get ownerKey(): string | null {
    return this.target?.ownerKey ?? null;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getSnapshot = (): VoiceInputSessionSnapshot => this.snapshot;

  readonly subscribeActivity = (listener: () => void): (() => void) => {
    this.activityListeners.add(listener);
    return () => this.activityListeners.delete(listener);
  };

  /** Notifies as each level joins the history, so a meter can draw it without a React render. */
  readonly subscribeLevel = (listener: () => void): (() => void) => {
    this.levelListeners.add(listener);
    return () => this.levelListeners.delete(listener);
  };

  readonly getActivity = (): VoiceInputSessionActivity => this.activity;

  /** The recording's levels so far, mutated in place as each one arrives. */
  readonly getLevelHistory = (): Float32Array => this.levelHistory;

  /** Starts recording into `target`, or does nothing while another draft holds the microphone. */
  start(
    target: VoiceInputTarget,
    onSpeechStatus?: (status: EnvironmentSpeechStatus) => void,
  ): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const busyElsewhere =
      voiceInputBlocksSubmission(this.controller.currentState) &&
      this.target?.ownerKey !== target.ownerKey;
    if (busyElsewhere) return Promise.resolve();
    this.pendingSubmission = null;
    this.target = target;
    this.onSpeechStatus = onSpeechStatus;
    this.levelHistory.fill(0);
    for (const listener of this.levelListeners) listener();
    this.publishActivity(SILENT_ACTIVITY);
    const draftHadText = (target.readDraft()?.text.trim().length ?? 0) > 0;
    this.publish({ ...this.snapshot, target, draftHadText });
    return this.controller.start();
  }

  /** A newly mounted editor for the recording's draft replaces the target that started it. */
  adopt(target: VoiceInputTarget): void {
    if (this.disposed || this.target?.ownerKey !== target.ownerKey) return;
    this.target = target;
    this.publish({ ...this.snapshot, target });
  }

  /** Only a successful transcript or recording attachment releases the queued send. */
  queueSubmission(ownerKey: string, submit: (text: string) => void): boolean {
    if (
      this.disposed ||
      this.target?.ownerKey !== ownerKey ||
      !voiceInputBlocksSubmission(this.controller.currentState)
    ) {
      return false;
    }
    this.pendingSubmission = { ownerKey, submit };
    this.publish({ ...this.snapshot, sendPending: true });
    if (this.controller.currentState.phase === "recording") {
      void this.controller.stop();
    }
    return true;
  }

  stop(): Promise<void> {
    return this.controller.stop();
  }

  cancel(): void {
    this.pendingSubmission = null;
    this.clearRetry();
    this.controller.cancel();
  }

  private clearRetry(): void {
    if (this.retryTimer !== null) window.clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.retryAttempt = 0;
  }

  skipPostProcessing(): void {
    this.controller.skipPostProcessing();
  }

  /**
   * The editor for `ownerKey` went away or shows another draft. A persistent target whose stored
   * draft still exists keeps going; any other recording ends and is transcribed, and words its
   * editor cannot take are kept until that draft's editor is back.
   */
  ownerChanged(ownerKey: string): void {
    if (this.target?.ownerKey !== ownerKey) return;
    if (this.target.persistent && this.target.readDraft() !== null) return;
    this.pendingSubmission = null;
    const phase = this.controller.currentState.phase;
    if (phase === "recording") void this.controller.stop();
    else if (phase !== "transcribing" && phase !== "post-processing")
      this.controller.ownerChanged();
  }

  /**
   * The editor stopped taking input (its environment went offline, a turn locked it). A running
   * recording keeps going, since Stop stays usable; its words wait until the editor takes input.
   */
  editorDisabled(ownerKey: string): void {
    if (this.target?.ownerKey !== ownerKey) return;
    if (this.controller.currentState.phase === "preparing") this.cancel();
  }

  /** The destination reconnected or went offline; a recording waiting for it is retried now. */
  setPrepared(prepared: PreparedConnection | null): void {
    if (prepared === this.prepared) return;
    this.prepared = prepared;
    if (prepared && !this.disposed) {
      this.retryAttempt = 0;
      this.retryNow();
    }
  }

  /**
   * Ends a running recording and waits until its audio is stored, so a session that goes away
   * mid recording (its destination went offline) leaves the words for the next session.
   */
  async drain(): Promise<void> {
    if (this.controller.currentState.phase === "recording") {
      const kept = new Promise<void>((resolve) => (this.onKeep = resolve));
      await Promise.race([this.controller.stop(), kept]);
      this.onKeep = null;
    }
    await Promise.all(this.keeping);
  }

  dispose(): void {
    this.disposed = true;
    keptElsewhere.delete(this.takeKept);
    this.pendingSubmission = null;
    this.clearRetry();
    window.removeEventListener("online", this.onOnline);
    // Kept recordings stay in IndexedDB for the next session of this destination.
    for (const { uri } of this.parked) {
      releaseKeptRecording(uri);
      URL.revokeObjectURL(uri);
    }
    this.parked = [];
    this.controller.dispose();
    this.listeners.clear();
    this.activityListeners.clear();
  }

  private publish(snapshot: VoiceInputSessionSnapshot): void {
    this.snapshot = snapshot;
    for (const listener of this.listeners) listener();
  }

  private publishActivity(activity: VoiceInputSessionActivity): void {
    if (
      activity.level === this.activity.level &&
      activity.levels === this.activity.levels &&
      activity.preview === this.activity.preview &&
      activity.install === this.activity.install
    )
      return;
    this.activity = activity;
    for (const listener of this.activityListeners) listener();
  }
}

const sessions = new Map<VoiceInputSession, number>();
/** Sessions taking kept recordings that a session going away stored after they started. */
const keptElsewhere = new Set<() => void>();
const registryListeners = new Set<() => void>();

export function hasActiveVoiceInput(ownerKey: string): boolean {
  for (const session of sessions.keys()) {
    if (session.ownerKey === ownerKey && voiceInputBlocksSubmission(session.state)) return true;
  }
  return false;
}

export function hasActiveVoiceInputMatching(predicate: (ownerKey: string) => boolean): boolean {
  for (const session of sessions.keys()) {
    if (
      session.ownerKey !== null &&
      voiceInputBlocksSubmission(session.state) &&
      predicate(session.ownerKey)
    ) {
      return true;
    }
  }
  return false;
}

function sameKey(session: VoiceInputSession, key: SessionKey): boolean {
  return (
    session.key.environmentId === key.environmentId &&
    session.key.grantId === key.grantId &&
    session.key.cloudProvider === key.cloudProvider &&
    session.key.cloudModel === key.cloudModel
  );
}

function findSession(key: SessionKey): VoiceInputSession | null {
  for (const session of sessions.keys()) if (sameKey(session, key)) return session;
  return null;
}

/** Every holder of a destination shares one session; the last release disposes it. */
function retainVoiceInputSession(key: SessionKey): () => void {
  // The connection arrives through `setPrepared`, since a reconnect replaces it.
  const session = findSession(key) ?? new VoiceInputSession(key);
  sessions.set(session, (sessions.get(session) ?? 0) + 1);
  for (const listener of registryListeners) listener();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const count = (sessions.get(session) ?? 1) - 1;
    if (count > 0) {
      sessions.set(session, count);
      return;
    }
    sessions.delete(session);
    for (const listener of registryListeners) listener();
    // What the session leaves stored goes to the sessions alive now, such as its replacement
    // after a reconnect, which started before this one let go of it.
    const handOver = () => {
      session.dispose();
      for (const take of keptElsewhere) take();
    };
    // Audio is only ever sent while its grant allows it; a revoked one ends the recording.
    if (!voiceInputBlocksSubmission(session.state) || !session.hasAudioConsent()) {
      handOver();
      return;
    }
    void session.drain().finally(handOver);
  };
}

function subscribeRegistry(listener: () => void): () => void {
  registryListeners.add(listener);
  return () => registryListeners.delete(listener);
}

// A raw recording and its error belong to the draft until it finishes or is dismissed.
function activeRecording() {
  for (const session of sessions.keys()) {
    if (session.getSnapshot().target?.attachRecording && session.state.phase !== "idle")
      return session;
  }
  return null;
}

export function cancelRawRecordingMatching(matches: (ownerKey: string) => boolean): void {
  const recording = activeRecording();
  if (recording?.ownerKey && matches(recording.ownerKey)) recording.cancel();
}

export function useRetainedVoiceInputSession(input: {
  readonly prepared: PreparedConnection | null;
  /** The destination's environment, known while it is offline too. */
  readonly environmentId?: string | null | undefined;
  readonly grantId: string | null;
  readonly onDevice?: boolean | undefined;
  readonly cloudProvider?: CloudSpeechProvider | undefined;
  readonly cloudModel?: CloudSpeechModelId | undefined;
}) {
  const [rawAudio] = useRawAudioChoice();
  const recording = useSyncExternalStore(subscribeRegistry, activeRecording);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retain raw capture independently of changes to the transcription destination
  useEffect(() => (recording ? retainVoiceInputSession(recording.key) : undefined), [recording]);
  const { cloudProvider, cloudModel } = input;
  const prepared = input.onDevice ? null : input.prepared;
  // Keyed by environment, not connection: a reconnect or an offline spell keeps the recording.
  const environmentId = input.onDevice
    ? null
    : (prepared?.environmentId ?? input.environmentId ?? null);
  const grantId = input.onDevice || environmentId !== null ? input.grantId : null;
  const ready = grantId !== null || rawAudio === true;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retains the shared recording session for this destination while mounted
  useEffect(() => {
    if (!ready || typeof navigator === "undefined") return;
    return retainVoiceInputSession({ environmentId, grantId, cloudProvider, cloudModel });
  }, [ready, environmentId, grantId, cloudProvider, cloudModel]);
  const destinationSession = useSyncExternalStore(subscribeRegistry, () =>
    ready ? findSession({ environmentId, grantId, cloudProvider, cloudModel }) : null,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands the session the destination's current connection, which a reconnect replaces
  useEffect(() => {
    destinationSession?.setPrepared(prepared);
  }, [destinationSession, prepared]);
  return { session: recording ?? destinationSession, destinationSession };
}

const IDLE_SNAPSHOT: VoiceInputSessionSnapshot = {
  state: IDLE_VOICE_STATE,
  target: null,
  recordingStartedAt: null,
  draftHadText: false,
  sendPending: false,
};
const noSubscription = () => () => {};

export function useVoiceInputSessionSnapshot(
  session: VoiceInputSession | null,
): VoiceInputSessionSnapshot {
  const m = useMessages();
  const snapshot = useSyncExternalStore(
    session?.subscribe ?? noSubscription,
    session ? session.getSnapshot : () => IDLE_SNAPSHOT,
  );
  const state = resolveVoiceInputState(snapshot.state, m);
  return state === snapshot.state ? snapshot : { ...snapshot, state };
}

export function useVoiceInputSessionActivity<T>(
  session: VoiceInputSession | null,
  ownerKey: string | null,
  select: (activity: VoiceInputSessionActivity) => T,
): T {
  // Activity changes many times a second, so only the owning editor reads it, and only the part
  // it shows: a reader of the live text does not re-render for each level.
  const owns = useSyncExternalStore(
    session?.subscribe ?? noSubscription,
    () => session !== null && ownerKey !== null && session.ownerKey === ownerKey,
  );
  return useSyncExternalStore(owns && session ? session.subscribeActivity : noSubscription, () =>
    select(owns && session ? session.getActivity() : SILENT_ACTIVITY),
  );
}

// Editors register the owner they show, so the indicator appears only while its draft is off screen.
const presentedOwners = new Map<string, number>();
const presentationListeners = new Set<() => void>();

export function presentVoiceOwner(ownerKey: string): () => void {
  presentedOwners.set(ownerKey, (presentedOwners.get(ownerKey) ?? 0) + 1);
  for (const listener of presentationListeners) listener();
  return () => {
    const count = (presentedOwners.get(ownerKey) ?? 1) - 1;
    if (count > 0) presentedOwners.set(ownerKey, count);
    else presentedOwners.delete(ownerKey);
    for (const listener of presentationListeners) listener();
  };
}

function subscribePresentation(listener: () => void): () => void {
  presentationListeners.add(listener);
  return () => presentationListeners.delete(listener);
}

export function useVoiceOwnerPresented(ownerKey: string | null): boolean {
  return useSyncExternalStore(
    subscribePresentation,
    () => ownerKey !== null && presentedOwners.has(ownerKey),
  );
}

export function backgroundVoiceInput() {
  for (const session of sessions.keys()) {
    if (
      session.ownerKey !== null &&
      !presentedOwners.has(session.ownerKey) &&
      voiceInputBlocksSubmission(session.state)
    )
      return session;
  }
  return null;
}

export function hasPresentedActiveVoiceInput(): boolean {
  for (const session of sessions.keys()) {
    if (
      session.ownerKey !== null &&
      presentedOwners.has(session.ownerKey) &&
      voiceInputBlocksSubmission(session.state)
    ) {
      return true;
    }
  }
  return false;
}
