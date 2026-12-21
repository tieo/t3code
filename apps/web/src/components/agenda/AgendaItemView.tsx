import type { AgendaRowSource } from "@t3tools/client-runtime/state/agenda";
import {
  AGENDA_LINE_LABEL,
  agendaFirstOpenQuestion,
  agendaStageOf,
  type AgendaBlockedOn,
  type AgendaDecideView,
  type AgendaRowV3,
  type AgendaRowViewV3,
  type AgendaStageView,
} from "@t3tools/client-runtime/state/agenda-v3";
import type {
  AnswerFlowEvent,
  AnswerFlowState,
} from "@t3tools/client-runtime/state/agenda-answer-flow";
import {
  isWebUrl,
  type AgendaLineStatus,
  type AgendaQuote,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import {
  BanIcon,
  CalendarClockIcon,
  ChevronDownIcon,
  CircleCheckIcon,
  CircleHelpIcon,
  CircleIcon,
  CircleXIcon,
  ExternalLinkIcon,
  MessagesSquareIcon,
  QuoteIcon,
  SendHorizontalIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { create } from "zustand";
import { cn } from "~/lib/utils";
import { useStableCallback } from "~/hooks/useStableCallback";
import { formatFullTimestamp, formatRelativeTimeLabel } from "~/timestampFormat";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { AgendaDock, LaterButton, SentBar, type AgendaLater, type DockImage } from "./AgendaDock";

import type { AnswerPost } from "./agendaAnswers";
import { AgendaMockViewer } from "./AgendaMockViewer";
import { Tip } from "./Tip";
import { BlockedChip, EtaLabel, SourceChip, StartThreadButton, ThreadChip } from "./AgendaRows";

export type ItemActions = {
  openThread: (threadId: string) => void;
  openQuote: (quote: AgendaQuote, text: string | null) => void;
  openBlocked: (blocked: AgendaBlockedOn) => void;
  openUrl: (url: string) => void;
  later?: AgendaLater | undefined;
  startThread: () => void;
  sendFollowUp: ((text: string) => ReturnType<AnswerPost>) | null;
  /** The text of the message that answers an answer row. */
  loadAnswer: (quote: AgendaQuote) => Promise<{ text: string; truncated: boolean } | null>;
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

function Line({
  row,
  source,
  actions,
}: {
  row: Pick<AgendaRowViewV3, "title" | "threadId" | "at" | "promised">;
  source?: AgendaRowSource | null | undefined;
  actions: ItemActions;
}) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
      {source ? <SourceChip source={source} /> : null}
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

/** What the user already said to a question that stays open; its quote opens that message. */
function PartialAnswer({
  row,
  actions,
}: {
  row: Pick<AgendaStageView, "answer" | "options" | "partial">;
  actions: ItemActions;
}) {
  const gt = useGT();
  const { answer } = row;
  if (!row.partial || !answer) return null;
  const picked = row.options.find((option) => option.id === answer.optionId)?.label ?? null;
  const label = answer.elsewhere ? gt`Partly answered in another thread` : gt`Partly answered`;
  const quote = answer.quote;
  return (
    <div data-agenda-partial="" className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
      <Button
        size="sm"
        variant="outline"
        disabled={quote === null}
        onClick={() => quote && actions.openQuote(quote, picked)}
      >
        <QuoteIcon />
        {label}
      </Button>
      {picked ? <span className="text-sm [overflow-wrap:anywhere]">{picked}</span> : null}
    </div>
  );
}

function Fold({
  title,
  text,
  defaultOpen = false,
}: {
  title: string;
  text: string;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div>
      <Button
        size="sm"
        variant="ghost-muted"
        className="max-w-full"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <ChevronDownIcon className={open ? "" : "-rotate-90"} />
        <span className="truncate">{title}</span>
      </Button>
      {open ? (
        <p className="px-2 pt-1 text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">{text}</p>
      ) : null}
    </div>
  );
}

const LINE_LOOK = {
  open: { Icon: CircleIcon, tone: "text-muted-foreground", bar: "bg-border" },
  claimed: { Icon: CircleCheckIcon, tone: "text-info-foreground", bar: "bg-info" },
  met: { Icon: CircleCheckIcon, tone: "text-success-foreground", bar: "bg-success" },
  rejected: { Icon: CircleXIcon, tone: "text-destructive-foreground", bar: "bg-destructive" },
  failing: { Icon: TriangleAlertIcon, tone: "text-destructive-foreground", bar: "bg-destructive" },
  unverified: {
    Icon: CircleHelpIcon,
    tone: "text-muted-foreground",
    bar: "bg-muted-foreground/25",
  },
  deferred: {
    Icon: CalendarClockIcon,
    tone: "text-muted-foreground",
    bar: "bg-muted-foreground/50",
  },
  waived: { Icon: BanIcon, tone: "text-muted-foreground", bar: "bg-muted-foreground/40" },
} as const satisfies Record<AgendaLineStatus, { Icon: unknown; tone: string; bar: string }>;

const sentLabel = (row: AgendaStageView, flow: AnswerFlowState, fallback: string) =>
  row.options.find((o) => o.id === flow.pick)?.label ?? (flow.note.trim() || fallback);

function Decision({
  row,
  raw,
  source,
  answer,
  actions,
  environmentId,
  threadRef,
  projectId,
  desktop,
  retrying,
  onRetryMock,
}: {
  desktop: boolean;
  retrying: string | null;
  row: AgendaStageView;
  raw: AgendaRowV3;
  source?: AgendaRowSource | null | undefined;
  answer: DecisionAnswer;
  actions: ItemActions;
  environmentId: EnvironmentId;
  threadRef: ScopedThreadRef | null;
  projectId: AgendaRowV3["projectId"];
  onRetryMock: (questionId: string, optionId: string) => void;
}) {
  const gt = useGT();
  const [shown, setShown] = useState<string | null>(null);
  const [full, setFull] = useState(false);
  const [stageOpen, setStageOpen] = useState(true);
  const { flow } = answer;
  const hasMock = row.options.some((o) => o.mock.state !== "none");
  const recommended = row.options.find((o) => o.recommendation)?.id ?? null;
  const shownId = shown ?? recommended ?? row.options[0]?.id ?? null;
  const questionText =
    raw.decisionQuestions?.find((question) => question.id === row.questionId)?.text ?? raw.text;
  const sent = flow.phase !== "draft" && flow.phase !== "failed";
  const dock = !row.answerable ? null : sent ? (
    <SentBar
      flow={flow}
      answerLabel={sentLabel(row, flow, gt`Answered`)}
      question={row.subject}
      now={answer.now}
      onEvent={answer.onEvent}
    />
  ) : (
    <AgendaDock
      later={actions.later}
      dictation={{ environmentId, projectId: projectId as never, ownerKey: row.flowKey }}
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
          <Line row={row} source={source} actions={actions} />
          <PartialAnswer row={row} actions={actions} />
          {raw.context ? <p className="text-sm text-muted-foreground">{raw.context}</p> : null}
          {questionText !== row.subject ? (
            <Fold
              title={gt`Full message from ${{ thread: row.title ?? "" }}`}
              text={questionText}
              defaultOpen={!raw.context && !hasMock}
            />
          ) : null}
        </div>
        {hasMock && shownId !== null && threadRef && (!desktop || stageOpen) ? (
          <AgendaMockViewer
            environmentId={environmentId}
            threadRef={threadRef}
            options={row.options}
            shownId={shownId}
            pickedId={flow.pick}
            full={full}
            span={desktop}
            footer={dock}
            retrying={retrying}
            onShow={setShown}
            onPick={(id) => {
              setShown(id);
              answer.onEvent({ type: "pick", optionId: id });
            }}
            onFull={setFull}
            onClose={desktop ? () => setStageOpen(false) : null}
            onRetry={(optionId) => onRetryMock(row.questionId, optionId)}
          />
        ) : null}
        {hasMock && desktop && !stageOpen ? (
          <div className="px-3">
            <Button size="sm" variant="outline" onClick={() => setStageOpen(true)}>
              {gt`Show the mocks`}
            </Button>
          </div>
        ) : null}
      </div>
      {dock}
    </>
  );
}

/** Every question of a decision in order; the first open one is shown unless another is picked. */
function DecisionQuestions({
  view,
  answerFor,
  ...rest
}: Omit<Parameters<typeof Decision>[0], "row" | "answer"> & {
  view: AgendaDecideView;
  answerFor: (stage: AgendaStageView) => DecisionAnswer;
}) {
  const gt = useGT();
  const [chosen, setChosen] = useState<string | null>(null);
  const focus =
    view.questions.find((question) => question.id === chosen) ?? agendaFirstOpenQuestion(view);
  const stage = agendaStageOf(view, focus);
  return (
    <>
      {view.questions.length > 1 ? (
        <ol
          aria-label={gt`Questions`}
          data-agenda-questions=""
          className="flex flex-col gap-0.5 border-b px-2 py-1.5"
        >
          {view.questions.map((question) => {
            const picked = question.options.find((option) => option.picked)?.label ?? null;
            return (
              <li key={question.id}>
                <Button
                  size="sm"
                  variant={question.id === focus.id ? "secondary" : "ghost-muted"}
                  aria-current={question.id === focus.id ? "step" : undefined}
                  className="w-full min-w-0 justify-start"
                  onClick={() => setChosen(question.id)}
                >
                  <span className="tabular-nums">{question.number}</span>
                  <span className="min-w-0 flex-1 truncate text-left">{question.subject}</span>
                  {question.partial ? (
                    <span className="shrink-0 text-xs text-muted-foreground">
                      {picked ?? gt`Partly answered`}
                    </span>
                  ) : question.state === "open" ? null : (
                    <span className="shrink-0 text-xs text-muted-foreground">
                      {picked ?? (question.state === "ended" ? gt`Ended` : gt`Answered`)}
                    </span>
                  )}
                </Button>
              </li>
            );
          })}
        </ol>
      ) : null}
      <Decision key={stage.flowKey} row={stage} answer={answerFor(stage)} {...rest} />
    </>
  );
}

function Request({
  row,
  raw,
  source,
  actions,
  starting,
  startFailure,
}: {
  row: Extract<AgendaRowViewV3, { kind: "request" }>;
  raw: AgendaRowV3;
  source?: AgendaRowSource | null | undefined;
  actions: ItemActions;
  starting: boolean;
  startFailure: string | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const [lines, setLines] = useState(false);
  const met = row.lines.filter((l) => l.status === "met" || l.status === "waived").length;
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-3 py-3">
      <h2 className="text-base font-medium [overflow-wrap:anywhere]">{row.subject}</h2>
      <div data-agenda-thread-row="" className="flex min-w-0 flex-wrap items-center gap-2">
        {source ? <SourceChip source={source} /> : null}
        <ThreadChip
          chip={row.thread}
          onOpen={() => row.thread.threadId && actions.openThread(row.thread.threadId)}
        />
        <Age at={row.at} />
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-3">
        {row.state === "in_progress" ? (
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
                  className={cn("h-1.5 flex-1 rounded-full", LINE_LOOK[line.status].bar)}
                />
              ))}
            </button>
          </Tip>
          {lines ? (
            <ul className="pt-2 text-sm">
              {row.lines.map((line) => {
                const { Icon, tone } = LINE_LOOK[line.status];
                return (
                  <li key={line.id} data-agenda-line={line.status} className="flex gap-2 py-1">
                    <Tip label={m(AGENDA_LINE_LABEL[line.status])}>
                      <span
                        role="img"
                        aria-label={m(AGENDA_LINE_LABEL[line.status])}
                        className={cn("mt-0.5 shrink-0", tone)}
                      >
                        <Icon className="size-4" />
                      </span>
                    </Tip>
                    <div className="min-w-0">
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
                    </div>
                  </li>
                );
              })}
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
      {row.thread.state === "none" ? (
        <StartThreadButton
          pending={starting}
          failure={startFailure}
          onStart={actions.startThread}
        />
      ) : null}
    </div>
  );
}

type FollowUpDraft = { text: string; pending: boolean; failure: string | null };
const emptyFollowUp: FollowUpDraft = { text: "", pending: false, failure: null };
const useFollowUps = create<ReadonlyMap<string, FollowUpDraft>>(() => new Map());

function FollowUp({ rowKey, onSend }: { rowKey: string; onSend: ItemActions["sendFollowUp"] }) {
  const gt = useGT();
  const { text, pending, failure } = useFollowUps((drafts) => drafts.get(rowKey) ?? emptyFollowUp);
  const update = (patch: Partial<FollowUpDraft>) => {
    const drafts = new Map(useFollowUps.getState());
    const next = { ...(drafts.get(rowKey) ?? emptyFollowUp), ...patch };
    if (next.text || next.pending) drafts.set(rowKey, next);
    else drafts.delete(rowKey);
    useFollowUps.setState(drafts, true);
  };
  const send = async () => {
    if (!onSend || pending || !text.trim()) return;
    update({ pending: true, failure: null });
    try {
      const result = await onSend(text.trim());
      update({
        pending: false,
        failure: result.ok ? null : result.reason,
        ...(result.ok && useFollowUps.getState().get(rowKey)?.text === text ? { text: "" } : {}),
      });
    } catch {
      update({ pending: false, failure: gt`The message did not reach the thread` });
    }
  };
  return (
    <>
      {failure ? (
        <div role="alert" className="px-2 text-xs text-destructive-foreground">
          {failure}
        </div>
      ) : null}
      <form
        className="flex items-center gap-1 border-t p-2"
        onSubmit={(event) => {
          event.preventDefault();
          void send();
        }}
      >
        <Input
          value={text}
          disabled={!onSend}
          aria-label={gt`Follow up`}
          placeholder={gt`Follow up`}
          onChange={(event) => update({ text: event.currentTarget.value, failure: null })}
        />
        <Button
          type="submit"
          size="icon"
          variant={text.trim() ? "default" : "ghost-muted"}
          aria-label={gt`Send`}
          disabled={!onSend || pending || !text.trim()}
        >
          <SendHorizontalIcon />
        </Button>
      </form>
    </>
  );
}

function ItemBody({
  done,
  row,
  raw,
  source,
  actions,
  answerFor,
  environmentId,
  threadRef,
  starting,
  startFailure,
  desktop,
  retrying,
  onRetryMock,
}: {
  done?: { pending: boolean; failed: boolean; onClick: () => void } | undefined;
  desktop: boolean;
  retrying: string | null;
  row: AgendaRowViewV3;
  raw: AgendaRowV3;
  source?: AgendaRowSource | null | undefined;
  actions: ItemActions;
  answerFor: (stage: AgendaStageView) => DecisionAnswer;
  environmentId: EnvironmentId;
  threadRef: ScopedThreadRef | null;
  starting: boolean;
  startFailure: string | undefined;
  onRetryMock: (questionId: string, optionId: string) => void;
}) {
  const gt = useGT();
  if (row.kind === "decide") {
    return (
      <DecisionQuestions
        view={row}
        raw={raw}
        source={source}
        answerFor={answerFor}
        actions={actions}
        environmentId={environmentId}
        threadRef={threadRef}
        projectId={raw.projectId}
        desktop={desktop}
        retrying={retrying}
        onRetryMock={onRetryMock}
      />
    );
  }
  if (row.kind === "request") {
    return (
      <Request
        row={row}
        raw={raw}
        source={source}
        actions={actions}
        starting={starting}
        startFailure={startFailure}
      />
    );
  }
  if (row.kind === "answer") return <AnswerPanel row={row} source={source} actions={actions} />;
  const quote = raw.original;
  return (
    <>
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-3 py-3">
        <h2 className="text-base font-medium [overflow-wrap:anywhere]">{row.subject}</h2>
        <Line row={row} source={source} actions={actions} />
        {quote ? (
          <blockquote className="border-l-2 pl-2 text-sm text-muted-foreground whitespace-pre-wrap [overflow-wrap:anywhere]">
            {quote}
          </blockquote>
        ) : null}
        {raw.context ? <p className="text-sm whitespace-pre-wrap">{raw.context}</p> : null}
      </div>
      <div className="flex shrink-0 flex-wrap items-center justify-end gap-1 border-t p-2">
        {done?.failed ? (
          <span
            role="alert"
            className="text-xs text-destructive-foreground"
          >{gt`Could not mark as done`}</span>
        ) : null}
        {row.url && isWebUrl(row.url) ? (
          <div className="mr-auto min-w-0 flex-1">
            <Button
              size="sm"
              variant="outline"
              className="max-w-full"
              onClick={() => actions.openUrl(row.url!)}
            >
              <ExternalLinkIcon />
              <span className="truncate">{gt`Open ${{ host: new URL(row.url, "https://x.invalid").hostname || row.host }}`}</span>
            </Button>
          </div>
        ) : null}
        {actions.later ? <LaterButton later={actions.later} /> : null}
        {done ? (
          <Button size="sm" disabled={done.pending} onClick={done.onClick}>{gt`Done`}</Button>
        ) : null}
      </div>
    </>
  );
}

/** The message that answers, read whole from the server, with its loading and failure states. */
function AnswerPanel({
  row,
  source,
  actions,
}: {
  source?: AgendaRowSource | null | undefined;
  row: Extract<AgendaRowViewV3, { kind: "answer" }>;
  actions: ItemActions;
}) {
  const gt = useGT();
  const [loaded, setLoaded] = useState<
    { phase: "loading" } | { phase: "error" } | { phase: "ready"; text: string; truncated: boolean }
  >({ phase: "loading" });
  const message = row.message;
  const loadAnswer = useStableCallback(actions.loadAnswer);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the answering message from the server when the answer opens and on Retry
  useEffect(() => {
    if (!message) return;
    let current = true;
    void loadAnswer(message).then((result) => {
      if (current) setLoaded(result ? { phase: "ready", ...result } : { phase: "error" });
    });
    return () => {
      current = false;
    };
  }, [message, loadAnswer]);
  const text = loaded.phase === "ready" ? loaded.text : null;
  return (
    <>
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
        <Line row={row} source={source} actions={actions} />
        {row.questionText ? (
          <h2 className="text-base font-medium [overflow-wrap:anywhere]">{row.questionText}</h2>
        ) : null}
        {text === null && row.subject ? (
          <p className="text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">{row.subject}</p>
        ) : null}
        {loaded.phase === "loading" && message ? (
          <div
            role="status"
            aria-busy
            className="flex items-center gap-2 text-sm text-muted-foreground"
          >
            <Spinner tone="muted" className="size-4" />
            {gt`Loading the answer`}
          </div>
        ) : null}
        {loaded.phase === "error" || !message ? (
          <div role="alert" className="flex items-center gap-2 text-sm text-destructive-foreground">
            <span className="min-w-0 flex-1">{gt`The answer could not be read`}</span>
            {message ? (
              <Button
                size="xs"
                variant="outline"
                onClick={() => {
                  setLoaded({ phase: "loading" });
                  void loadAnswer(message).then((result) => {
                    setLoaded(result ? { phase: "ready", ...result } : { phase: "error" });
                  });
                }}
              >
                {gt`Retry`}
              </Button>
            ) : null}
          </div>
        ) : null}
        {text !== null ? (
          <p
            data-agenda-answer-text=""
            className="text-sm whitespace-pre-wrap [overflow-wrap:anywhere]"
          >
            {text}
          </p>
        ) : null}
        {loaded.phase === "ready" && loaded.truncated ? (
          <p className="pt-2 text-xs text-muted-foreground">{gt`The thread holds the rest.`}</p>
        ) : null}
      </div>
      <div className="border-t p-2">
        <Button
          className="w-full"
          variant="outline"
          disabled={!message}
          onClick={() => message && actions.openQuote(message, text)}
        >
          <MessagesSquareIcon />
          {gt`Open thread`}
        </Button>
      </div>
      <FollowUp rowKey={row.key} onSend={actions.sendFollowUp} />
    </>
  );
}

/** A vertical touch swipe at the edge of the scrolled content: up goes to the next item, down to the previous. */
export function AgendaItemView(
  props: Parameters<typeof ItemBody>[0] & {
    onSwipe: (direction: 1 | -1) => void;
  },
) {
  const { onSwipe, ...body } = props;
  const start = useRef<{ x: number; y: number } | null>(null);
  return (
    <div
      data-agenda-item=""
      className="flex min-h-0 flex-1 flex-col"
      onPointerDown={(event) => {
        start.current =
          event.pointerType === "touch" ? { x: event.clientX, y: event.clientY } : null;
      }}
      onPointerUp={(event) => {
        const from = start.current;
        start.current = null;
        if (!from) return;
        const dx = event.clientX - from.x;
        const dy = event.clientY - from.y;
        if (Math.abs(dy) < 80 || Math.abs(dx) > Math.abs(dy) / 2) return;
        const target = event.target instanceof HTMLElement ? event.target : null;
        if (target?.closest("textarea,input,[data-agenda-viewer]")) return;
        const scroller = target?.closest<HTMLElement>(".overflow-y-auto");
        const atEnd =
          !scroller || scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 1;
        const atStart = !scroller || scroller.scrollTop <= 0;
        if (dy < 0 && atEnd) onSwipe(1);
        else if (dy > 0 && atStart) onSwipe(-1);
      }}
    >
      <ItemBody {...body} />
    </div>
  );
}
