import type { ZenOverviewRow } from "@t3tools/client-runtime/state/zen-overview";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { CommandId, MessageId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";
import { randomUUID } from "~/lib/utils";
import { useAssistantMessageText, useThreadVisibleTurnItems } from "~/state/entities";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { readLatestTurn } from "./zen.logic";
import { ZenWords } from "./ZenItemParts";
import { editZenDraft, sendZenDraft, useReading } from "./zenReading";

function SourceMessage({ row, id }: { row: ZenOverviewRow; id: string }) {
  const text = useAssistantMessageText(row.top?.subagent?.thread ?? row.thread, id);
  return text ? <ZenWords text={text} threadRef={row.top?.subagent?.thread ?? row.thread} /> : null;
}

export function ZenContext({
  embedded,
  row,
  thread,
}: {
  embedded: boolean;
  row: ZenOverviewRow;
  thread: EnvironmentThreadShell | null;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const key = "ask:" + row.key;
  const draft = useReading((state) => state.drafts[key]);
  const start = useOrchestrationCommand(threadEnvironment.startTurn);
  const items = useThreadVisibleTurnItems(row.top?.subagent?.thread ?? row.thread);
  const turn = readLatestTurn(items);
  const about = row.top?.infoItem?.about;
  const source =
    about === undefined ? null : row.items.find((item) => item.openItem?.itemId === about);
  const locked = draft?.status === "sending";
  const text = draft?.reply?.trim() ?? "";
  return (
    <section className={embedded ? "w-full" : "mx-auto w-full max-w-3xl px-5 py-2"}>
      {source ? (
        <blockquote
          className={
            embedded
              ? "mb-2 text-sm whitespace-pre-wrap text-muted-foreground wrap-anywhere"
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
        <Button
          size="sm"
          variant="ghost-muted"
          data-zen-ask=""
          onClick={() => {
            setOpen(true);
            requestAnimationFrame(() =>
              document.querySelector<HTMLInputElement>("[data-zen-question-input]")?.focus(),
            );
          }}
        >{gt`Ask`}</Button>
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
          {thread ? (
            <form
              className="flex gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                if (!text || locked || draft?.status === "sent") return;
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
              <Input
                data-zen-question-input=""
                aria-label={gt`Ask for context`}
                disabled={locked}
                value={draft?.reply ?? ""}
                onChange={(event) =>
                  editZenDraft(key, { reply: event.target.value, status: undefined })
                }
              />
              <Button disabled={!text || locked || draft?.status === "sent"} type="submit">
                {draft?.status === "unknown"
                  ? gt`Retry (may duplicate)`
                  : draft?.status === "failed"
                    ? gt`Retry`
                    : gt`Send question`}
              </Button>
            </form>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
