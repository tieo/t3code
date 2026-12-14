import {
  speechModelInstallFraction,
  type SpeechModelInstallProgress,
  type VoiceInputState,
} from "@t3tools/client-runtime/voice-input";
import { speechModelDownloadPercent } from "@t3tools/shared/speech";
import { msg, useGT, useMessages } from "gt-react";
import { CheckIcon, MicIcon, MicOffIcon, XIcon } from "lucide-react";
import { useEffect, useState, type PointerEvent, type ReactElement } from "react";

import type { VoiceUnavailable } from "../../speech/useEnvironmentSpeechInput";
import { VoiceDestinationQuickPick } from "../../speech/VoiceDestinationQuickPick";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { VoiceInputErrorPill } from "./VoiceInputErrorPill";
import { VoiceInputPill, VoiceWaveform } from "./VoiceInputPill";
import { m, type MessageResolver } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

/** The environment installing its transcription model for this recording; null when it is not. */
type DownloadProgress = SpeechModelInstallProgress | null;

const keepFocus = (event: PointerEvent) => event.preventDefault();

/** One short status line per phase; also mirrored into the preview annotation editor. */
export function resolveSpeechPresentation(
  state: VoiceInputState,
  progress: DownloadProgress,
  resolve: MessageResolver = m,
): { status: string | null; active: boolean } {
  switch (state.phase) {
    case "idle":
      return { status: null, active: false };
    case "error":
      return { status: state.error ?? resolve(msg("Voice input failed")), active: false };
    case "preparing":
      return {
        status: progress
          ? resolve(
              msg`Downloading model ${{
                percent: speechModelDownloadPercent(
                  progress.downloaded,
                  Math.max(1, progress.size),
                ),
              }}%`,
            )
          : resolve(msg("Starting…")),
        active: true,
      };
    case "recording":
      return {
        status: resolve(msg({ context: "voice input status" })`Recording`),
        active: true,
      };
    case "transcribing":
      return {
        status: !progress
          ? resolve(msg("Transcribing…"))
          : progress.size > 0
            ? resolve(
                msg`Downloading model ${{
                  percent: speechModelDownloadPercent(progress.downloaded, progress.size),
                }}%`,
              )
            : resolve(msg("Preparing the speech model…")),
        active: true,
      };
    case "post-processing":
      return { status: resolve(msg("Cleaning up…")), active: true };
  }
}

