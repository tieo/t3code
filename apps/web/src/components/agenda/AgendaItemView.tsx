import type {
  AgendaBlockedOn,
  AgendaDecideView,
  AgendaRowV3,
  AgendaRowViewV3,
} from "@t3tools/client-runtime/state/agendaV3";
import type {
  AnswerFlowEvent,
  AnswerFlowState,
} from "@t3tools/client-runtime/state/agendaAnswerFlow";
import type { AgendaQuote, EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  ChevronDownIcon,
  ExternalLinkIcon,
  MessagesSquareIcon,
  QuoteIcon,
  SendHorizontalIcon,
} from "lucide-react";
import { useState } from "react";
import { cn } from "~/lib/utils";
import { formatFullTimestamp, formatRelativeTimeLabel } from "~/timestampFormat";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { AgendaDock, SentBar, type DockImage } from "./AgendaDock";
import { AgendaMockViewer } from "./AgendaMockViewer";
import { Tip } from "./Tip";
import { BlockedChip, EtaLabel, KIND_ICON, ThreadChip } from "./AgendaRows";

export type ItemActions = {
  openThread: (threadId: string) => void;
  openQuote: (quote: AgendaQuote, text: string | null) => void;
  openBlocked: (blocked: AgendaBlockedOn) => void;
  openUrl: (url: string) => void;
  startThread: () => void;
  sendFollowUp: (text: string) => void;
};

export type DecisionAnswer = {
  flow: AnswerFlowState;
  images: readonly DockImage[];
  now: number;
  onEvent: (event: AnswerFlowEvent) => void;
  onFiles: (files: readonly File[]) => void;
};

function Age({ at }: { at: string }) {
  const [absolute, setAbsolute] = useState(false);
  return (
    <Tip label={formatFullTimestamp(at, "locale")}>
      <button
        type="button"
        className="text-xs text-muted-foreground"
        onClick={() => setAbsolute(!absolute)}
      >
        <time dateTime={at}>
          {absolute ? formatFullTimestamp(at, "locale") : formatRelativeTimeLabel(at)}
        </time>
      </button>
    </Tip>
  );
}

function Line({ row, actions }: { row: AgendaRowViewV3; actions: ItemActions }) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
      {row.title ? (
        <Button
          size="sm-pill"
          variant="outline"
          data-agenda-thread-chip=""
          className="max-w-full min-w-0"
          disabled={row.threadId === null}
          onClick={() => row.threadId && actions.openThread(row.threadId)}
        >
          <MessagesSquareIcon />
          <span className="min-w-0 truncate">{row.title}</span>
        </Button>
      ) : null}
      <Age at={row.at} />
    </div>
  );
}

function Fold({ title, text }: { title: string; text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <Button size="sm" variant="ghost-muted" aria-expanded={open} onClick={() => setOpen(!open)}>
        <ChevronDownIcon className={open ? "" : "-rotate-90"} />
        {title}
      </Button>
      {open ? (
        <p className="px-2 pt-1 text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">{text}</p>
      ) : null}
    </div>
  );
}

const sentLabel = (row: AgendaDecideView, flow: AnswerFlowState, fallback: string) =>
  row.options.find((o) => o.id === flow.pick)?.label ?? (flow.note.trim() || fallback);

