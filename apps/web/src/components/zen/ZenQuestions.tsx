import type { ScopedThreadRef } from "@t3tools/contracts";
import {
  isPendingUserInputOptionSelected,
  resolvePendingUserInputAnswer,
  type PendingUserInputAnswer,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import type { ThreadUserInputQuestion } from "@t3tools/client-runtime/state/thread-requests";
import { part as gtPart, plural, useGT } from "gt-react";
import { CheckIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { cn } from "~/lib/utils";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { ZenDock } from "./ZenDock";
import { ZenOption, type ZenOptionState } from "./ZenOption";
import { readOptionLabel } from "./zen.logic";
import { zenTabLabel } from "./zenKeys";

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
}

/**
 * One question: its plain ask, its own facts under it in grey, and the options as rows on one
 * left edge.
 */
export function ZenQuestionBox({
  id,
  ask,
  facts = [],
  answered,
  multiSelect,
  options,
  disabled,
  phone,
  threadRef,
  onPick,
  children,
}: {
  id: string;
  ask: string;
  facts?: ReadonlyArray<{ readonly label: string; readonly value: string }>;
  answered: boolean;
  multiSelect: boolean;
  options: ReadonlyArray<ZenBoxOption>;
  disabled: boolean;
  phone: boolean;
  threadRef?: ScopedThreadRef | undefined;
  onPick: (value: string) => void;
  /** Replaces the options: a free answer field, or the send button after the last answer. */
  children?: ReactNode;
}) {
  return (
    <section
      data-zen-question={id}
      className={cn(
        "flex flex-col overflow-hidden",
        phone ? "rounded-2xl bg-card" : "rounded-xl border border-border/60",
      )}
    >
      <div
        data-zen-question-title=""
        className={cn(
          "grid grid-cols-[1.25rem_minmax(0,1fr)] items-start gap-2.5 px-3 text-foreground",
          phone ? "py-3 text-base leading-5.75" : "py-2.5 text-sm",
        )}
      >
        <span className="mt-px grid size-5 place-items-center" aria-hidden>
          {answered ? <CheckIcon className="size-4" /> : null}
        </span>
        <span className="min-w-0">{ask.replaceAll("**", "").replaceAll("`", "")}</span>
      </div>
      {facts.length > 0 ? (
        <ul
          className={cn(
            "m-0 grid list-none gap-0.5 p-0 ps-10 pe-3 pb-2.5 text-muted-foreground",
            phone ? "text-sm" : "text-xs",
          )}
        >
          {facts.map((fact) => (
            <li key={fact.label}>
              <span>{fact.label}</span> <span className="text-foreground/80">{fact.value}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {children ?? (
        <div className={cn("flex flex-col pb-1.5", phone && "border-t border-border/40")}>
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
    </section>
  );
}

/** One short tab per question, on one line that scrolls sideways; answered ones carry a check. */
export function ZenQuestionTabs({
  tabs,
  active,
  onSelect,
}: {
  tabs: ReadonlyArray<{ readonly id: string; readonly label: string; readonly answered: boolean }>;
  active: number;
  onSelect: (index: number) => void;
}) {
  const gt = useGT();
  return (
    <div
      role="tablist"
      aria-label={gt`Questions`}
      data-zen-tabs=""
      className="-mx-1 flex flex-nowrap gap-1 overflow-x-auto px-1 pb-1 whitespace-nowrap"
    >
      {tabs.map((tab, index) => (
        <button
          key={tab.id}
          type="button"
          role="tab"
          aria-selected={index === active}
          data-zen-tab={tab.id}
          data-answered={tab.answered ? "" : undefined}
          onClick={() => onSelect(index)}
          className={cn(
            "inline-flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
            index === active
              ? "bg-foreground/12 text-foreground"
              : "text-muted-foreground hover:bg-accent hover:text-foreground",
          )}
        >
          {tab.answered ? <CheckIcon className="size-3.5" aria-hidden /> : null}
          {tab.label}
        </button>
      ))}
    </div>
  );
}

/**
 * The decisions of one message, part of the card, one question at a time: with several, a row
 * of short tabs under the title picks the question, and only its options show. Answering moves
 * to the next question still open; after the last answer one send replaces the options.
 */
export function ZenQuestions({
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
  onActive,
  queued = false,
}: {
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
  onActive: (index: number) => void;
  /** The answer waits on this device until the machine is back. */
  queued?: boolean;
}) {
  const gt = useGT();
  const [revisiting, setRevisiting] = useState(false);
  const several = questions.length > 1;
  const answered = questions.map(
    (question) => resolvePendingUserInputAnswer(question, drafts[question.id]) !== null,
  );
  const answeredCount = answered.filter(Boolean).length;
  const needsSend = several || questions.some((question) => question.multiSelect);
  const locked = disabled || sending || answers !== undefined;
  const index = Math.min(Math.max(0, active), questions.length - 1);
  const question = questions[index];
  if (question === undefined) return null;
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
  // After the last answer the send replaces the options, until he opens a tab to change one.
  const review = several && allAnswered && !revisiting && answers === undefined;
  return (
    <div data-zen-questions="" className="flex flex-col gap-2">
      {several ? (
        <ZenQuestionTabs
          tabs={questions.map((entry, at) => ({
            id: entry.id,
            label: zenTabLabel(entry.header, entry.question),
            answered: answered[at]!,
          }))}
          active={index}
          onSelect={(at) => {
            setRevisiting(true);
            onActive(at);
          }}
        />
      ) : null}
      <ZenQuestionBox
        key={question.id}
        id={question.id}
        ask={question.question}
        answered={answered[index]!}
        multiSelect={question.multiSelect}
        disabled={locked}
        phone={phone}
        threadRef={threadRef}
        onPick={(value) => {
          setRevisiting(false);
          onToggle(question.id, value);
        }}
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
          };
        })}
      >
        {review ? (
          <div className="px-3 pt-1 pb-3">{sendButton}</div>
        ) : several && question.allowCustomAnswer !== false && question.options.length === 0 ? (
          <div className="px-3 pb-3">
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
          </div>
        ) : undefined}
      </ZenQuestionBox>
      {needsSend && answers === undefined && !review && !several ? (
        <div className="flex items-center">{sendButton}</div>
      ) : null}
    </div>
  );
}
