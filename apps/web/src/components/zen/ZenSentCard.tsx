import { useGT, useMessages } from "gt-react";
import { CheckIcon, CornerDownLeftIcon, LoaderCircleIcon } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import { formatDayAwareTimestamp } from "~/timestampFormat";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { Button } from "../ui/button";
import type { ProjectFaviconProject } from "../ProjectFavicon";
import { ZenCardHeader } from "./ZenCardParts";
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

  const card = (
    <article className="flex flex-col gap-4" data-zen-sent="">
      <ZenCardHeader
        project={project}
        topic={thread?.title ?? gt`Thread`}
        since={sent.item.since}
        onOpenProject={onOpenProject}
        onOpenThread={onOpenThread}
        more={null}
      />
      <p className="m-0 flex items-center gap-2 text-sm text-muted-foreground">
        <CheckIcon className="size-4" aria-hidden />
        <span>{gt`Sent ${{ time: when }}`}</span>
      </p>
      <ul className="m-0 flex list-none flex-col gap-3 p-0">
        {sent.lines.map((line) => (
          <li key={`${line.question}:${line.answer}`} className="flex flex-col gap-0.5">
            {line.question === null ? null : (
              <span className="text-sm text-muted-foreground">{line.question}</span>
            )}
            <span className="flex items-start gap-2 text-base text-foreground wrap-anywhere">
              <CheckIcon className="mt-1 size-4 shrink-0" aria-hidden />
              <span className="whitespace-pre-wrap">{line.answer}</span>
              <span className="ms-auto shrink-0 text-xs text-muted-foreground tabular-nums">
                {gt`sent ${{ time: when }}`}
              </span>
            </span>
          </li>
        ))}
      </ul>
      {state === "failed" ? (
        <p role="alert" className="m-0 text-sm text-destructive">
          {gt`The correction was not sent`}
        </p>
      ) : null}
    </article>
  );

  const dock = (
    <div
      data-zen-dock=""
      className="flex w-full flex-wrap items-end gap-1.5 rounded-2xl border border-border/70 bg-popover py-1.5 ps-4 pe-1.5 shadow-sm"
    >
      {correcting ? (
        <>
          <span className="self-center rounded-md bg-muted px-2 py-0.5 text-xs text-muted-foreground">
            {gt`Correction`}
          </span>
          {/* An editor surface of the dock, not a standalone field, so it is a raw textarea. */}
          <textarea
            ref={field}
            autoFocus
            rows={1}
            value={text}
            aria-label={gt`Correction`}
            className="field-sizing-content max-h-[9lh] min-h-9 min-w-0 flex-1 resize-none bg-transparent py-1.5 text-base leading-normal text-foreground outline-none"
            onChange={(event) => setText(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                setCorrecting(false);
                return;
              }
              if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
              event.preventDefault();
              void submit();
            }}
          />
          <Button
            size="sm"
            disabled={text.trim().length === 0 || state === "sending"}
            title={gt`Send the correction (Enter)`}
            onClick={() => void submit()}
          >
            {state === "sending" ? <LoaderCircleIcon className="animate-spin" /> : null}
            {gt`Send correction`}
          </Button>
        </>
      ) : (
        <>
          <Button size="sm" variant="ghost" onClick={() => setCorrecting(true)}>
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

  return <ZenStage card={card} dock={dock} phone={phone} footer={corner} onSwipe={onSwipe} />;
}