function formatElapsed(seconds: number) {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

const RING_RADIUS = 7;
const RING_LENGTH = 2 * Math.PI * RING_RADIUS;

/** Fills clockwise with the share of the model the environment has installed; spins while unknown. */
function SpeechInstallRing(props: { progress: SpeechModelInstallProgress }) {
  const fraction = speechModelInstallFraction(props.progress);
  if (fraction === null) return <Spinner aria-hidden size="sm" tone="muted" className="shrink-0" />;
  return (
    <svg aria-hidden viewBox="0 0 18 18" className="size-4 shrink-0 -rotate-90">
      <circle cx="9" cy="9" r={RING_RADIUS} fill="none" strokeWidth="2" className="stroke-muted" />
      <circle
        cx="9"
        cy="9"
        r={RING_RADIUS}
        fill="none"
        strokeWidth="2"
        strokeLinecap="round"
        strokeDasharray={RING_LENGTH}
        strokeDashoffset={RING_LENGTH * (1 - fraction)}
        className="stroke-primary"
      />
    </svg>
  );
}

function RecordingStatus(props: {
  install?: SpeechModelInstallProgress | null;
  level: number;
  preparing: boolean;
  recordingStartedAt?: number | null | undefined;
  recordingLimitSeconds?: number | undefined;
}) {
  const { preparing, recordingStartedAt } = props;
  const [elapsedSeconds, setElapsedSeconds] = useState(() =>
    recordingStartedAt ? Math.max(0, Math.floor((Date.now() - recordingStartedAt) / 1_000)) : 0,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns the timer displaying the native recording duration
  useEffect(() => {
    if (preparing) return;
    const startedAt = recordingStartedAt ?? Date.now();
    const timer = window.setInterval(
      () => setElapsedSeconds(Math.floor((Date.now() - startedAt) / 1_000)),
      250,
    );
    return () => window.clearInterval(timer);
  }, [preparing, recordingStartedAt]);

  return (
    <>
      <span
        aria-hidden
        className={cn(
          "size-2 shrink-0 rounded-full",
          preparing ? "bg-muted-foreground/40" : "bg-destructive",
        )}
      />
      <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
        {formatElapsed(preparing ? 0 : elapsedSeconds)}
        {props.recordingLimitSeconds !== undefined
          ? ` / ${formatElapsed(props.recordingLimitSeconds)}`
          : ""}
      </span>
      <div className="me-1.5 flex w-16 min-w-0 shrink grow">
        <VoiceWaveform level={props.level} />
      </div>
      {props.install ? <SpeechInstallRing progress={props.install} /> : null}
    </>
  );
}

function ShortcutTooltip(props: {
  label: string;
  shortcut?: string | null | undefined;
  children: ReactElement;
}) {
  return (
    <SharedTooltipTrigger
      render={props.children}
      label={
        <>
          {props.label}
          {props.shortcut ? ` (${props.shortcut})` : ""}
        </>
      }
    />
  );
}

export function ComposerSpeechButton(props: {
  state: VoiceInputState;
  shortcutLabel?: string | null;
  disabled?: boolean;
  /** Compact matches the `xs` buttons beside text-field editors. */
  size?: "default" | "compact";
  onStart(): void;
}) {
  const gt = useGT();
  if (props.state.phase !== "idle") return null;
  const label = gt`Start voice input`;

  return (
    <ShortcutTooltip label={label} shortcut={props.shortcutLabel}>
      <Button
        type="button"
        size={props.size === "compact" ? "icon-xs" : "icon-sm"}
        variant="ghost"
        aria-label={label}
        disabled={props.disabled}
        onPointerDown={keepFocus}
        onClick={() => {
          if (!props.disabled) props.onStart();
        }}
        className="shrink-0"
      >
        <MicIcon />
      </Button>
    </ShortcutTooltip>
  );
}

/** Why voice input cannot record here, as the popover over the microphone says it. */
function voiceUnavailableReasonText(
  unavailable: VoiceUnavailable,
  resolve: MessageResolver = m,
): string {
  const destination = unavailable.destinationLabel ?? resolve(msg("the chosen environment"));
  switch (unavailable.reason) {
    case "off":
      return resolve(msg("Off"));
    case "connecting":
      return resolve(msg("Connecting…"));
    case "browser":
      return window.isSecureContext
        ? resolve(msg("This browser cannot record voice input."))
        : resolve(msg("Voice input needs a secure address (https or localhost)."));
    case "apple-speech-unavailable":
      return resolve(msg("Apple Speech is not available on this device."));
    case "environment-missing":
      return resolve(msg`${{ destination }} is not connected in this window.`);
    case "environment-offline":
      return resolve(msg`${{ destination }} is offline.`);
    case "environment-unsupported":
      return resolve(msg`${{ destination }} cannot transcribe.`);
    case "no-permission":
      return resolve(msg`This connection may not use voice on ${{ destination }}.`);
    case "busy":
      return resolve(msg("Voice input is recording in another draft."));
  }
}

/**
 * The microphone of a field that cannot record now. It stays where the microphone is and opens
 * the transcription choice over the field, so a draft typed there is never left behind.
 */
export function ComposerSpeechUnavailableButton(props: {
  unavailable: VoiceUnavailable;
  size?: "default" | "compact";
}) {
  const gt = useGT();
  const resolve = useMessages();
  const reason = voiceUnavailableReasonText(props.unavailable, resolve);
  const busy = props.unavailable.reason === "busy";
  const choosable = props.unavailable.reason !== "browser" && !busy;
  const label = choosable ? gt`Choose where to transcribe. ${{ reason }}` : reason;
  const button = (
    <Button
      type="button"
      size={props.size === "compact" ? "icon-xs" : "icon-sm"}
      variant="ghost-muted"
      aria-label={label}
      aria-disabled={busy}
      data-voice-unavailable={props.unavailable.reason}
      onPointerDown={keepFocus}
      className="shrink-0"
    >
      <MicOffIcon />
    </Button>
  );
  if (busy) return <SharedTooltipTrigger label={label} render={button} />;
  return (
    <Popover>
      <PopoverTrigger render={button} />
      <PopoverPopup side="top" align="end" className="w-72">
        <PopoverTitle>{reason}</PopoverTitle>
        {choosable ? <VoiceDestinationQuickPick /> : null}
      </PopoverPopup>
    </Popover>
  );
}

export function ComposerSpeechRecordingPill(props: {
  state: VoiceInputState;
  progress: DownloadProgress;
  finishShortcutLabel?: string | null;
  cancelShortcutLabel?: string | null;
  level: number;
  recordingStartedAt?: number | null | undefined;
  recordingLimitSeconds?: number | undefined;
  /** Compact matches the `xs` buttons beside text-field editors. */
  size?: "default" | "compact";
  onStart(): void;
  disabled?: boolean;
  onStop(): void;
  onCancel(): void;
  onSkipPostProcessing(): void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { phase } = props.state;
  const compact = props.size === "compact";
  if (phase === "error") {
    return (
      <VoiceInputErrorPill
        size={props.size}
        error={props.state.error}
        errorAction={props.state.errorAction}
        errorCode={props.state.errorCode}
        disabled={props.disabled ?? false}
        cancelShortcutLabel={props.cancelShortcutLabel ?? null}
        onRetry={props.onStart}
        onDismiss={props.onCancel}
      />
    );
  }
  const presentation = resolveSpeechPresentation(props.state, props.progress, m);
  if (!presentation.active) return null;
  const recording = phase === "recording";
  const starting = phase === "preparing" && props.progress === null;
  const showRecordingLayout = starting || recording;
  const trailing = showRecordingLayout || phase === "post-processing";

  return (
    <VoiceInputPill size={props.size}>
      <ShortcutTooltip label={gt`Cancel voice input`} shortcut={props.cancelShortcutLabel}>
        <Button
          type="button"
          size={compact ? "icon-xs-pill" : "icon-sm-pill"}
          variant="ghost"
          aria-label={gt`Cancel voice input`}
          onPointerDown={keepFocus}
          onClick={props.onCancel}
          className="shrink-0"
        >
          <XIcon />
        </Button>
      </ShortcutTooltip>
      <div
        className={cn(
          "flex min-w-0 flex-1 items-center gap-2 overflow-hidden",
          !trailing && "pe-2.5",
        )}
        role="status"
        aria-live={recording ? "off" : "polite"}
        aria-label={presentation.status ?? undefined}
      >
        {showRecordingLayout ? (
          <>
            {starting && <span className="sr-only">{presentation.status}</span>}
            <RecordingStatus
              install={props.progress}
              preparing={starting}
              level={starting ? 0 : props.level}
              recordingStartedAt={props.recordingStartedAt}
              recordingLimitSeconds={props.recordingLimitSeconds}
            />
          </>
        ) : (
          <>
            {props.progress ? (
              <SpeechInstallRing progress={props.progress} />
            ) : (
              <Spinner aria-hidden size="sm" tone="muted" className="shrink-0" />
            )}
            <span className="min-w-0 truncate text-sm text-muted-foreground">
              {presentation.status}
            </span>
          </>
        )}
      </div>
      {phase === "post-processing" ? (
        <Button
          type="button"
          size={compact ? "xs-pill" : "sm-pill"}
          variant="ghost"
          onPointerDown={keepFocus}
          onClick={props.onSkipPostProcessing}
          className="shrink-0"
        >
          {gt({ context: "verb, skips cleaning up the transcript" })`Skip`}
        </Button>
      ) : showRecordingLayout ? (
        <ShortcutTooltip label={gt`Finish voice input`} shortcut={props.finishShortcutLabel}>
          <Button
            type="button"
            size={compact ? "icon-xs-pill" : "icon-sm-pill"}
            aria-label={gt`Finish voice input`}
            disabled={starting}
            onPointerDown={keepFocus}
            onClick={props.onStop}
            className="shrink-0"
          >
            {starting ? <Spinner aria-hidden /> : <CheckIcon />}
          </Button>
        </ShortcutTooltip>
      ) : null}
    </VoiceInputPill>
  );
}
