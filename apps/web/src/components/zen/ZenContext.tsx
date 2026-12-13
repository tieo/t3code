import type { ZenOverviewRow } from "@t3tools/client-runtime/state/zen-overview";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { CommandId, MessageId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useRef, useState } from "react";
import { cn, randomUUID } from "~/lib/utils";
import { useAssistantMessageText, useThreadVisibleTurnItems } from "~/state/entities";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { useTextFieldSpeech, TextFieldSpeechControls } from "~/speech/useTextFieldSpeech";
import { readLatestTurn } from "./zen.logic";
import { ZenWords } from "./ZenItemParts";
import { editZenDraft, sendZenDraft, useReading } from "./zenReading";

function SourceMessage({ row, id }: { row: ZenOverviewRow; id: string }) {
  const text = useAssistantMessageText(row.top?.subagent?.thread ?? row.thread, id);
  return text ? <ZenWords text={text} threadRef={row.top?.subagent?.thread ?? row.thread} /> : null;
}

export function ZenContext({ embedded, row }: { embedded: boolean; row: ZenOverviewRow }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const items = useThreadVisibleTurnItems(row.top?.subagent?.thread ?? row.thread);
  const turn = readLatestTurn(items);
  const about = row.top?.infoItem?.about;
  const source =
    about === undefined ? null : row.items.find((item) => item.openItem?.itemId === about);
  return (
    <section className={embedded ? "w-full" : "mx-auto w-full max-w-3xl px-5 py-2"}>
      {source ? (
        <blockquote
          className={
            embedded
              ? cn(
                  "mb-1 text-[15px] leading-relaxed whitespace-pre-wrap text-muted-foreground wrap-anywhere",
                  !open && "line-clamp-3",
                )
              : "mb-2 max-h-24 overflow-y-auto wrap-anywhere text-sm whitespace-pre-wrap text-muted-foreground"
          }
        >
          {source.text}
        </blockquote>
      ) : null}
      <div className="flex items-center gap-2">
        <Button
          size="sm"
          variant="ghost-muted"
          data-zen-source=""
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >{gt`Source & context`}</Button>
      </div>
      {open ? (
        <div className="max-h-[45dvh] space-y-3 overflow-y-auto py-3 text-sm wrap-anywhere">
          {!embedded && row.top?.text ? (
            <blockquote className="whitespace-pre-wrap">{row.top.text}</blockquote>
          ) : null}
          {turn.userMessage && turn.userMessage.text !== source?.text ? (
            <p className="whitespace-pre-wrap text-muted-foreground">{turn.userMessage.text}</p>
          ) : null}
          {turn.messageItemIds.map((id) => (
            <SourceMessage key={id} id={id} row={row} />
          ))}
          {!turn.userMessage && !turn.messageItemIds.length && !source ? (
            <p>{gt`No additional context available`}</p>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

export function ZenFollowUp({
  row,
  thread,
}: {
  row: ZenOverviewRow;
  thread: EnvironmentThreadShell;
}) {
  const gt = useGT();
  const key = "ask:" + row.key;
  const draft = useReading((state) => state.drafts[key]);
  const start = useOrchestrationCommand(threadEnvironment.startTurn);

  const locked = draft?.status === "sending";
  const reply = draft?.status === "sent" ? "" : (draft?.reply ?? "");
  const text = reply.trim();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const onTextChange = (value: string) => editZenDraft(key, { reply: value, status: undefined });
  const speech = useTextFieldSpeech({
    environmentId: thread.environmentId,
    projectId: thread.projectId,
    ownerKey: key,
    text: reply,
    textareaRef,
    onTextChange,
    disabled: locked,
    offerSetup: true,
  });
  return (
    <form
      className="flex min-w-0 flex-1 flex-wrap items-center gap-1"
      onSubmit={(event) => {
        event.preventDefault();
        if (!text || speech.blocksSubmission || locked || draft?.status === "sent") return;
        void sendZenDraft(key, () =>
          start({
            environmentId: thread.environmentId,
            input: {
              commandId: CommandId.make(randomUUID()),
              threadId: thread.id,
              message: {
                messageId: MessageId.make(randomUUID()),
                role: "user",
                text: [row.top?.text, text].filter(Boolean).join("\n\n"),
                attachments: [],
              },
              runtimeMode: thread.runtimeMode,
              interactionMode: thread.interactionMode,
              dispatchMode: "auto",
              createdAt: new Date().toISOString(),
              resendAfterSocketLoss: false,
            },
          }),
        );
      }}
    >
      <div className="min-w-20 flex-1 [&_textarea]:resize-none">
        <Textarea
          rows={1}
          unstyled
          ref={textareaRef}
          placeholder={gt`Ask`}
          readOnly={speech.freezesEditor}
          data-zen-question-input=""
          aria-label={gt`Ask for context`}
          disabled={locked}
          value={reply}
          onChange={(event) => onTextChange(event.target.value)}
        />
      </div>
      <span className="contents" data-zen-dictate="">
        <TextFieldSpeechControls speech={speech} disabled={locked} />
      </span>
      {draft?.status ? (
        <span role="status" className="text-sm">
          {
            {
              sent: gt`Sent`,
              sending: gt`Sending`,
              failed: gt`Failed`,
              unknown: gt`Delivery unknown`,
            }[draft.status]
          }
        </span>
      ) : null}

      {text && draft?.status !== "sent" ? (
        <Button
          size="sm"
          variant="outline"
          disabled={speech.blocksSubmission || locked}
          type="submit"
        >
          {draft?.status === "unknown"
            ? gt`Retry (may duplicate)`
            : draft?.status === "failed"
              ? gt`Retry`
              : gt`Send question`}
        </Button>
      ) : null}
    </form>
  );
}
