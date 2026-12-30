import { useGT } from "gt-react";
import { ReplyIcon } from "lucide-react";
import type { CardAnswerContext } from "@t3tools/contracts/cardAnswer";

/** The question a card's answer settles, quoted above the words the user gave. */
export function CardAnswerQuote({ context }: { context: CardAnswerContext }) {
  const gt = useGT();
  const topic = context.openItem?.title?.trim();
  return (
    <figure
      className="m-0 mb-2 flex min-w-0 items-start gap-1.5 border-b border-border/50 pb-2 text-xs text-muted-foreground"
      data-card-answer-quote=""
    >
      <ReplyIcon aria-hidden className="mt-0.5 size-3 shrink-0 -scale-x-100" />
      <figcaption className="flex min-w-0 flex-col gap-0.5">
        <span className="sr-only">{gt`Answer to the question`}</span>
        {topic ? <span className="truncate font-medium text-foreground/80">{topic}</span> : null}
        <blockquote className="m-0 line-clamp-3 wrap-anywhere">{context.question}</blockquote>
      </figcaption>
    </figure>
  );
}