function Decision({
  row,
  raw,
  answer,
  actions,
  environmentId,
  threadRef,
  projectId,
  onRetryMock,
}: {
  row: AgendaDecideView;
  raw: AgendaRowV3;
  answer: DecisionAnswer;
  actions: ItemActions;
  environmentId: EnvironmentId;
  threadRef: ScopedThreadRef | null;
  projectId: AgendaRowV3["projectId"];
  onRetryMock: (optionId: string) => void;
}) {
  const gt = useGT();
  const [shown, setShown] = useState<string | null>(null);
  const [full, setFull] = useState(false);
  const { flow } = answer;
  const hasMock = row.options.some((o) => o.mock.state !== "none");
  const recommended = row.options.find((o) => o.recommendation)?.id ?? null;
  const shownId = shown ?? recommended ?? row.options[0]?.id ?? null;
  const sent = flow.phase !== "draft" && flow.phase !== "failed";
  const dock = sent ? (
    <SentBar
      flow={flow}
      answerLabel={sentLabel(row, flow, gt`Answered`)}
      question={row.subject}
      now={answer.now}
      onEvent={answer.onEvent}
    />
  ) : (
    <AgendaDock
      dictation={{ environmentId, projectId: projectId as never, ownerKey: row.key }}
      options={row.options}
      flow={flow}
      mode={hasMock ? "switch" : "rows"}
      images={answer.images}
      recommendedId={recommended}
      onEvent={(event) => {
        if (event.type === "pick") setShown(event.optionId);
        answer.onEvent(event);
      }}
      onFiles={answer.onFiles}
    />
  );
  return (
    <>
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        <div className="flex flex-col gap-2 px-3 py-3">
          <h2 className="text-base font-medium [overflow-wrap:anywhere]">{row.subject}</h2>
          <Line row={row} actions={actions} />
          {raw.context ? <p className="text-sm text-muted-foreground">{raw.context}</p> : null}
          <Fold title={gt`Full message from ${{ thread: row.title ?? "" }}`} text={raw.text} />
        </div>
        {hasMock && shownId !== null && threadRef ? (
          <AgendaMockViewer
            environmentId={environmentId}
            threadRef={threadRef}
            options={row.options}
            shownId={shownId}
            pickedId={flow.pick}
            full={full}
            footer={dock}
            onShow={setShown}
            onPick={(id) => {
              setShown(id);
              answer.onEvent({ type: "pick", optionId: id });
            }}
            onFull={setFull}
            onRetry={onRetryMock}
          />
        ) : null}
      </div>
      {dock}
    </>
  );
}

