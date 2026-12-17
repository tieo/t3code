import {
  agendaScopeLabelsV3,
  type AgendaScopeV3,
  type agendaScopeSegments,
} from "@t3tools/client-runtime/state/agendaV3";
import { useGT, useMessages } from "gt-react";
import {
  ChevronDownIcon,
  FolderIcon,
  GlobeIcon,
  KeyboardIcon,
  MessageSquareIcon,
  MicOffIcon,
  PauseIcon,
  PhoneOffIcon,
  PlayIcon,
  PlayIcon as ReviewIcon,
  WifiOffIcon,
  VolumeXIcon,
} from "lucide-react";
import { Button } from "../ui/button";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { cn } from "~/lib/utils";
import { KIND_ICON } from "./AgendaRows";
import { Tip } from "./Tip";
import type { AgendaCall } from "./agendaStore";

const LEVEL_BARS = ["b0", "b1", "b2", "b3", "b4", "b5", "b6", "b7"] as const;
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
export function Orb({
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

export function ReviewPill({ count, onClick }: { count: number; onClick: () => void }) {
  const gt = useGT();
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center">
      <Button size="sm-pill" variant="default" className="pointer-events-auto" onClick={onClick}>
        <ReviewIcon />
        {gt`Review ${{ count }}`}
      </Button>
    </div>
  );
}

/** Shown on the list and in chats only while a call runs; replaces nothing, covers no control. */
export function MiniBar({
  call,
  onReturn,
  onToggle,
}: {
  call: Extract<AgendaCall, { phase: "live" | "failed" }>;
  onReturn: () => void;
  onToggle: () => void;
}) {
  const gt = useGT();
  const live = call.phase === "live";
  return (
    <div
      data-agenda-minibar=""
      className="flex h-18 shrink-0 items-center gap-3 border-t bg-background px-3"
    >
      <Orb
        size="sm"
        dim={!live}
        label={gt`Pause or resume the call`}
        onClick={live ? onToggle : undefined}
      />
      <button
        type="button"
        className="flex min-w-0 flex-1 items-center gap-2 text-left"
        onClick={onReturn}
      >
        <span className="line-clamp-2 min-w-0 flex-1 text-sm">
          {live ? call.subject.slice(0, 80) : call.words}
        </span>
        {live && call.position ? (
          <span className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground tabular-nums">
            <KIND_ICON.decide className="size-3.5" />
            {gt`${{ n: call.position.n }} of ${{ of: call.position.of }}`}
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
  dropped: PhoneOffIcon,
} as const;

/** The call row that replaces the note row while a call runs, or the one control that fixes a failure. */
export function CallRow({
  call,
  levels,
  onType,
  onPause,
  onEnd,
  onFix,
  onPickVoice,
}: {
  call: Extract<AgendaCall, { phase: "live" | "failed" }>;
  /** Eight values from 0 to 1, moving only while sound is heard. */
  levels: readonly number[];
  onType: () => void;
  onPause: () => void;
  onEnd: () => void;
  onFix: () => void;
  onPickVoice: () => void;
}) {
  const gt = useGT();
  const end = (
    <Tip label={gt`End the call`}>
      <Button size="icon" variant="destructive" aria-label={gt`End`} onClick={onEnd}>
        <PhoneOffIcon />
      </Button>
    </Tip>
  );
  if (call.phase === "failed") {
    const Icon = FAILURE_ICON[call.failure];
    return (
      <div
        data-agenda-call={call.failure}
        role="status"
        className="flex min-h-19 items-center gap-3 px-3"
      >
        <Orb size="md" dim label={gt`Conversation`}>
          <Icon className="size-5" />
        </Orb>
        <span className="min-w-0 flex-1 text-sm">{call.words}</span>
        {call.failure === "voice_unavailable" ? (
          <Button size="sm" variant="outline" onClick={onPickVoice}>
            {gt`Pick another voice`}
          </Button>
        ) : null}
        {call.failure === "mic_denied" ? (
          <Button size="sm" variant="default" onClick={onFix}>
            {gt`Allow`}
          </Button>
        ) : (
          <Button
            size="sm"
            variant="default"
            disabled={call.retrying}
            aria-busy={call.retrying}
            onClick={onFix}
          >
            {gt`Retry`}
          </Button>
        )}
        {end}
      </div>
    );
  }
  return (
    <div data-agenda-call="live" className="flex min-h-19 items-center gap-3 px-3">
      <Orb size="lg" ring dim={call.paused} label={gt`Conversation`} />
      <div className="flex h-8 flex-1 items-center justify-center gap-1" aria-hidden>
        {LEVEL_BARS.map((id, index) => (
          <span
            key={id}
            className="w-1 rounded-full bg-success"
            style={{ height: `${Math.max(12, Math.round((levels[index] ?? 0) * 100))}%` }}
          />
        ))}
      </div>
      <Tip label={gt`Type your answer`}>
        <Button size="icon" variant="outline" aria-label={gt`Type`} onClick={onType}>
          <KeyboardIcon />
        </Button>
      </Tip>
      <Button
        size="icon"
        variant="outline"
        aria-label={call.paused ? gt`Resume` : gt`Pause`}
        aria-pressed={call.paused}
        onClick={onPause}
      >
        {call.paused ? <PlayIcon /> : <PauseIcon />}
      </Button>
      {end}
    </div>
  );
}
