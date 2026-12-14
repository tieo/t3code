import type { ClientInfoItem } from "@t3tools/client-runtime/state/info-items";
import type { ZenOverviewRow } from "@t3tools/client-runtime/state/zen-overview";
import { zenNarration } from "@t3tools/client-runtime/state/zen-overview";
import { ZenListen } from "./ZenListen";
import { useGT } from "gt-react";
import { MessageCircleQuestionIcon, ReplyIcon } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import { TextFieldSpeechControls, useTextFieldSpeech } from "~/speech/useTextFieldSpeech";
import { useThreadShell } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { ZenFollowUp } from "./ZenContext";
import { ZenDock } from "./ZenDock";
import { ZenOption } from "./ZenOption";
import { type readDecisionDetails, readOptionLabel } from "./zen.logic";
import { editZenDraft, sendZenDraft, useReading } from "./zenReading";

export function ZenDecision({
  row,
  item,
  later,
  details,
  renderContext,
}: {
  renderContext: (action: ReactNode) => ReactNode;
  details: ReturnType<typeof readDecisionDetails>;
  row: ZenOverviewRow;
  item: ClientInfoItem;
  later: ReactNode;
}) {
  const gt = useGT();
  const thread = useThreadShell(row.top?.subagent?.thread ?? row.thread);
  const [expanded, setExpanded] = useState(false);
  const [asking, setAsking] = useState(false);
  const key = JSON.stringify([item.environmentId, item.itemId]);
  const draft = useReading((state) => state.drafts[key]);
  const answer = useAtomCommand(serverEnvironment.answerInfoItem);
  const reply = draft?.reply ?? "";
  const locked = draft?.status === "sending" || draft?.status === "sent";
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const edit = (value: string) =>
    editZenDraft(key, { reply: value, option: undefined, status: undefined });
  const speech = useTextFieldSpeech({
    environmentId: item.environmentId,
    projectId: thread?.projectId,
    ownerKey: key,
    text: reply,
    textareaRef,
    onTextChange: edit,
    disabled: locked || asking,
    offerSetup: true,
  });
  const blocked = locked || speech.blocksSubmission;
  const send = (option?: string) => {
    if (blocked || (!option && !reply.trim())) return;
    editZenDraft(key, { option });
    void sendZenDraft(
      key,
      () =>
        answer({
          environmentId: item.environmentId,
          input: { itemId: item.itemId, ...(option ? { option } : { reply }) },
        }),
      { ...item, state: "done", answer: option ?? reply },
    );
  };
  const options = item.options ?? [];
  const labels = options.map(readOptionLabel);
  const explicit = labels.findIndex((label) => label.recommended);
  const scored = details?.certainty.flatMap((value, index) => (value === undefined ? [] : [index]));
  const recommendation = explicit >= 0 ? explicit : scored?.length === 1 ? scored[0] : 0;
  return (
    <>
      {renderContext(
        thread ? (
          <Button
            size="sm"
            variant="ghost-muted"
            disabled={blocked}
            onClick={() => setAsking(!asking)}
          >
            {asking ? (
              <>
                <ReplyIcon />
                {gt`Your answer`}
              </>
            ) : (
              <>
                <MessageCircleQuestionIcon />
                {gt`Ask for context`}
              </>
            )}
          </Button>
        ) : null,
      )}
      <div className="grid min-w-0 gap-2 bg-background py-2">
        {details ? (
          <div>
            <Button
              data-zen-details=""
              variant="ghost-muted"
              size="sm"
              aria-expanded={expanded}
              onClick={() => setExpanded(!expanded)}
            >
              {expanded ? gt`Hide details` : gt`Show details`}
            </Button>
          </div>
        ) : null}
        {expanded && details?.body ? (
          <ChatMarkdown
            text={details.body}
            cwd={undefined}
            threadRef={row.top?.subagent?.thread ?? row.thread}
            lineBreaks
            parseRawHtml={false}
            className="text-sm text-muted-foreground wrap-anywhere [&_p]:m-0"
          />
        ) : null}
        <div className="grid min-w-0 auto-rows-fr gap-2 empty:hidden">
          {options.map((value, index) => {
            const label = labels[index]!;
            const recommended = index === recommendation;
            return (
              <ZenOption
                key={value}
                index={index}
                label={label.label}
                recommended={recommended}
                description={
                  expanded ? details?.descriptions[index]?.replace(/`([^`]+)`/g, "$1") : undefined
                }
                certainty={label.certainty ?? details?.certainty[index] ?? null}
                multiSelect={false}
                state={draft?.option === value && locked ? "sending" : "idle"}
                disabled={blocked || asking || !!reply.trim()}
                onSelect={() => send(value)}
              />
            );
          })}
        </div>
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center">
            {later}
            <ZenListen id={row.key} lines={zenNarration(row)} />
          </div>
        </div>
        {asking && thread ? (
          <div className="flex rounded-2xl border bg-popover px-3 py-2">
            <ZenFollowUp row={row} thread={thread} />
          </div>
        ) : (
          <ZenDock
            textareaRef={textareaRef}
            value={reply}
            onChange={edit}
            onSubmit={() => send()}
            placeholder={gt`Or write your own answer`}
            label={gt`Your own answer`}
            submitLabel={gt`Send answer`}
            disabled={blocked}
            pending={locked && !draft?.option}
            voice={<TextFieldSpeechControls speech={speech} disabled={locked} />}
          />
        )}
        {draft?.status === "failed" || draft?.status === "unknown" ? (
          <span role="alert" className="text-sm text-destructive">
            {draft.status === "unknown" ? gt`Delivery unknown` : gt`Failed`}
          </span>
        ) : null}
      </div>
    </>
  );
}
