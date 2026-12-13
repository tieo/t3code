import { ReadAloudButton } from "../chat/ReadAloudButton";
import { ReadAloudBar } from "../chat/ReadAloudBar";
import { readAloudController } from "~/speech/readAloud";
import { useClientSettings } from "~/hooks/useSettings";
import { useGT } from "gt-react";
import { HeadphonesIcon, PauseIcon, PlayIcon } from "lucide-react";
import { type RefObject, useEffect, useEffectEvent, useRef, useState } from "react";
import { Button } from "../ui/button";

type PlaybackMode = "idle" | "starting" | "playing" | "paused" | "failed";

export function ZenListen({ id, lines }: { id: string; lines: readonly string[] }) {
  const gt = useGT();
  const configured = useClientSettings((settings) => settings.readAloud.provider !== "off");
  const audioId = "zen:" + id;
  const [mode, setMode] = useState<PlaybackMode>("idle");
  const [index, setIndex] = useState(0);
  const [rate, setRate] = useState(1);
  const active = useRef<SpeechSynthesisUtterance | null>(null);
  const synth = window.speechSynthesis;
  function stop() {
    if (!active.current) return;
    active.current = null;
    synth.cancel();
  }
  const stopActive = useEffectEvent(stop);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- release this topic's speech on navigation and stop when an answer is selected
  useEffect(() => {
    const pause = (event: Event) => {
      if (
        event.target instanceof Element &&
        event.target.closest("[data-zen-option], [data-zen-primary]") &&
        (active.current || readAloudController.isReading(audioId))
      ) {
        if (readAloudController.isReading(audioId)) readAloudController.pause();
        stopActive();
        setMode("paused");
      }
    };
    document.addEventListener("click", pause, true);
    return () => {
      if (readAloudController.isReading(audioId)) readAloudController.stop();
      document.removeEventListener("click", pause, true);
      stopActive();
    };
  }, [audioId]);
  if (configured && lines.length)
    return (
      <>
        <ReadAloudButton id={audioId} text={lines.join("\n\n")} />
        <div className="absolute inset-x-0 top-full">
          <ReadAloudBar />
        </div>
      </>
    );
  if (!synth || typeof SpeechSynthesisUtterance === "undefined" || !lines.length) return null;
  function play(i: number, speed = rate) {
    stop();
    playLines(lines, i, speed, synth, active, setIndex, setMode);
  }
  const playing = mode === "starting" || mode === "playing";
  return (
    <div className="flex shrink-0 items-center gap-1">
      <Button
        size="icon-sm"
        variant="ghost-muted"
        data-zen-listen=""
        aria-label={playing ? gt`Pause` : gt`Listen`}
        title={playing ? gt`Pause` : gt`Listen`}
        onClick={() => {
          if (playing) {
            stop();
            setMode("paused");
          } else play(index);
        }}
      >
        {playing ? <PauseIcon /> : mode === "paused" ? <PlayIcon /> : <HeadphonesIcon />}
      </Button>
      {mode !== "idle" ? (
        <div className="absolute inset-x-0 bottom-full z-30 mb-2 mx-auto max-w-xl rounded-xl border bg-popover p-3 shadow-lg">
          <div className="flex items-center justify-between">
            <span role="status">
              {mode === "failed"
                ? gt`Playback unavailable`
                : mode === "starting"
                  ? gt`Loading`
                  : mode === "paused"
                    ? gt`Paused`
                    : gt`Playing`}
            </span>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                const next = rate >= 1.5 ? 1 : rate + 0.25;
                setRate(next);
                if (playing) play(index, next);
              }}
            >
              {rate}×
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                stop();
                setMode("idle");
              }}
            >{gt`Close`}</Button>
          </div>
          <div className="max-h-[25dvh] overflow-y-auto">
            {lines.map((line, i) => (
              <button
                type="button"
                className="block w-full rounded-lg p-2 text-start text-sm wrap-anywhere aria-current:bg-accent"
                key={JSON.stringify([
                  line,
                  lines.slice(0, i).filter((text) => text === line).length,
                ])}
                aria-current={index === i}
                onClick={() => play(i)}
              >
                {line}
              </button>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function playLines(
  lines: readonly string[],
  start: number,
  speed: number,
  synth: SpeechSynthesis,
  active: RefObject<SpeechSynthesisUtterance | null>,
  setIndex: (index: number) => void,
  setMode: (mode: PlaybackMode) => void,
) {
  function advance(i: number) {
    const line = lines[i];
    if (!line) {
      setMode("idle");
      setIndex(0);
      return;
    }
    const speech = new SpeechSynthesisUtterance(line);
    const voices = synth
      .getVoices()
      .filter((v) => v.localService && v.lang.split("-")[0] === navigator.language.split("-")[0]);
    if (!voices.length) {
      setMode("failed");
      return;
    }
    speech.voice = voices[i % Math.min(2, voices.length)]!;
    speech.rate = speed;
    active.current = speech;
    setIndex(i);
    setMode("starting");
    speech.onstart = () => {
      if (active.current === speech) setMode("playing");
    };
    speech.onend = () => {
      if (active.current === speech) {
        active.current = null;
        advance(i + 1);
      }
    };
    speech.onerror = () => {
      if (active.current === speech) {
        active.current = null;
        setMode("failed");
      }
    };
    synth.speak(speech);
  }
  advance(start);
}
