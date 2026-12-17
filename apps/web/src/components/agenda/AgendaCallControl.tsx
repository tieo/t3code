import type { CallPhase } from "@t3tools/client-runtime/conversation/callMachine";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  KeyboardIcon,
  MicOffIcon,
  PauseIcon,
  PlayIcon,
  RotateCcwIcon,
  PhoneOffIcon,
} from "lucide-react";
import { useState, useSyncExternalStore } from "react";

import type { CallDriver } from "@t3tools/client-runtime/conversation/callDriver";
import type { VoiceUnavailable } from "~/speech/useEnvironmentSpeechInput";
import { useAgendaCall } from "~/speech/useAgendaCall";
import { Button } from "../ui/button";
import { ComposerSpeechUnavailableButton } from "../chat/ComposerSpeechButton";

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

/**
 * The orb that starts a spoken conversation with the assistant about every open Agenda item, and
 * the call row that replaces it while the call runs. The row sits in the flow under the header,
 * so it covers no control.
 */
export function AgendaCallControl({
  environmentId,
}: {
  readonly environmentId: EnvironmentId | null;
}) {
  const { driver, unavailable } = useAgendaCall({ environmentId });
  return (
    <AgendaCallView driver={driver} unavailable={unavailable} disabled={environmentId === null} />
  );
}

/** The orb and call row for a call driver; a client binds any driver, real or fake. */
export function AgendaCallView({
  driver,
  unavailable,
  disabled = false,
}: {
  readonly driver: CallDriver;
  readonly unavailable?: VoiceUnavailable | null;
  readonly disabled?: boolean;
}) {
  const gt = useGT();
  const state = useSyncExternalStore(driver.subscribe, driver.getState, driver.getState);
  const [typed, setTyped] = useState("");
  const live = LIVE_PHASES.has(state.phase);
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

  if (!live) {
    return (
      <Button
        size="icon-sm"
        variant="ghost"
        disabled={disabled}
        aria-label={gt`Talk it through`}
        title={gt`Talk it through`}
        onClick={() => void driver.start()}
      >
        <span className="conversation-orb size-4" data-phase="idle" aria-hidden />
      </Button>
    );
  }

  const failed = state.phase === "failed";
  const paused = state.phase === "paused";
  return (
    <div
      role="group"
      aria-label={gt`Conversation`}
      data-agenda-call={state.phase}
      className="order-last flex w-full min-w-0 basis-full items-center gap-2 rounded-lg border bg-card px-2 py-1.5"
    >
      <span
        className="conversation-orb size-8 shrink-0"
        data-phase={failed ? "paused" : state.phase}
        aria-hidden
      />
      <div className="min-w-0 flex-1">
        <p role="status" className="truncate text-sm">
          {status}
        </p>
        {state.subject && state.subject.total > 0 && !failed ? (
          <p className="line-clamp-2 text-xs text-muted-foreground">
            {state.subject.title
              ? gt`Item ${{ index: state.subject.index }} of ${{ total: state.subject.total }}: ${{ title: state.subject.title }}`
              : gt`Item ${{ index: state.subject.index }} of ${{ total: state.subject.total }}`}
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
          <input
            autoFocus
            value={typed}
            aria-label={gt`Type your answer`}
            className="h-8 min-w-0 rounded-md border bg-background px-2 text-sm"
            onChange={(event) => setTyped(event.target.value)}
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
          {state.failure?.kind === "mic_denied" && unavailable ? (
            <ComposerSpeechUnavailableButton unavailable={unavailable} size="compact" />
          ) : state.failure?.kind === "mic_denied" ? (
            <MicOffIcon className="size-4 text-muted-foreground" aria-hidden />
          ) : null}
          <Button size="sm" variant="secondary" onClick={() => void driver.start()}>
            <RotateCcwIcon />
            {gt`Retry`}
          </Button>
        </>
      ) : (
        <>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={gt`Type`}
            title={gt`Type`}
            onClick={() => driver.type()}
          >
            <KeyboardIcon />
          </Button>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={paused ? gt`Resume` : gt`Pause`}
            title={paused ? gt`Resume` : gt`Pause`}
            onClick={() => (paused ? void driver.resume() : driver.pause())}
          >
            {paused ? <PlayIcon /> : <PauseIcon />}
          </Button>
        </>
      )}
      <Button
        size="icon-sm"
        variant="destructive"
        aria-label={gt`End call`}
        title={gt`End call`}
        onClick={() => driver.end()}
      >
        <PhoneOffIcon />
      </Button>
    </div>
  );
}
