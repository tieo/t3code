import type { ClientInfoItem } from "@t3tools/client-runtime/state/info-items";
import type { ZenOverviewRow } from "@t3tools/client-runtime/state/zen-overview";
import { zenNarration } from "@t3tools/client-runtime/state/zen-overview";
import { ZenListen } from "./ZenListen";
import { useGT } from "gt-react";
import { MessageCircleQuestionIcon, ReplyIcon } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { TextFieldSpeechControls, useTextFieldSpeech } from "~/speech/useTextFieldSpeech";
import { useNowSecond } from "~/hooks/useNowSecond";
import { useThreadShell } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { ZenFollowUp } from "./ZenContext";
import { ZenDock } from "./ZenDock";
import { ZenOption } from "./ZenOption";
import { type readDecisionDetails, readNumberedOptionLabels } from "./zen.logic";
import { editZenDraft, sendZenDraft, useReading } from "./zenReading";

function ContextTime({ start }: { start: number }) {
  const now = useNowSecond();
  return <time className="tabular-nums">{Math.max(0, Math.floor((now - start) / 1000))}s</time>;
}

function DecisionExplanation({ item }: { item: ClientInfoItem }) {
  const gt = useGT();
  const explain = useAtomCommand(serverEnvironment.explainInfoItem);
  const current = useRef<AbortController | null>(null);
  const [state, setState] = useState<
    | { phase: "idle" | "failed" }
    | { phase: "running"; start: number }
    | { phase: "ready"; text: string; model: string; seconds: string }
  >({ phase: "idle" });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Leaving this decision cancels its server request.
  useEffect(() => () => current.current?.abort(), []);
  const run = async () => {
    if (current.current) return;
    const controller = new AbortController();
    current.current = controller;
    const start = Date.now();
    setState({ phase: "running", start });
    const result = await explain(
      { environmentId: item.environmentId, input: { itemId: item.itemId } },
      { signal: controller.signal },
    );
    if (controller.signal.aborted) return;
    current.current = null;
    setState(
      result._tag === "Success"
        ? { phase: "ready", ...result.value, seconds: ((Date.now() - start) / 1000).toFixed(1) }
        : { phase: "failed" },
    );
  };
  if (state.phase === "ready") {
    return (
      <div data-zen-explanation="" className="w-full space-y-1 wrap-anywhere" role="status">
        <p className="whitespace-pre-line text-sm">{state.text}</p>
        <p className="text-xs text-muted-foreground">
          {state.model} · {state.seconds}s
        </p>
      </div>
    );
  }
  if (state.phase === "running") {
    return (
      <Button
        size="sm"
        variant="ghost-muted"
        aria-label={gt`Stop`}
        onClick={() => {
          current.current?.abort();
          current.current = null;
          setState({ phase: "idle" });
        }}
      >
        <progress className="w-12" aria-label={gt`Loading`} />
        <ContextTime start={state.start} />
        {gt`Stop`}
      </Button>
    );
  }
  return (
    <Button size="sm" variant="ghost-muted" onClick={() => void run()}>
      <MessageCircleQuestionIcon />
      {state.phase === "failed" ? gt`Retry` : gt`Ask for context`}
    </Button>
  );
}

export function ZenDecision({
  row,
  item,
  later,
  details,
  renderContext,
}: {
  renderContext: () => ReactNode;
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
  const labels = readNumberedOptionLabels(options);
  const explicit = labels.findIndex((label) => label.recommended);
  const scored = details?.certainty.flatMap((value, index) => (value === undefined ? [] : [index]));
  const recommendation = explicit >= 0 ? explicit : scored?.length === 1 ? scored[0] : undefined;
  return (
    <>
      {renderContext()}
      <div className="grid min-w-0 gap-2 bg-background py-2">
        <div className="flex flex-wrap items-center gap-1 empty:hidden">
          {details ? (
            <Button
              data-zen-details=""
              variant="ghost-muted"
              size="sm"
              aria-expanded={expanded}
              onClick={() => setExpanded(!expanded)}
            >
              {expanded ? gt`Hide details` : gt`Show details`}
            </Button>
          ) : null}
          {thread ? (
            <>
              <div hidden={details !== null && !expanded}>
                <DecisionExplanation key={key} item={item} />
              </div>
              <Button
                size="sm"
                variant="ghost-muted"
                disabled={blocked}
                onClick={() => setAsking(!asking)}
              >
                <ReplyIcon />
                {asking ? gt`Your answer` : gt`Ask a question`}
              </Button>
            </>
          ) : null}
        </div>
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
        <div className="flex flex-wrap items-center gap-y-2">
          {later}
          <ZenListen id={row.key} lines={zenNarration(row)} />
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