function Request({
  row,
  raw,
  actions,
  starting,
  startFailure,
}: {
  row: Extract<AgendaRowViewV3, { kind: "request" }>;
  raw: AgendaRowV3;
  actions: ItemActions;
  starting: boolean;
  startFailure: string | undefined;
}) {
  const gt = useGT();
  const [lines, setLines] = useState(false);
  const met = row.lines.filter((l) => l.status === "met" || l.status === "waived").length;
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-3 py-3">
      <h2 className="text-base font-medium [overflow-wrap:anywhere]">{row.subject}</h2>
      <div data-agenda-thread-row="" className="flex min-w-0 flex-wrap items-center gap-2">
        <ThreadChip
          chip={row.thread}
          pending={starting}
          failure={startFailure}
          onOpen={() => row.thread.threadId && actions.openThread(row.thread.threadId)}
          onStart={actions.startThread}
        />
        <Age at={row.at} />
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-3">
        {row.state === "in_progress" || row.state === "blocked" ? (
          <EtaLabel
            eta={row.eta}
            onOpen={row.eta.quote ? () => actions.openQuote(row.eta.quote!, null) : undefined}
          />
        ) : null}
        {row.blockedOn ? (
          <BlockedChip blocked={row.blockedOn} onOpen={() => actions.openBlocked(row.blockedOn!)} />
        ) : null}
        {row.reopened > 0 ? (
          <span className="text-xs text-warning-foreground">{gt`Reopened ${{ count: row.reopened }}`}</span>
        ) : null}
      </div>
      {row.stall?.kind === "waiting" && row.stall.waitingFor ? (
        <p className="text-sm text-muted-foreground">{row.stall.waitingFor}</p>
      ) : null}
      {row.lines.length > 0 ? (
        <div>
          <Tip label={gt`${{ met }} of ${{ total: row.lines.length }} lines met`}>
            <button
              type="button"
              aria-expanded={lines}
              className="flex w-full items-center gap-0.5"
              onClick={() => setLines(!lines)}
            >
              {row.lines.map((line) => (
                <span
                  key={line.id}
                  className={cn(
                    "h-1.5 flex-1 rounded-full",
                    line.status === "met" && "bg-success",
                    line.status === "claimed" && "bg-info",
                    line.status === "open" && "bg-border",
                    line.status === "rejected" && "bg-destructive",
                    line.status === "waived" && "bg-muted-foreground/40",
                  )}
                />
              ))}
            </button>
          </Tip>
          {lines ? (
            <ul className="pt-2 text-sm">
              {row.lines.map((line) => (
                <li key={line.id} className="py-1">
                  <button
                    type="button"
                    className="text-left [overflow-wrap:anywhere]"
                    disabled={!line.source}
                    onClick={() => line.source && actions.openQuote(line.source, line.quote)}
                  >
                    {line.quote}
                  </button>
                  {line.evidence.map((evidence) => (
                    <button
                      key={evidence.at + evidence.text}
                      type="button"
                      className="block pl-3 text-left text-xs text-muted-foreground"
                      disabled={!evidence.source}
                      onClick={() =>
                        evidence.source && actions.openQuote(evidence.source, evidence.text)
                      }
                    >
                      {evidence.text}
                    </button>
                  ))}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
      {raw.asks && raw.asks.length > 0 ? (
        <ul aria-label={gt`History`} className="flex flex-col text-xs text-muted-foreground">
          {raw.asks.map((ask) => (
            <li key={ask.at}>
              <Button
                size="xs"
                variant="ghost-muted"
                onClick={() => actions.openQuote(ask.quote, row.subject)}
              >
                <QuoteIcon />
                <time dateTime={ask.at}>{formatFullTimestamp(ask.at, "locale")}</time>
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function FollowUp({ onSend }: { onSend: (text: string) => void }) {
  const gt = useGT();
  const [text, setText] = useState("");
  return (
    <div className="flex items-center gap-1 border-t p-2">
      <Input
        value={text}
        aria-label={gt`Follow up`}
        placeholder={gt`Follow up`}
        onChange={(event) => setText(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && text.trim() !== "") {
            onSend(text.trim());
            setText("");
          }
        }}
      />
      <Button
        size="icon"
        variant={text.trim() ? "default" : "ghost-muted"}
        aria-label={gt`Send`}
        disabled={text.trim() === ""}
        onClick={() => {
          onSend(text.trim());
          setText("");
        }}
      >
        <SendHorizontalIcon />
      </Button>
    </div>
  );
}

export function AgendaItemView({
  row,
  raw,
  actions,
  answer,
  environmentId,
  threadRef,
  starting,
  startFailure,
  onRetryMock,
}: {
  row: AgendaRowViewV3;
  raw: AgendaRowV3;
  actions: ItemActions;
  answer: DecisionAnswer | null;
  environmentId: EnvironmentId;
  threadRef: ScopedThreadRef | null;
  starting: boolean;
  startFailure: string | undefined;
  onRetryMock: (optionId: string) => void;
}) {
  const gt = useGT();
  if (row.kind === "decide" && answer) {
    return (
      <Decision
        row={row}
        raw={raw}
        answer={answer}
        actions={actions}
        environmentId={environmentId}
        threadRef={threadRef}
        projectId={raw.projectId}
        onRetryMock={onRetryMock}
      />
    );
  }
  if (row.kind === "request") {
    return (
      <Request
        row={row}
        raw={raw}
        actions={actions}
        starting={starting}
        startFailure={startFailure}
      />
    );
  }
  const Icon = KIND_ICON[row.kind];
  const quote = row.kind === "answer" ? (raw.original ?? raw.text) : raw.original;
  return (
    <>
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-3 py-3">
        <h2 className="flex items-start gap-2 text-base font-medium [overflow-wrap:anywhere]">
          <Icon className="mt-1 size-4 shrink-0" />
          {row.subject}
        </h2>
        <Line row={row} actions={actions} />
        {quote ? (
          <blockquote className="border-l-2 pl-2 text-sm text-muted-foreground whitespace-pre-wrap [overflow-wrap:anywhere]">
            {quote}
          </blockquote>
        ) : null}
        {row.kind === "answer" ? (
          <p className="text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">
            {raw.context ?? raw.progress ?? ""}
          </p>
        ) : raw.context ? (
          <p className="text-sm whitespace-pre-wrap">{raw.context}</p>
        ) : null}
      </div>
      {row.kind === "act" && row.url ? (
        <div className="border-t p-2">
          <Button className="w-full" onClick={() => actions.openUrl(row.url!)}>
            <ExternalLinkIcon />
            {gt`Open ${{ host: new URL(row.url, "https://x.invalid").hostname || row.host }}`}
          </Button>
        </div>
      ) : null}
      {row.kind === "answer" ? (
        <>
          <div className="border-t p-2">
            <Button
              className="w-full"
              variant="outline"
              disabled={!row.message}
              onClick={() => row.message && actions.openQuote(row.message, null)}
            >
              <MessagesSquareIcon />
              {gt`Open thread`}
            </Button>
          </div>
          <FollowUp onSend={actions.sendFollowUp} />
        </>
      ) : null}
    </>
  );
}
