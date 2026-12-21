import {
  answerUndoRemainingMs,
  type AnswerFlowEvent,
  type AnswerFlowState,
} from "@t3tools/client-runtime/state/agenda-answer-flow";
import type { AgendaOptionV3 } from "@t3tools/client-runtime/state/agenda-v3";
import { useGT } from "gt-react";
import {
  CheckIcon,
  CircleIcon,
  PaperclipIcon,
  SendHorizontalIcon,
  Undo2Icon,
  XIcon,
} from "lucide-react";
import { useRef } from "react";
import { TextFieldSpeechControls, useTextFieldSpeech } from "~/speech/useTextFieldSpeech";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import type { RefObject } from "react";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { Toggle, ToggleGroup } from "../ui/toggle-group";

export type DockImage = { readonly id: string; readonly name: string; readonly dataUrl: string };

/** Five cells and the percent, or "certainty unknown" when the source gave none. */
function Recommendation({ option }: { option: AgendaOptionV3 }) {
  const gt = useGT();
  if (!option.recommendation) return null;
  const { percent, cells } = option.recommendation;
  return (
    <span
      data-agenda-recommended=""
      className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"
    >
      <span aria-hidden className="inline-flex gap-px">
        {[0, 1, 2, 3, 4].map((cell) => (
          <span
            key={cell}
            className={cn("h-2 w-1.5 rounded-xs", cell < cells ? "bg-success" : "bg-border")}
          />
        ))}
      </span>
      {percent === null ? gt`certainty unknown` : gt`Recommended ${{ percent }} %`}
    </span>
  );
}

function UndoRing({ remainingMs }: { remainingMs: number }) {
  return (
    <svg viewBox="0 0 24 24" className="size-7 -rotate-90" aria-hidden>
      <circle cx="12" cy="12" r="10" fill="none" className="stroke-border" strokeWidth="2" />
      <circle
        ref={(element) => {
          element?.animate([{ strokeDashoffset: 0 }, { strokeDashoffset: 62.8 }], {
            duration: remainingMs,
            fill: "forwards",
            easing: "linear",
          });
        }}
        cx="12"
        cy="12"
        r="10"
        fill="none"
        className="stroke-primary"
        strokeWidth="2"
        strokeDasharray="62.8"
      />
    </svg>
  );
}

/** What a sent answer shows for its 5 s Undo, then until the assistant reads it. */
export function SentBar({
  flow,
  answerLabel,
  question,
  now,
  onEvent,
}: {
  flow: AnswerFlowState;
  answerLabel: string;
  question: string;
  now: number;
  onEvent: (event: AnswerFlowEvent) => void;
}) {
  const gt = useGT();
  return (
    <div
      data-agenda-sent={flow.phase}
      role="status"
      className="flex items-center gap-3 border-t px-3 py-3"
    >
      <CheckIcon className="size-5 shrink-0 text-success-foreground" />
      <span className="min-w-0 flex-1 text-sm">
        <span className="block truncate font-medium">{answerLabel}</span>
        <span className="block truncate text-xs text-muted-foreground">{question}</span>
      </span>
      {flow.phase === "undoable" ? (
        <Button
          size="sm"
          variant="outline"
          onClick={() => onEvent({ type: "undo", now: Date.now() })}
        >
          <UndoRing remainingMs={answerUndoRemainingMs(flow, now)} />
          <Undo2Icon />
          {gt`Undo`}
        </Button>
      ) : null}
    </div>
  );
}

export type AgendaLater = { deferred: boolean; toggle: () => void };
export function LaterButton({ later }: { later: AgendaLater }) {
  const gt = useGT();
  return (
    <Button size="sm" variant="ghost-muted" onClick={later.toggle}>
      {later.deferred ? gt`Restore` : gt`Later`}
    </Button>
  );
}

