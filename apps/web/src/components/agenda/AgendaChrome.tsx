import type { CallDriver } from "@t3tools/client-runtime/conversation/callDriver";
import type { CallPhase, CallState } from "@t3tools/client-runtime/conversation/callMachine";
import { useGT } from "gt-react";
import { useState, useSyncExternalStore } from "react";
import type { VoiceUnavailable } from "~/speech/useEnvironmentSpeechInput";
import { ComposerSpeechUnavailableButton } from "../chat/ComposerSpeechButton";
import {
  ChevronDownIcon,
  KeyboardIcon,
  MicOffIcon,
  PauseIcon,
  PhoneOffIcon,
  PlayIcon,
  RotateCcwIcon,
  WifiOffIcon,
  VolumeXIcon,
} from "lucide-react";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Menu, MenuTrigger, MenuPopup, MenuRadioGroup, MenuRadioItem } from "../ui/menu";
import { cn } from "~/lib/utils";
import { Tip } from "./Tip";

export function AgendaFilter({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: string | null;
  options: readonly { id: string; title: string; unavailable?: boolean }[];
  onChange: (value: string | null) => void;
}) {
  const selected = options.find((option) => option.id === value);
  const title = selected?.title ?? label;
  return (
    <div className="min-w-0 flex-1">
      <Menu>
        <MenuTrigger
          render={<Button size="sm" variant="outline" className="w-full" title={title} />}
        >
          {selected?.unavailable && <WifiOffIcon />}
          <span className="min-w-0 flex-1 truncate text-left">{title}</span>
          <ChevronDownIcon />
        </MenuTrigger>
        <MenuPopup align="start">
          <MenuRadioGroup value={value ?? ""} onValueChange={(next) => onChange(next || null)}>
            <MenuRadioItem closeOnClick value="">
              {label}
            </MenuRadioItem>
            {options.map((option) => (
              <MenuRadioItem closeOnClick key={option.id} value={option.id}>
                {option.unavailable && <WifiOffIcon />}
                {option.title}
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </MenuPopup>
      </Menu>
    </div>
  );
}

/** The conversation orb; the call's start and its toggle both live here. */
function Orb({
  size,
  dim = false,
  ring = false,
  onClick,
  label,
  children,
}: {
  size: "sm" | "md" | "lg";
  dim?: boolean;
  ring?: boolean;
  onClick?: (() => void) | undefined;
  label: string;
  children?: React.ReactNode;
}) {
  const px = size === "lg" ? "size-16" : size === "md" ? "size-10" : "size-8";
  return (
    <Tip label={label}>
      <button
        type="button"
        data-agenda-orb=""
        aria-label={label}
        disabled={onClick === undefined}
        onClick={onClick}
        className={cn(
          "grid shrink-0 place-items-center rounded-full bg-linear-to-br from-primary via-info to-success text-primary-foreground",
          px,
          dim && "opacity-40 saturate-0",
          ring && "ring-2 ring-primary/40 ring-offset-2 ring-offset-background",
        )}
      >
        {children}
      </button>
    </Tip>
  );
}

const LIVE_PHASES: ReadonlySet<CallPhase> = new Set([
  "starting",
  "listening",
  "hearing",
  "transcribing",
  "thinking",
  "speaking",
  "paused",
  "typing",
  "failed",
]);
export const isCallLive = (state: CallState) => LIVE_PHASES.has(state.phase);

export function useCallState(driver: CallDriver) {
  return useSyncExternalStore(driver.subscribe, driver.getState, driver.getState);
}

/** The idle orb: one tap starts the spoken conversation about every open item. */
export function CallOrb({ driver, disabled }: { driver: CallDriver; disabled: boolean }) {
  const gt = useGT();
  return (
    <Orb
      size="sm"
      label={gt`Talk it through: the assistant reads each open item and takes your spoken answers`}
      onClick={disabled ? undefined : () => void driver.start()}
    />
  );
}

/** Shown on the list and in chats only while a call runs; covers no control. */
export function MiniBar({ driver, onReturn }: { driver: CallDriver; onReturn: () => void }) {
  const gt = useGT();
  const state = useCallState(driver);
  const failed = state.phase === "failed";
  const paused = state.phase === "paused";
  const subject = state.subject;
  return (
    <div
      data-agenda-minibar=""
      className="flex h-18 shrink-0 items-center gap-3 border-t bg-background px-3"
    >
      <Orb
        size="sm"
        dim={failed || paused}
        label={paused ? gt`Resume` : gt`Pause`}
        onClick={failed ? undefined : () => (paused ? void driver.resume() : driver.pause())}
      />
      <button
        type="button"
        className="flex min-w-0 flex-1 items-center gap-2 text-left"
        onClick={onReturn}
      >
        <span className="line-clamp-2 min-w-0 flex-1 text-sm">
          {failed ? (state.failure?.message ?? "") : (subject?.title ?? "").slice(0, 80)}
        </span>
        {subject && subject.total > 0 && !failed ? (
          <span className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground tabular-nums">
            {gt`${{ n: subject.index }} of ${{ of: subject.total }}`}
          </span>
        ) : null}
        <ChevronDownIcon className="size-4 shrink-0" />
      </button>
    </div>
  );
}

const FAILURE_ICON = {
  mic_denied: MicOffIcon,
  unreachable: WifiOffIcon,
  voice_unavailable: VolumeXIcon,
  call_dropped: PhoneOffIcon,
} as const;

/** The call row that replaces the note row while a call runs, or the one control that fixes a failure. */
export function CallRow({
  driver,
  unavailable,
}: {
  driver: CallDriver;
  unavailable?: VoiceUnavailable | null | undefined;
}) {
  const gt = useGT();
  const state = useCallState(driver);
  const [typed, setTyped] = useState("");
  const failed = state.phase === "failed";
  const paused = state.phase === "paused";
  const status = (
    {
      idle: "",
      ended: "",
      starting: gt`Starting…`,
      listening: gt`Listening`,
      hearing: gt`Listening`,
      transcribing: gt`Transcribing`,
      thinking: gt`Thinking`,
      speaking: gt`Speaking`,
      paused: gt`Paused`,
      typing: gt`Type your answer`,
      failed: state.failure?.message ?? "",
    } satisfies Record<CallPhase, string>
  )[state.phase];
  const FailureIcon = state.failure ? FAILURE_ICON[state.failure.kind] : MicOffIcon;
  const subject = state.subject;
  return (
    <div
      role="group"
      aria-label={gt`Conversation`}
      data-agenda-call={state.phase}
      data-agenda-call-failure={state.failure?.kind}
      className="flex min-h-19 shrink-0 items-center gap-2 border-t px-3"
    >
      <Orb
        size={failed ? "md" : "lg"}
        ring={!failed}
        dim={failed || paused}
        label={gt`Conversation`}
      >
        {failed ? <FailureIcon className="size-5" /> : null}
      </Orb>
      <div className="min-w-0 flex-1">
        <p role="status" className="truncate text-sm">
          {status}
        </p>
        {subject && subject.total > 0 && !failed ? (
          <p className="line-clamp-2 text-xs text-muted-foreground">
            {subject.title
              ? gt`Item ${{ index: subject.index }} of ${{ total: subject.total }}: ${{ title: subject.title }}`
              : gt`Item ${{ index: subject.index }} of ${{ total: subject.total }}`}
          </p>
        ) : null}
      </div>
      {state.phase === "typing" ? (
        <form
          className="flex items-center gap-1"
          onSubmit={(event) => {
            event.preventDefault();
            const text = typed;
            setTyped("");
            void driver.typed(text);
          }}
        >
          <Input
            autoFocus
            size="sm"
            value={typed}
            aria-label={gt`Type your answer`}
            onChange={(event) => setTyped(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.stopPropagation();
                setTyped("");
                void driver.typedClosed();
              }
            }}
          />
          <Button type="submit" size="sm" disabled={typed.trim() === ""}>
            {gt`Send`}
          </Button>
        </form>
      ) : failed ? (
        <>
          {state.failure?.kind === "voice_unavailable" ? (
            <Button size="sm" variant="outline" onClick={() => void driver.start()}>
              {gt`Pick another voice`}
            </Button>
          ) : null}
          {state.failure?.kind === "mic_denied" && unavailable ? (
            <ComposerSpeechUnavailableButton unavailable={unavailable} size="compact" />
          ) : null}
          <Button size="sm" variant="secondary" onClick={() => void driver.start()}>
            <RotateCcwIcon />
            {gt`Retry`}
          </Button>
        </>
      ) : (
        <>
          <Tip label={gt`Type your answer`}>
            <Button
              size="icon"
              variant="outline"
              aria-label={gt`Type`}
              onClick={() => driver.type()}
            >
              <KeyboardIcon />
            </Button>
          </Tip>
          <Button
            size="icon"
            variant="outline"
            aria-label={paused ? gt`Resume` : gt`Pause`}
            aria-pressed={paused}
            onClick={() => (paused ? void driver.resume() : driver.pause())}
          >
            {paused ? <PlayIcon /> : <PauseIcon />}
          </Button>
        </>
      )}
      <Tip label={gt`End the call`}>
        <Button
          size="icon"
          variant="destructive"
          aria-label={gt`End call`}
          onClick={() => driver.end()}
        >
          <PhoneOffIcon />
        </Button>
      </Tip>
    </div>
  );
}
