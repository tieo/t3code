import type { AgendaHostState } from "@t3tools/client-runtime/state/agenda";
import {
  agendaScopeLabelsV3,
  type AgendaScopeV3,
  type agendaScopeSegments,
} from "@t3tools/client-runtime/state/agenda-v3";
import type { CallDriver } from "@t3tools/client-runtime/conversation/callDriver";
import type { CallPhase, CallState } from "@t3tools/client-runtime/conversation/callMachine";
import { useGT, useMessages } from "gt-react";
import { useEffect, useState, useSyncExternalStore } from "react";
import type { VoiceUnavailable } from "~/speech/useEnvironmentSpeechInput";
import { ComposerSpeechUnavailableButton } from "../chat/ComposerSpeechButton";
import {
  CheckIcon,
  ChevronDownIcon,
  FolderIcon,
  GlobeIcon,
  HourglassIcon,
  KeyboardIcon,
  MessageSquareIcon,
  MicOffIcon,
  PauseIcon,
  PhoneOffIcon,
  PlayIcon,
  PlayIcon as ReviewIcon,
  PlugIcon,
  RotateCcwIcon,
  WifiOffIcon,
  VolumeXIcon,
} from "lucide-react";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { cn } from "~/lib/utils";
import { Tip } from "./Tip";

const SCOPE_ICON = { chat: MessageSquareIcon, project: FolderIcon, all: GlobeIcon } as const;

/** Three equal segments under the label Scope; icon-only where the header has no width, the full label as the name. */
export function ScopeSegments({
  scope,
  segments,
  iconOnly,
  onScope,
}: {
  scope: AgendaScopeV3;
  segments: ReturnType<typeof agendaScopeSegments>;
  iconOnly: boolean;
  onScope: (scope: AgendaScopeV3) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const hover = {
    chat: gt`Show only the items of this chat`,
    project: gt`Show only this project`,
    all: gt`Show every project`,
  };
  return (
    <ToggleGroup
      aria-label={gt`Scope`}
      value={[scope]}
      onValueChange={([next]) => {
        if (next === "chat" || next === "project" || next === "all") onScope(next);
      }}
    >
      {segments.map(({ scope: id, disabled }) => {
        const Icon = SCOPE_ICON[id];
        const label = m(agendaScopeLabelsV3[id]);
        return (
          <Tip key={id} label={disabled ? gt`No chat is open` : hover[id]}>
            <Toggle value={id} disabled={disabled} aria-label={iconOnly ? label : undefined}>
              {iconOnly ? <Icon /> : label}
            </Toggle>
          </Tip>
        );
      })}
    </ToggleGroup>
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

/** Per-host loading strip shown under the header while any host the scope reads has not answered yet. */
export function HostStatusStrip({
  hosts,
  onOpen,
}: {
  hosts: readonly AgendaHostState[];
  onOpen: () => void;
}) {
  const gt = useGT();
  const [tickNow, setTickNow] = useState(() => Date.now());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- updates elapsed seconds once per second while hosts are still loading
  useEffect(() => {
    const timer = setInterval(() => setTickNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <button
      type="button"
      data-agenda-loading=""
      role="status"
      onClick={onOpen}
      className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 border-b bg-muted/40 px-3 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-muted/70"
    >
      {hosts.map((entry) => {
        const seconds = Math.max(0, Math.floor((tickNow - entry.since) / 1000));
        if (entry.status === "answered") {
          return (
            <Tip
              key={entry.environmentId}
              label={gt`${{ host: entry.host }} answered: ${{ count: entry.count }} items`}
            >
              <span
                data-agenda-host-status="answered"
                className="inline-flex items-center gap-1 whitespace-nowrap"
              >
                <CheckIcon className="size-3.5 shrink-0" />
                <span>{entry.host}</span>
                <span className="tabular-nums">{entry.count}</span>
              </span>
            </Tip>
          );
        }
        if (entry.status === "loading") {
          return (
            <Tip
              key={entry.environmentId}
              label={gt`${{ host: entry.host }} is connected, its items are on the way`}
            >
              <span
                data-agenda-host-status="loading"
                className="inline-flex items-center gap-1 whitespace-nowrap text-foreground"
              >
                <HourglassIcon className="size-3.5 shrink-0" />
                <span>{entry.host}</span>
                <span className="tabular-nums">{`${seconds}s`}</span>
              </span>
            </Tip>
          );
        }
        if (entry.status === "connecting") {
          return (
            <Tip key={entry.environmentId} label={gt`Connecting to ${{ host: entry.host }}`}>
              <span
                data-agenda-host-status="connecting"
                className="inline-flex items-center gap-1 whitespace-nowrap text-foreground"
              >
                <PlugIcon className="size-3.5 shrink-0" />
                <span>{entry.host}</span>
                <span className="tabular-nums">{`${seconds}s`}</span>
              </span>
            </Tip>
          );
        }
        return (
          <Tip key={entry.environmentId} label={gt`Unavailable: ${{ host: entry.host }}`}>
            <span
              data-agenda-host-status="unavailable"
              className="inline-flex items-center gap-1 whitespace-nowrap"
            >
              <WifiOffIcon className="size-3.5 shrink-0 text-warning-foreground" />
              <span>{entry.host}</span>
            </span>
          </Tip>
        );
      })}
    </button>
  );
}

export function ReviewPill({ count, onClick }: { count: number; onClick: () => void }) {
  const gt = useGT();
  return (
    <div data-agenda-review="" className="flex shrink-0 justify-center border-b py-1.5">
      <Button size="sm-pill" variant="default" onClick={onClick}>
        <ReviewIcon />
        {gt`Review ${{ count }}`}
      </Button>
    </div>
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
      size="md"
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