export function AgendaDock({
  later,
  dictation,
  options,
  flow,
  mode,
  images,
  onEvent,
  onFiles,
  recommendedId,
}: {
  later?: AgendaLater | undefined;
  options: readonly AgendaOptionV3[];
  flow: AnswerFlowState;
  /** Rows with numbers, or one segmented switch beside a mock stage. */
  mode: "rows" | "switch";
  images: readonly DockImage[];
  onEvent: (event: AnswerFlowEvent) => void;
  onFiles: (files: readonly File[]) => void;
  recommendedId: string | null;
  /** Where dictation goes; absent where there is no microphone to offer. */
  dictation?:
    | { environmentId: EnvironmentId; projectId: ProjectId | null; ownerKey: string }
    | undefined;
}) {
  const gt = useGT();
  const field = useRef<HTMLTextAreaElement>(null);
  const desktop = useMediaQuery("md");
  const editable = flow.phase === "draft" || flow.phase === "failed";
  const ready = flow.pick !== null || flow.note.trim() !== "";
  const send = () => onEvent({ type: "send", now: Date.now() });
  const files = (list: FileList | null) => {
    const picked = [...(list ?? [])];
    if (picked.length > 0 && editable) onFiles(picked);
  };
  return (
    <div
      data-agenda-dock=""
      className="flex max-h-[55%] min-h-0 flex-col gap-2 border-t bg-background p-2"
      onDragOver={(event) => {
        if (desktop && event.dataTransfer.types.includes("Files")) event.preventDefault();
      }}
      onDrop={(event) => {
        if (!desktop || event.dataTransfer.files.length === 0) return;
        event.preventDefault();
        files(event.dataTransfer.files);
      }}
      onKeyDown={(event) => {
        if (
          !desktop ||
          event.target instanceof HTMLTextAreaElement ||
          !editable ||
          (event.key === "Enter" &&
            event.target instanceof Element &&
            event.target.closest("button"))
        )
          return;
        const index = Number(event.key) - 1;
        if (index >= 0 && index < Math.min(6, options.length)) {
          event.preventDefault();
          onEvent({ type: "pick", optionId: options[index]!.id });
        } else if (event.key === "Enter") {
          if (!ready && recommendedId && flow.note.trim() === "") {
            onEvent({ type: "pick", optionId: recommendedId });
          }
          send();
        } else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey) {
          field.current?.focus();
        }
      }}
    >
      {options.length > 0 ? (
        mode === "rows" ? (
          <div
            role="group"
            aria-label={gt`Options`}
            className="flex min-h-0 flex-col overflow-y-auto"
          >
            {options.slice(0, 6).map((option, index) => {
              const picked = flow.pick === option.id;
              return (
                <button
                  key={option.id}
                  type="button"
                  aria-pressed={picked}
                  disabled={!editable}
                  data-agenda-option={option.id}
                  onClick={() => onEvent({ type: "pick", optionId: option.id })}
                  className={cn(
                    "flex shrink-0 min-h-11 items-center gap-3 rounded-lg px-2 py-1.5 text-left",
                    picked ? "bg-accent" : "hover:bg-accent/50",
                  )}
                >
                  {picked ? (
                    <CheckIcon className="size-5 shrink-0 text-success-foreground" />
                  ) : (
                    <CircleIcon className="size-5 shrink-0 text-muted-foreground" />
                  )}
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm [overflow-wrap:anywhere]">{option.label}</span>
                    {option.description ? (
                      <span className="block text-xs text-muted-foreground [overflow-wrap:anywhere]">
                        {option.description}
                      </span>
                    ) : null}
                    <Recommendation option={option} />
                  </span>
                  {desktop ? (
                    <kbd className="text-xs text-muted-foreground tabular-nums">{index + 1}</kbd>
                  ) : null}
                </button>
              );
            })}
          </div>
        ) : (
          <ToggleGroup
            aria-label={gt`Options`}
            value={flow.pick === null ? [] : [flow.pick]}
            className="w-full"
            onValueChange={([next]) => {
              const id = next ?? flow.pick;
              if (id !== null && id !== undefined) onEvent({ type: "pick", optionId: id });
            }}
          >
            {options.slice(0, 6).map((option) => (
              <Toggle
                key={option.id}
                value={option.id}
                disabled={!editable}
                data-agenda-option={option.id}
                className="h-auto min-h-9 min-w-0 flex-1 flex-col whitespace-normal"
              >
                <span className="[overflow-wrap:anywhere]">{option.label}</span>
                {option.description ? (
                  <span className="line-clamp-2 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                    {option.description}
                  </span>
                ) : null}
                <Recommendation option={option} />
              </Toggle>
            ))}
          </ToggleGroup>
        )
      ) : null}
      {flow.phase === "failed" ? (
        <div role="alert" className="flex items-center gap-2 text-xs text-destructive-foreground">
          <span className="min-w-0 flex-1">{flow.failure}</span>
          <Button size="xs" variant="outline" onClick={() => onEvent({ type: "retry" })}>
            {gt`Retry`}
          </Button>
        </div>
      ) : null}
      {images.length > 0 ? (
        <ul className="flex gap-1.5 overflow-x-auto">
          {images.map((image) => (
            <li key={image.id} className="relative shrink-0">
              <img src={image.dataUrl} alt={image.name} className="size-10 rounded object-cover" />
              <Button
                size="icon-micro"
                variant="overlay"
                className="absolute -top-1 -right-1"
                aria-label={gt`Remove ${{ name: image.name }}`}
                onClick={() => onEvent({ type: "detach", id: image.id })}
              >
                <XIcon />
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      <div
        className="flex shrink-0 items-center gap-1"
        onPaste={(event) => {
          if (event.clipboardData.files.length === 0) return;
          event.preventDefault();
          files(event.clipboardData.files);
        }}
      >
        <label className="inline-flex">
          <input
            type="file"
            accept="image/*"
            multiple
            hidden
            disabled={!editable}
            onChange={(event) => {
              files(event.currentTarget.files);
              event.currentTarget.value = "";
            }}
          />
          <Button
            size="icon"
            variant="ghost-muted"
            aria-label={gt`Attach`}
            disabled={!editable}
            render={<span />}
          >
            <PaperclipIcon />
          </Button>
        </label>
        <div className="min-w-0 flex-1">
          <Textarea
            ref={field}
            size="sm"
            rows={1}
            disabled={!editable}
            aria-label={gt`Note`}
            maxLength={4000}
            placeholder={gt`Your answer`}
            value={flow.note}
            onChange={(event) => onEvent({ type: "note", text: event.currentTarget.value })}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.stopPropagation();
                event.currentTarget.blur();
              } else if (
                event.key === "Enter" &&
                desktop &&
                !event.shiftKey &&
                !event.nativeEvent.isComposing
              ) {
                event.preventDefault();
                send();
              }
            }}
          />
        </div>
        {dictation ? (
          <DockMic
            {...dictation}
            text={flow.note}
            field={field}
            disabled={!editable}
            onText={(text) => onEvent({ type: "note", text })}
          />
        ) : null}
        {later ? <LaterButton later={later} /> : null}
        <Button
          size="icon"
          variant={ready ? "default" : "ghost-muted"}
          aria-label={gt`Send`}
          disabled={!ready || !editable}
          onClick={send}
        >
          <SendHorizontalIcon />
        </Button>
      </div>
    </div>
  );
}

/** Dictation into the note: words appear within a second and stay editable. */
function DockMic({
  environmentId,
  projectId,
  ownerKey,
  text,
  field,
  disabled,
  onText,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId | null;
  ownerKey: string;
  text: string;
  field: RefObject<HTMLTextAreaElement | null>;
  disabled: boolean;
  onText: (text: string) => void;
}) {
  const speech = useTextFieldSpeech({
    environmentId,
    projectId,
    ownerKey,
    text,
    textareaRef: field,
    onTextChange: onText,
    disabled,
    offerSetup: true,
  });
  return <TextFieldSpeechControls speech={speech} disabled={disabled} />;
}
