import { useGT, useMessages } from "gt-react";
import { CheckIcon, CornerDownLeftIcon, LoaderCircleIcon } from "lucide-react";
import { useRef, useState, type ReactNode, type RefObject } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import { formatDayAwareTimestamp } from "~/timestampFormat";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { Button } from "../ui/button";
import type { ProjectFaviconProject } from "../ProjectFavicon";
import { ZenCardHeader } from "./ZenCardParts";
import { ZenOption } from "./ZenOption";
import { ZenStage } from "./ZenStage";
import { useZenNow } from "./useZenQueue";
import { useZenSendMessage } from "./useZenSendMessage";
import type { ZenSentCard as ZenSent } from "./zenStore";

/**
 * The card he answered, back in view: his answers as sent with the time they went, never as
 * unsent. A sent answer cannot be undone; Correct it writes a new message.
 */
export function ZenSentCard({
  sent,
  thread,
  project,
  phone,
  onNext,
  onOpenThread,
  onOpenProject,
  corner,
  onSwipe,
}: {
  corner: ReactNode;
  onSwipe: (direction: 1 | -1) => void;
  sent: ZenSent;
  thread: EnvironmentThreadShell | null;
  project: ProjectFaviconProject | null;
  phone: boolean;
  onNext: () => void;
  onOpenThread: () => void;
  onOpenProject: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const now = useZenNow();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const send = useZenSendMessage();
  const [correcting, setCorrecting] = useState(false);
  const [text, setText] = useState("");
  const [state, setState] = useState<"idle" | "sending" | "failed" | "sent">("idle");
  const field = useRef<HTMLTextAreaElement | null>(null);
  const at = sent.at ?? new Date(now).toISOString();
  const when = formatDayAwareTimestamp(at, timestampFormat, Date.parse(now), undefined, m);

  const submit = async () => {
    const value = text.trim();
    if (value.length === 0 || thread === null || state === "sending") return;
    setState("sending");
    const took = await send({
      thread: sent.item.thread,
      newIn: null,
      text: value,
      runtimeMode: thread.runtimeMode,
      interactionMode: thread.interactionMode,
      timing: "after",
    });
    if (took) {
      setText("");
      setCorrecting(false);
    }
    setState(took ? "sent" : "failed");
  };

  const [picked, setPicked] = useState<string | null>(null);
  const card = (
    <article className="flex flex-col gap-4" data-zen-sent="">
      <ZenCardHeader
        project={project}
        since={sent.item.since}
        onOpenProject={onOpenProject}
        onOpenThread={onOpenThread}
        more={null}
      />
      <ZenSentLines
        lines={sent.lines}
        when={when}
        correcting={correcting}
        picked={picked}
        onPick={(label) => {
          setPicked(label);
          setText(label);
        }}
      />
      {state === "failed" ? (
        <p role="alert" className="m-0 text-sm text-destructive">
          {gt`The correction was not sent`}
        </p>
      ) : null}
    </article>
  );

  const dock = (
    <ZenSentDock
      correcting={correcting}
      text={text}
      sending={state === "sending"}
      fieldRef={field}
      onChange={(next) => {
        setText(next);
        setPicked(null);
      }}
      onCorrect={() => setCorrecting(true)}
      onCancel={() => setCorrecting(false)}
      onSubmit={() => void submit()}
      onNext={onNext}
    />
  );

  return <ZenStage card={card} dock={dock} phone={phone} footer={corner} onSwipe={onSwipe} />;
}

/**
 * What he sent, once: the time on top, then each question with the answer marked sent. While he
 * corrects, the options of a question show again, the sent one marked and the others pickable.
 */
export function ZenSentLines({
  lines,
  when,
  correcting,
  picked,
  onPick,
}: {
  lines: ZenSent["lines"];
  when: string;
  correcting: boolean;
  /** The option picked for the correction. */
  picked: string | null;
  onPick: (label: string) => void;
}) {
  const gt = useGT();
  return (
    <>
      <p className="m-0 flex items-center gap-2 text-sm text-muted-foreground">
        <CheckIcon className="size-4" aria-hidden />
        <span>{gt`Sent ${{ time: when }}`}</span>
      </p>
      <ul className="m-0 flex list-none flex-col gap-3 p-0">
        {lines.map((line) => (
          <li key={`${line.question}:${line.answer}`} className="flex flex-col gap-1">
            {line.question === null ? null : (
              <span className="text-sm text-muted-foreground">{line.question}</span>
            )}
            {correcting && line.choices !== undefined && line.choices.length > 0 ? (
              <div className="flex flex-col" data-zen-correct-options="">
                {line.choices.map((choice, index) => {
                  const wasSent = choice === line.answer;
                  return (
                    <ZenOption
                      key={choice}
                      index={index}
                      label={choice}
                      description={wasSent ? gt`Sent` : undefined}
                      recommended={false}
                      certainty={null}
                      multiSelect={false}
                      state={picked === choice || (picked === null && wasSent) ? "chosen" : "idle"}
                      disabled={false}
                      onSelect={() => onPick(choice)}
                    />
                  );
                })}
              </div>
            ) : (
              <span className="flex items-start gap-2 text-base text-foreground wrap-anywhere">
                <CheckIcon className="mt-1 size-4 shrink-0" aria-hidden />
                <span className="whitespace-pre-wrap">{line.answer}</span>
              </span>
            )}
          </li>
        ))}
      </ul>
    </>
  );
}

/** Correct it and Next, or the correction field; the two states are the same height. */
export function ZenSentDock({
  correcting,
  text,
  sending,
  fieldRef,
  onChange,
  onCorrect,
  onCancel,
  onSubmit,
  onNext,
}: {
  correcting: boolean;
  text: string;
  sending: boolean;
  fieldRef?: RefObject<HTMLTextAreaElement | null>;
  onChange: (text: string) => void;
  onCorrect: () => void;
  onCancel: () => void;
  onSubmit: () => void;
  onNext: () => void;
}) {
  const gt = useGT();
  return (
    <div
      data-zen-dock=""
      className="flex min-h-12.5 w-full flex-wrap items-center gap-1.5 rounded-2xl border border-border/70 bg-popover py-1.5 ps-4 pe-1.5 shadow-sm"
    >
      {correcting ? (
        <>
          <span className="rounded-md bg-muted px-2 py-0.5 text-xs text-muted-foreground">
            {gt`Correction`}
          </span>
          {/* An editor surface of the dock, not a standalone field, so it is a raw textarea. */}
          <textarea
            ref={fieldRef}
            autoFocus
            rows={1}
            value={text}
            aria-label={gt`Correction`}
            className="field-sizing-content max-h-[9lh] min-h-9 min-w-0 flex-1 resize-none bg-transparent py-1.5 text-base leading-normal text-foreground outline-none"
            onChange={(event) => onChange(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                onCancel();
                return;
              }
              if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
              event.preventDefault();
              onSubmit();
            }}
          />
          <Button
            size="sm"
            disabled={text.trim().length === 0 || sending}
            title={gt`Send the correction (Enter)`}
            onClick={onSubmit}
          >
            {sending ? <LoaderCircleIcon className="animate-spin" /> : null}
            {gt`Send correction`}
          </Button>
        </>
      ) : (
        <>
          <Button size="sm" variant="ghost" onClick={onCorrect}>
            {gt`Correct it`}
          </Button>
          <span className="flex-1" />
          <Button
            size="sm"
            data-zen-primary=""
            variant="secondary"
            title={gt`Go on to the next card (Enter)`}
            onClick={onNext}
          >
            {gt`Next`}
            <CornerDownLeftIcon />
          </Button>
        </>
      )}
    </div>
  );
}
