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

/**
 * The decisions of one message, sitting on the reply. The open question shows its options
 * numbered from 1 inside an outline; with several, every other question is one dimmed line that
 * opens on a click. One send answers them all.
 */
export function ZenQuestions({
  questions,
  drafts,
  answers,
  sending,
  disabled,
  active,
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
        const open = !several || index === active;
        const label = zenAnswerLabel(question, draft);
        // One unit per question, open or closed: the title row never moves, the options open under it.
        return (
          <section
            key={question.id}
            data-zen-question={question.id}
            data-zen-question-active={several && open ? "" : undefined}
            className={cn(
              "flex flex-col overflow-hidden rounded-xl border",
              several && open ? "border-primary/60" : "border-border/60",
              several && !open && "text-muted-foreground",
            )}
          >
            <button
              type="button"
              data-zen-question-line={question.id}
              data-zen-question-title=""
              disabled={!several || answers !== undefined}
              onClick={() => onActive(index)}
              className="grid grid-cols-[1.25rem_minmax(0,1fr)_auto] items-start gap-2.5 px-3 py-2.5 text-start text-sm outline-none enabled:hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            >
              <span className="mt-px grid size-5 place-items-center" aria-hidden>
                {label === null ? null : <CheckIcon className="size-4" />}
              </span>
              <span className={cn("min-w-0", open ? "text-foreground" : "truncate")}>
                {question.question.replaceAll("**", "").replaceAll("`", "")}
              </span>
              {several && !open ? (
                <span className="max-w-40 truncate">{label ?? gt`Not answered`}</span>
              ) : null}
            </button>
            {open && question.options.length > 0 ? (
              <div className="flex flex-col pb-1.5">
                {question.options.map((option, optionIndex) => {
                  const value = option.value ?? option.label;
                  const read = readOptionLabel(option.label);
                  return (
                    <div key={value} className="min-w-0">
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
                          className="ps-10 pe-3 pb-1 text-xs text-muted-foreground"
                        />
                      ) : null}
                    </div>
                  );
                })}
              </div>
            ) : null}
            {open &&
            several &&
            question.allowCustomAnswer !== false &&
            question.options.length === 0 ? (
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
          </section>
        );
      })}
      {needsSend && answers === undefined ? (
        <div className="flex items-center">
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
        </div>
      ) : null}
    </div>
  );
}
