import type { ScopedThreadRef } from "@t3tools/contracts";
import {
  isPendingUserInputOptionSelected,
  resolvePendingUserInputAnswer,
  type PendingUserInputAnswer,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import type { ThreadUserInputQuestion } from "@t3tools/client-runtime/state/thread-requests";
import { part as gtPart, plural, useGT } from "gt-react";

import { cn } from "~/lib/utils";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ZenDock } from "./ZenDock";
import { ZenOption, type ZenOptionState } from "./ZenOption";
import { readOptionLabel } from "./zen.logic";

function ZenQuestionTitle({
  text,
  number,
  threadRef,
  side,
}: {
  text: string;
  number: number | null;
  threadRef?: ScopedThreadRef | undefined;
  side: boolean;
}) {
  return (
    <h2 className="m-0 flex gap-2.5">
      {number !== null ? (
        <span className="mt-[0.3em] grid size-6 shrink-0 place-items-center rounded-full bg-muted text-xs font-medium text-muted-foreground tabular-nums">
          {number}
        </span>
      ) : null}
      <ChatMarkdown
        text={text}
        cwd={undefined}
        threadRef={threadRef}
        lineBreaks
        // ChatMarkdown sets body text size; a question reads as the heading of its item.
        className={cn(
          "min-w-0 leading-snug font-medium tracking-tight text-pretty text-foreground [@media(max-height:700px)]:text-xl [&_p]:m-0",
          // Beside a page the question shares a narrow column with its words.
          side ? "text-2xl" : "text-xl sm:text-2xl lg:text-display",
        )}
      />
    </h2>
  );
}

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

/**
 * One message's questions. All show together, so one send answers them; with `part` set
 * (the phone), only that question shows and the dots say which are answered.
 */
export function ZenQuestions({
  questions,
  drafts,
  answers,
  sending,
  disabled,
  part,
  threadRef,
  onToggle,
  onCustomAnswer,
  onSend,
  onPart,
  side = false,
  queued = false,
}: {
  questions: ReadonlyArray<ThreadUserInputQuestion>;
  drafts: Record<string, PendingUserInputDraftAnswer>;
  /** The answers the thread got elsewhere, when the request was answered while shown. */
  answers?: Record<string, PendingUserInputAnswer | null> | undefined;
  sending: boolean;
  disabled: boolean;
  part: number | null;
  threadRef?: ScopedThreadRef | undefined;
  onToggle: (questionId: string, optionValue: string) => void;
  onCustomAnswer: (questionId: string, text: string) => void;
  onSend: () => void;
  onPart?: ((part: number) => void) | undefined;
  /** Shown in the narrow column beside a page. */
  side?: boolean;
  /** The answer waits on this device until the machine is back. */
  queued?: boolean;
}) {
  const gt = useGT();
  const several = questions.length > 1;
  const shown = part === null ? questions : questions.slice(part, part + 1);
  const answered = questions.map(
    (question) => resolvePendingUserInputAnswer(question, drafts[question.id]) !== null,
  );
  const answeredCount = answered.filter(Boolean).length;
  const needsSend = several || questions.some((question) => question.multiSelect);
  const locked = disabled || sending || answers !== undefined;
  return (
    <div className="flex flex-col gap-9 [@media(max-height:700px)]:gap-6">
      {shown.map((question) => {
        const index = questions.indexOf(question);
        const draft = drafts[question.id];
        return (
          <section
            key={question.id}
            data-zen-question={question.id}
            className="flex flex-col gap-4 lg:gap-5"
          >
            <ZenQuestionTitle
              text={question.question}
              number={several ? index + 1 : null}
              side={side}
              threadRef={threadRef}
            />
            {question.options.length > 0 ? (
              <div
                className={cn(
                  "grid gap-2",
                  // Two short options sit side by side on a wide screen.
                  question.options.length === 2 &&
                    question.options.every(
                      (option) =>
                        option.label.length <= 28 &&
                        !option.description &&
                        !readOptionLabel(option.label).recommended,
                    ) &&
                    "sm:grid-cols-2",
                )}
              >
                {question.options.map((option, optionIndex) => {
                  const value = option.value ?? option.label;
                  const read = readOptionLabel(option.label);
                  return (
                    <div key={value}>
                      <ZenOption
                        index={optionIndex}
                        label={read.label}
                        description={option.description}
                        recommended={read.recommended}
                        certainty={read.certainty}
                        multiSelect={question.multiSelect}
                        state={optionState(
                          question,
                          value,
                          draft,
                          sending,
                          queued,
                          answers === undefined ? undefined : (answers[question.id] ?? null),
                        )}
                        disabled={locked}
                        onSelect={() => onToggle(question.id, value)}
                      />
                      {option.preview ? (
                        <ChatMarkdown
                          text={option.preview}
                          cwd={undefined}
                          threadRef={threadRef}
                          lineBreaks
                          className="px-4 pt-1.5 pb-1 text-xs text-muted-foreground"
                        />
                      ) : null}
                    </div>
                  );
                })}
              </div>
            ) : null}
            {several && question.allowCustomAnswer !== false && question.options.length === 0 ? (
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
            ) : null}
          </section>
        );
      })}
      {needsSend && answers === undefined ? (
        <div className="flex items-center gap-3.5">
          <Button
            size="lg"
            data-zen-primary=""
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
          {several ? (
            <span
              className="flex"
              role="group"
              aria-label={gt`${{ answered: answeredCount }} of ${{ total: questions.length }} answered`}
            >
              {answered.map((done, index) => (
                <SharedTooltipTrigger
                  key={questions[index]!.id}
                  label={gt`Show question ${{ number: index + 1 }}`}
                  disabled={onPart === undefined}
                  render={
                    <button
                      type="button"
                      disabled={onPart === undefined}
                      aria-current={part === index}
                      aria-label={gt`Question ${{ number: index + 1 }}`}
                      onClick={() => onPart?.(index)}
                      className="grid size-6 place-items-center rounded-full disabled:cursor-default"
                    />
                  }
                >
                  <i
                    className={cn(
                      "size-2 rounded-full",
                      done ? "bg-success" : "bg-border",
                      part === index && "ring-2 ring-foreground/40",
                    )}
                  />
                </SharedTooltipTrigger>
              ))}
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
