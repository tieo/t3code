import { useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from "react";
import { useGT } from "gt-react";
import {
  HeadphonesIcon,
  PauseIcon,
  PlayIcon,
  SkipBackIcon,
  SkipForwardIcon,
  XIcon,
} from "lucide-react";
import { useClientSettings } from "~/hooks/useSettings";
import { readAloudController } from "~/speech/readAloud";
import { Button } from "../ui/button";

type Direction = -1 | 1;

export function ZenConversation({
  cardKey,
  lines,
  optionCount,
  canStep,
  onStep,
}: {
  readonly cardKey: string;
  readonly lines: readonly string[];
  readonly optionCount: number;
  readonly canStep: boolean;
  readonly onStep: (direction: Direction) => void;
}) {
  const gt = useGT();
  const preferences = useClientSettings((settings) => settings.readAloud);
  const playback = useSyncExternalStore(
    readAloudController.subscribe,
    readAloudController.getSnapshot,
  );
  const [open, setOpen] = useState(false);
  const continueFrom = useRef<string | null>(null);
  const id = `zen-conversation:${cardKey}`;
  const status = playback.id === id ? playback.status : "idle";
  const playing = status === "playing" || status === "loading";
  const text = lines.join("\n\n");
  const available = text !== "" && (preferences.provider !== "off" || "speechSynthesis" in window);

  function play() {
    if (!available || playing) return;
    if (status === "paused") void readAloudController.resume();
    else
      void readAloudController.start(
        id,
        text,
        preferences.provider === "off" ? { ...preferences, provider: "system" } : preferences,
      );
  }
  function step(direction: Direction) {
    if (!canStep) return;
    continueFrom.current = playing ? id : null;
    readAloudController.interrupt(id, "stop");
    onStep(direction);
  }
  const playAfterStep = useEffectEvent(play);
  const mediaStep = useEffectEvent(step);
  const mediaPause = useEffectEvent(() => readAloudController.interrupt(id, "pause"));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the old card owns the speech request until its playback is cancelled
  useEffect(() => {
    if (continueFrom.current !== null && continueFrom.current !== id) {
      continueFrom.current = null;
      playAfterStep();
    }
    return () => readAloudController.interrupt(id, "stop");
  }, [id]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- register media keys only while the Zen player is open
  useEffect(() => {
    if (!open || !navigator.mediaSession) return;
    const media = navigator.mediaSession;
    const actions = [
      ["play", () => playAfterStep()],
      ["pause", () => mediaPause()],
      ["previoustrack", () => mediaStep(-1)],
      ["nexttrack", () => mediaStep(1)],
    ] as const;
    const registered: MediaSessionAction[] = [];
    for (const [action, handle] of actions) {
      try {
        media.setActionHandler(action, handle);
        registered.push(action);
      } catch {
        // Browsers expose different subsets of Media Session actions.
      }
    }
    return () => {
      for (const action of registered) media.setActionHandler(action, null);
    };
  }, [open]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- paint only the option whose text the speech engine is reporting
  useEffect(() => {
    if (!open) return;
    const offsets = lines.map(
      (_, index) => lines.slice(0, index).join("\n\n").length + (index ? 2 : 0),
    );
    let marked: Element | null = null;
    const update = () => {
      const highlight = readAloudController.getHighlight();
      const offset = highlight?.id === id ? highlight.word.start : -1;
      const option = offsets.slice(-optionCount).findLastIndex((start) => offset >= start);
      const next =
        optionCount > 0 && option >= 0
          ? document.querySelector(`[data-zen-current] [data-zen-option="${option}"]`)
          : null;
      if (next === marked) return;
      marked?.removeAttribute("data-zen-speaking");
      marked = next;
      marked?.setAttribute("data-zen-speaking", "");
    };
    const pauseOnAnswer = (event: Event) => {
      if (
        event.target instanceof Element &&
        event.target.closest("[data-zen-option], [data-zen-primary]")
      ) {
        readAloudController.interrupt(id, "pause");
      }
    };
    const unsubscribe = readAloudController.subscribeHighlight(update);
    document.addEventListener("click", pauseOnAnswer, true);
    return () => {
      unsubscribe();
      marked?.removeAttribute("data-zen-speaking");
      document.removeEventListener("click", pauseOnAnswer, true);
    };
  }, [id, lines, open, optionCount]);

  if (!open)
    return available ? (
      <Button
        size="icon-sm"
        variant="ghost-muted"
        aria-label={gt`Conversation mode`}
        onClick={() => {
          setOpen(true);
          play();
        }}
      >
        <HeadphonesIcon />
      </Button>
    ) : null;

  return (
    <div
      role="toolbar"
      aria-label={gt`Conversation mode`}
      className="flex w-full items-center justify-center gap-2"
    >
      <Button
        size="icon-sm"
        variant="ghost-muted"
        aria-label={gt`Previous`}
        onClick={() => step(-1)}
        disabled={!canStep}
      >
        <SkipBackIcon />
      </Button>
      <Button
        size="icon-sm"
        variant="ghost-muted"
        aria-label={playing ? gt`Pause` : gt`Play`}
        onClick={playing ? () => readAloudController.interrupt(id, "pause") : play}
        disabled={!available}
      >
        {playing ? <PauseIcon /> : <PlayIcon />}
      </Button>
      <Button
        size="icon-sm"
        variant="ghost-muted"
        aria-label={gt`Next`}
        onClick={() => step(1)}
        disabled={!canStep}
      >
        <SkipForwardIcon />
      </Button>
      <Button
        size="icon-sm"
        variant="ghost-muted"
        aria-label={gt`Close`}
        onClick={() => {
          continueFrom.current = null;
          readAloudController.interrupt(id, "stop");
          setOpen(false);
        }}
      >
        <XIcon />
      </Button>
      {status === "error" ? (
        <span role="status">{playback.error ?? gt`Playback unavailable`}</span>
      ) : null}
    </div>
  );
}
