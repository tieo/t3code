import type { ClientInfoItem } from "@t3tools/client-runtime/state/info-items";
import { ArrowUpRightIcon, MessagesSquareIcon } from "lucide-react";
import { useOpenItemUrl } from "../infoItems/InfoItemParts";
import { ZenMockPane } from "./ZenMockPane";
import type { ZenOverviewRow } from "@t3tools/client-runtime/state/zen-overview";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { CommandId, MessageId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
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
  const source = row.top?.sourceText;
  return (
    <section className={embedded ? "w-full" : "mx-auto w-full max-w-3xl px-5 py-2"}>
      {source ? (
        <blockquote
          className={
            embedded
              ? cn(
                  "mb-1 text-reading whitespace-pre-wrap text-muted-foreground wrap-anywhere",
                  !open && "line-clamp-3",
                )
              : "mb-2 max-h-24 overflow-y-auto wrap-anywhere text-sm whitespace-pre-wrap text-muted-foreground"
          }
        >
          {source}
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
          {turn.userMessage && turn.userMessage.text !== source ? (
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
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }
          }}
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

export function ZenDecisionContext({
  row,
  item,
  phone,
  index,
  full,
  onIndexChange,
  onFullChange,
  onOpen,
}: {
  row: ZenOverviewRow;
  item: ClientInfoItem;
  phone: boolean;
  index: number;
  full: boolean;
  onIndexChange: (index: number) => void;
  onFullChange: (full: boolean) => void;
  onOpen: () => void;
}) {
  const gt = useGT();
  const ref = row.top?.subagent?.thread ?? row.thread;
  const items = useThreadVisibleTurnItems(ref);
  const openUrl = useOpenItemUrl(item.environmentId);
  // Only a matching decision can establish which turn's words and pages belong here.
  const at = items.findLastIndex(({ item: call }) => {
    if (call.type !== "dynamic_tool" || !call.toolName?.endsWith("tell_user") || !call.runId)
      return false;
    const output = call.output;
    if (!output || typeof output !== "object" || !("content" in output)) return false;
    const content = output.content;
    return typeof content === "string" && content.includes(JSON.stringify(item.itemId));
  });
  const match = items[at];
  const before = match
    ? items.slice(0, at).filter((entry) => entry.item.runId === match.item.runId)
    : [];
  const previous = before.findLastIndex(
    ({ item: call }) =>
      call.type === "dynamic_tool" &&
      call.toolName?.endsWith("tell_user") &&
      typeof call.input === "object" &&
      call.input !== null &&
      "kind" in call.input &&
      call.input.kind === "decide",
  );
  const turn = readLatestTurn(before.slice(previous + 1));
  const source = row.top?.sourceText ?? turn.userMessage?.text;
  const request = item.about
    ? row.items.find((entry) => entry.openItem?.itemId === item.about)?.text
    : undefined;
  const examples = item.zenContext
    ?.split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const comparison = examples && examples.length === item.options?.length && examples.length > 1;
  return (
    <aside
      data-zen-context=""
      className="min-w-0 space-y-3 rounded-2xl bg-muted/40 p-4 sm:col-start-1 sm:row-start-1 sm:row-end-5 sm:p-5"
    >
      <div className="flex items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-sm font-medium text-muted-foreground">
          <MessagesSquareIcon className="size-4" aria-hidden />
          {gt`Source & context`}
        </h2>
        {row.sessionEnded === null ? (
          <Button
            size="icon-sm"
            variant="ghost-muted"
            data-zen-source=""
            aria-label={gt`Open the thread`}
            title={gt`Open the thread`}
            onClick={onOpen}
          >
            <ArrowUpRightIcon />
          </Button>
        ) : null}
      </div>
      <div className="space-y-3 wrap-anywhere">
        {request && request !== source ? (
          <blockquote className="mb-3 border-s-2 border-foreground/20 ps-3">
            <ZenWords text={request} threadRef={ref} />
          </blockquote>
        ) : null}
        {comparison ? (
          <ol className="grid gap-3">
            {examples.map((line, i) => (
              <li
                className="grid grid-cols-[1.5rem_minmax(0,1fr)] items-start gap-3"
                key={item.options?.[i]}
              >
                <span className="grid size-6 place-items-center rounded-full border border-border font-mono text-xs">
                  {i + 1}
                </span>
                <ZenWords text={line} threadRef={ref} />
              </li>
            ))}
          </ol>
        ) : source ? (
          <blockquote className="border-s-2 border-foreground/20 ps-3">
            <ZenWords text={source} threadRef={ref} />
          </blockquote>
        ) : null}
        {turn.messageItemIds.length ? (
          <div className="max-h-[28dvh] space-y-3 overflow-y-auto">
            {turn.messageItemIds.map((id) => (
              <SourceMessage key={id} id={id} row={row} />
            ))}
          </div>
        ) : null}
        {!source &&
        !request &&
        !comparison &&
        !turn.messageItemIds.length &&
        !turn.pages.length &&
        !item.url ? (
          <p className="text-sm text-muted-foreground">{gt`No additional context available`}</p>
        ) : null}
      </div>
      {turn.pages.length ? (
        <div className="flex h-[48dvh] flex-col">
          <ZenMockPane
            pinKey={null}
            environmentId={ref.environmentId}
            threadRef={ref}
            pages={turn.pages}
            index={index}
            full={full}
            phone={phone}
            onIndexChange={onIndexChange}
            onFullChange={onFullChange}
          />
        </div>
      ) : null}
      {item.url ? (
        <Button size="sm" variant="outline" onClick={() => openUrl(item.url!)}>
          <ArrowUpRightIcon />
          <T>Open the link</T>
        </Button>
      ) : null}
    </aside>
  );
}
