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
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { ZenDock } from "./ZenDock";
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
 * One question as one unit, open or closed: its plain ask in the title row, which never moves,
 * its own facts under it in grey, and the options as rows with one left edge under those. A
 * closed box shows its answer, or that it has none, and opens on a click.
 */
export function ZenQuestionBox({
  id,
  ask,
  facts = [],
  open,
  focusable,
  answerLabel,
  multiSelect,
  options,
  disabled,
  phone,
  threadRef,
  onOpen,
  onPick,
  children,
}: {
  id: string;
  ask: string;
  facts?: ReadonlyArray<{ readonly label: string; readonly value: string }>;
  open: boolean;
  /** One of several, so a click on the title opens it. */
  focusable: boolean;
  answerLabel: string | null;
  multiSelect: boolean;
  options: ReadonlyArray<ZenBoxOption>;
  disabled: boolean;
  phone: boolean;
  threadRef?: ScopedThreadRef | undefined;
  onOpen: () => void;
  onPick: (value: string) => void;
  /** A free answer field for a question with no options. */
  children?: ReactNode;
}) {
  const gt = useGT();
  return (
    <section
      data-zen-question={id}
      data-zen-question-active={focusable && open ? "" : undefined}
      className={cn(
        "flex flex-col overflow-hidden",
        phone ? "rounded-2xl bg-card" : "rounded-xl border",
        focusable && open
          ? phone
            ? "ring-1 ring-primary"
            : "border-primary/60"
          : !phone && "border-border/60",
        focusable && !open && "text-muted-foreground",
      )}
    >
      <button
        type="button"
        data-zen-question-line={id}
        data-zen-question-title=""
        disabled={!focusable || disabled}
        onClick={onOpen}
        className={cn(
          "grid grid-cols-[1.25rem_minmax(0,1fr)_auto] items-start gap-2.5 px-3 text-start outline-none enabled:hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
          phone ? "py-3 text-base leading-5.75" : "py-2.5 text-sm",
        )}
      >
        <span className="mt-px grid size-5 place-items-center" aria-hidden>
          {answerLabel === null ? null : <CheckIcon className="size-4" />}
        </span>
        <span className={cn("min-w-0", open ? "text-foreground" : "truncate")}>
          {ask.replaceAll("**", "").replaceAll("`", "")}
        </span>
        {focusable && !open ? (
          <span className="max-w-40 truncate">{answerLabel ?? gt`Not answered`}</span>
        ) : null}
      </button>
      {open && facts.length > 0 ? (
        <ul
          className={cn(
            "m-0 grid list-none gap-0.5 ps-10 pe-3 pb-2.5 p-0 text-muted-foreground",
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
      {open && options.length > 0 ? (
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
      ) : null}
      {open ? children : null}
    </section>
  );
}

/**
 * The decisions of one message, sitting on the reply, one box per question. The open question
 * shows its options numbered from 1; with several, every other question is a closed box that
 * opens on a click. One send answers them all.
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
  /** The open question. */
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
  const several = questions.length > 1;
  const answered = questions.map(
    (question) => resolvePendingUserInputAnswer(question, drafts[question.id]) !== null,
  );
  const answeredCount = answered.filter(Boolean).length;
  const needsSend = several || questions.some((question) => question.multiSelect);
  const locked = disabled || sending || answers !== undefined;
  return (
    <div data-zen-questions="" className="flex flex-col gap-2">
      {questions.map((question, index) => {
        const draft = drafts[question.id];
        return (
          <ZenQuestionBox
            key={question.id}
            id={question.id}
            ask={question.question}
            open={!several || index === active}
            focusable={several}
            answerLabel={zenAnswerLabel(question, draft)}
            multiSelect={question.multiSelect}
            disabled={locked}
            phone={phone}
            threadRef={threadRef}
            onOpen={() => onActive(index)}
            onPick={(value) => onToggle(question.id, value)}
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
            {several && question.allowCustomAnswer !== false && question.options.length === 0 ? (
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
            ) : null}
          </ZenQuestionBox>
        );
      })}
      {needsSend && answers === undefined ? (
        <div className="flex items-center">
          <Button
            size={phone ? "xl" : "lg"}
            data-zen-primary=""
            className={phone ? "w-full" : undefined}
            disabled={locked || answeredCount < questions.length}
            onClick={onSend}
            title={gt`Send the answers to the thread`}
          >
            {several
              ? gt`Send ${plural(
                  { count: questions.length },
                  {
                    one: gtPart`${{ count: questions.length }} answer`,
                    other: gtPart`${{ count: questions.length }} answers`,
                  },
                )}`
              : gt`Send`}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
