import type { ScopedThreadRef } from "@t3tools/contracts";
import {
  isPendingUserInputOptionSelected,
  resolvePendingUserInputAnswer,
  type PendingUserInputAnswer,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import type { ThreadUserInputQuestion } from "@t3tools/client-runtime/state/thread-requests";
import { part as gtPart, plural, useGT } from "gt-react";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { ZenDock } from "./ZenDock";
import { ZenExternalLink } from "./ZenExternalLink";
import { ZenOption, type ZenOptionState } from "./ZenOption";
import { readOptionLabel } from "./zen.logic";

function optionState(
  question: ThreadUserInputQuestion,
  optionValue: string,
  draft: PendingUserInputDraftAnswer | undefined,
  sending: boolean,
  queued: boolean,
  answer: PendingUserInputAnswer | null | undefined,
): ZenOptionState {
  if (answer !== undefined) {
    const values = answer === null ? [] : typeof answer === "string" ? [answer] : answer;
    return values.includes(optionValue) ? "chosen" : "muted";
  }
  const picked = isPendingUserInputOptionSelected(question, draft, optionValue);
  if (sending) return picked ? "sending" : "idle";
  if (queued) return picked ? "queued" : "idle";
  return picked ? "picked" : "idle";
}

/** The plain labels of a question's options, without the recommendation mark. */
export function zenChoiceLabels(question: ThreadUserInputQuestion): ReadonlyArray<string> {
  return question.options.map((option) => readOptionLabel(option.label).label);
}

/** What a question's draft answers, in the words of the options. */
export function zenAnswerLabel(
  question: ThreadUserInputQuestion,
  draft: PendingUserInputDraftAnswer | undefined,
): string | null {
  const answer = resolvePendingUserInputAnswer(question, draft);
  if (answer === null) return null;
  const values = typeof answer === "string" ? [answer] : answer;
  return values
    .map((value) => {
      const option = question.options.find((entry) => (entry.value ?? entry.label) === value);
      return option === undefined ? value : readOptionLabel(option.label).label;
    })
    .join(", ");
}

export interface ZenBoxOption {
  readonly value: string;
  readonly label: string;
  /** The line under the label: what it costs, where it comes from. */
  readonly detail?: string | undefined;
  readonly recommended: boolean;
  readonly certainty: number | null;
  readonly state: ZenOptionState;
  readonly preview?: string | undefined;
  /** The listing behind the option, opened by its own button. */
  readonly url?: string | undefined;
}

/**
 * The question he is on, as the card's headline: its plain ask in full white, with its own facts
 * under it in grey. One question at a time; the options are in the dock.
 */
export function ZenQuestionAsk({
  ask,
  purpose = null,
  facts = [],
  phone,
}: {
  ask: string;
  /** What this question is for, a quiet line above the ask. */
  purpose?: string | null | undefined;
  facts?:
    | ReadonlyArray<{
        readonly label: string;
        readonly value: string;
        readonly url?: string | undefined;
      }>
    | undefined;
  phone: boolean;
}) {
  return (
    <div data-zen-ask-block="" className="flex flex-col gap-2">
      {purpose === null ? null : (
        <p
          data-zen-for=""
          className={cn("m-0 text-pretty text-muted-foreground", phone ? "text-base" : "text-sm")}
        >
          {purpose}
        </p>
      )}
      <h2
        data-zen-ask=""
        className={cn(
          "m-0 font-medium tracking-tight text-pretty text-foreground",
          phone ? "text-2xl leading-7.25" : "text-xl leading-snug",
        )}
      >
        {ask.replaceAll("**", "").replaceAll("`", "")}
      </h2>
      {facts.length > 0 ? (
        <ul
          className={cn(
            "m-0 grid list-none gap-0.5 p-0 text-muted-foreground",
            phone ? "text-base" : "text-sm",
          )}
        >
          {facts.map((fact) => (
            <li key={fact.label}>
              {fact.url === undefined ? (
                <span>{fact.label}</span>
              ) : (
                <ZenExternalLink url={fact.url}>{fact.label}</ZenExternalLink>
              )}{" "}
              <span className="text-foreground/80">{fact.value}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/** After the last answer: what he is about to send, each ask with the answer he gave. */
export function ZenQuestionReview({
  rows,
  phone,
}: {
  rows: ReadonlyArray<{ readonly id: string; readonly ask: string; readonly answer: string }>;
  phone: boolean;
}) {
  const gt = useGT();
  return (
    <div data-zen-review="" className="flex flex-col gap-3">
      <h2
        className={cn(
          "m-0 font-medium tracking-tight text-pretty text-foreground",
          phone ? "text-2xl leading-7.25" : "text-xl leading-snug",
        )}
      >
        {gt`Send your ${{ count: rows.length }} answers?`}
      </h2>
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {rows.map((row) => (
          <li key={row.id} className="flex flex-col">
            <span className={cn("text-muted-foreground", phone ? "text-base" : "text-sm")}>
              {row.ask}
            </span>
            <span className={cn("text-foreground", phone ? "text-base" : "text-sm")}>
              {row.answer}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The options of one question as radio rows on one left edge. */
export function ZenQuestionOptions({
  multiSelect,
  options,
  disabled,
  phone,
  threadRef,
  onPick,
  after,
  digitsDim = false,
  children,
}: {
  /** A reply is being typed: the digit keycaps dim. */
  digitsDim?: boolean;
  multiSelect: boolean;
  options: ReadonlyArray<ZenBoxOption>;
  disabled: boolean;
  phone: boolean;
  threadRef?: ScopedThreadRef | undefined;
  onPick: (value: string) => void;
  /** Under the options: the send of a lone multiple-choice question. */
  after?: ReactNode;
  /** Replaces the options: a free answer field, or the send button after the last answer. */
  children?: ReactNode;
}) {
  return (
    <div data-zen-options="" className="flex flex-col gap-1">
      {children ?? (
        <div className={cn("flex flex-col", phone && "overflow-hidden rounded-2xl bg-card")}>
          {options.map((option, index) => (
            <div key={option.value} className="min-w-0">
              <ZenOption
                index={index}
                label={option.label}
                description={option.detail}
                recommended={option.recommended}
                certainty={option.certainty}
                multiSelect={multiSelect}
                state={option.state}
                disabled={disabled}
                phone={phone}
                digitsDim={digitsDim}
                url={option.url}
                onSelect={() => onPick(option.value)}
              />
              {option.preview ? (
                <ChatMarkdown
                  text={option.preview}
                  cwd={undefined}
                  threadRef={threadRef}
                  lineBreaks
                  className="ps-10 pe-3 pb-1 text-xs text-muted-foreground"
                />
              ) : null}
            </div>
          ))}
        </div>
      )}
      {children === undefined ? after : null}
    </div>
  );
}

/**
 * The decisions of one message, one question at a time. `part="ask"` is the card's headline,
 * `part="options"` is what he taps, in the dock. Answering moves to the next question still
 * open; after the last answer one send replaces the options. Back returns to the previous
 * question with his answer shown.
 */
export function ZenQuestions({
  part,
  purposes,
  facts,
  optionUrls,
  questions,
  drafts,
  answers,
  sending,
  disabled,
  active,
  phone = false,
  threadRef,
  onToggle,
  onCustomAnswer,
  onSend,
  digitsDim = false,
  queued = false,
}: {
  part: "ask" | "options";
  digitsDim?: boolean;
  /** What each question is for, by question id; shown above its ask. */
  purposes?: Readonly<Record<string, string | null>> | undefined;
  /** What each question says under its ask, by question id. */
  facts?: Readonly<
    Record<
      string,
      ReadonlyArray<{
        readonly label: string;
        readonly value: string;
        readonly url?: string | undefined;
      }>
    >
  >;
  /** The listing behind each option, by question id and the option's value. */
  optionUrls?: Readonly<Record<string, Readonly<Record<string, string>>>> | undefined;
  questions: ReadonlyArray<ThreadUserInputQuestion>;
  drafts: Record<string, PendingUserInputDraftAnswer>;
  /** The answers the thread got elsewhere, when the request was answered while shown. */
  answers?: Record<string, PendingUserInputAnswer | null> | undefined;
  sending: boolean;
  disabled: boolean;
  /** The question he is on. */
  active: number;
  phone?: boolean;
  threadRef?: ScopedThreadRef | undefined;
  onToggle: (questionId: string, optionValue: string) => void;
  onCustomAnswer: (questionId: string, text: string) => void;
  onSend: () => void;
  /** The answer waits on this device until the machine is back. */
  queued?: boolean;
}) {
  const gt = useGT();
  const several = questions.length > 1;
  const index = Math.min(Math.max(0, active), questions.length - 1);
  const question = questions[index];
  if (question === undefined) return null;
  const answeredAll = questions.every(
    (entry) => resolvePendingUserInputAnswer(entry, drafts[entry.id]) !== null,
  );
  // Once every question is answered he reviews the answers instead of reading a question.
  if (
    part === "ask" &&
    several &&
    answeredAll &&
    index === questions.length - 1 &&
    answers === undefined
  )
    return (
      <ZenQuestionReview
        phone={phone}
        rows={questions.map((entry) => ({
          id: entry.id,
          ask: entry.question,
          answer: zenAnswerLabel(entry, drafts[entry.id]) ?? "",
        }))}
      />
    );
  if (part === "ask")
    return (
      <ZenQuestionAsk
        ask={question.question}
        purpose={purposes?.[question.id] ?? null}
        facts={facts?.[question.id]}
        phone={phone}
      />
    );
  const answered = questions.map(
    (entry) => resolvePendingUserInputAnswer(entry, drafts[entry.id]) !== null,
  );
  const answeredCount = answered.filter(Boolean).length;
  const locked = disabled || sending || answers !== undefined;
  const draft = drafts[question.id];
  const allAnswered = answeredCount === questions.length;
  const sendLabel = several
    ? gt`Send ${plural(
        { count: questions.length },
        {
          one: gtPart`${{ count: questions.length }} answer`,
          other: gtPart`${{ count: questions.length }} answers`,
        },
      )}`
    : gt`Send`;
  const sendButton = (
    <Button
      size={phone ? "xl" : "lg"}
      data-zen-primary=""
      className={phone ? "w-full" : undefined}
      disabled={locked || !allAnswered}
      onClick={onSend}
      title={gt`Send the answers to the thread`}
    >
      {sendLabel}
    </Button>
  );
  // After the last answer the send replaces the options; Back brings the options of an earlier one.
  const review = several && allAnswered && index === questions.length - 1 && answers === undefined;
  const needsSend = several || questions.some((entry) => entry.multiSelect);
  return (
    <ZenQuestionOptions
      multiSelect={question.multiSelect}
      disabled={locked}
      phone={phone}
      threadRef={threadRef}
      onPick={(value) => onToggle(question.id, value)}
      digitsDim={digitsDim}
      after={needsSend && answers === undefined && !several ? sendButton : undefined}
      options={question.options.map((option) => {
        const value = option.value ?? option.label;
        const read = readOptionLabel(option.label);
        return {
          value,
          label: read.label,
          detail: option.description,
          recommended: read.recommended,
          certainty: read.certainty,
          state: optionState(
            question,
            value,
            draft,
            sending,
            queued,
            answers === undefined ? undefined : (answers[question.id] ?? null),
          ),
          preview: option.preview,
          url: optionUrls?.[question.id]?.[value],
        };
      })}
    >
      {review ? (
        sendButton
      ) : several && question.allowCustomAnswer !== false && question.options.length === 0 ? (
        <ZenDock
          value={draft?.customAnswer ?? ""}
          onChange={(text) => onCustomAnswer(question.id, text)}
          onSubmit={onSend}
          placeholder={gt`Your answer`}
          label={gt`Answer to question ${{ number: index + 1 }}`}
          submitLabel={gt`Send all answers`}
          disabled={locked}
          lead
        />
      ) : undefined}
    </ZenQuestionOptions>
  );
}
