import type { ScopedThreadRef } from "@t3tools/contracts";
import type { ZenItem as ZenQueueItem } from "@t3tools/client-runtime/state/zen-queue";

import { ZenDigestBody } from "./ZenCardParts";
import { ZenQuestions } from "./ZenQuestions";
import type { ZenDigestQuestion, ZenDigestView } from "./zenDigest.logic";
import {
  zenDigestAsQuestions,
  zenDigestDrafts,
  zenPickDigestChoice,
  zenSendDigestDecision,
} from "./zenDigestDecision";
import { useZenStore } from "./zenStore";

/**
 * What a card shows of its digest. A card with questions shows only the one he is on: its
 * purpose, its ask and its facts. Anything else shows the digest's title and evidence.
 */
export function ZenDigestContent({
  view,
  questions,
  item,
  online,
  phone,
  threadRef,
  onOpenFull,
}: {
  view: ZenDigestView;
  questions: ReadonlyArray<ZenDigestQuestion>;
  item: ZenQueueItem;
  online: boolean;
  phone: boolean;
  threadRef: ScopedThreadRef;
  onOpenFull: () => void;
}) {
  // A card that asks shows only the question he is on; nothing else of the digest.
  if (questions.length > 0)
    return (
      <ZenDigestDecisionItem
        part="ask"
        item={item}
        questions={questions}
        online={online}
        phone={phone}
        threadRef={threadRef}
      />
    );
  return (
    <>
      {view.followUpOf === null ? null : <ZenEarlierCard earlier={view.followUpOf} />}
      <ZenDigestBody phone={phone} view={view} threadRef={threadRef} onOpenFull={onOpenFull} />
    </>
  );
}

/** The questions of a digest as the card shows them; a pick sends its label as his reply. */
export function ZenDigestDecisionItem({
  part,
  item,
  questions,
  online,
  phone,
  threadRef,
}: {
  part: "ask" | "options";
  item: ZenQueueItem;
  questions: ReadonlyArray<ZenDigestQuestion>;
  online: boolean;
  phone: boolean;
  threadRef: ScopedThreadRef;
}) {
  const state = useZenStore((value) => value.digestPicks[item.key]);
  const typing = useZenStore((value) => (value.machine.dock[item.key] ?? "").length > 0);
  const picks = state?.picks ?? {};
  const firstOpen = questions.findIndex((question) => picks[question.id] === undefined);
  return (
    <ZenQuestions
      part={part}
      phone={phone}
      digitsDim={typing}
      facts={Object.fromEntries(questions.map((question) => [question.id, question.facts]))}
      optionUrls={Object.fromEntries(
        questions.map((question) => [
          question.id,
          Object.fromEntries(
            question.choices.flatMap((choice) =>
              choice.url === undefined ? [] : [[choice.label, choice.url]],
            ),
          ),
        ]),
      )}
      purposes={Object.fromEntries(questions.map((question) => [question.id, question.purpose]))}
      questions={zenDigestAsQuestions(questions)}
      drafts={zenDigestDrafts(picks)}
      sending={false}
      disabled={!online}
      active={state?.active ?? (firstOpen === -1 ? questions.length - 1 : firstOpen)}
      threadRef={threadRef}
      onToggle={(questionId, value) => zenPickDigestChoice(item, questions, questionId, value)}
      onCustomAnswer={() => {}}
      onSend={() => zenSendDigestDecision(item, questions, picks)}
    />
  );
}

/** The card a follow-up was asked from, quiet above its answer: its title and its headlines. */
function ZenEarlierCard({ earlier }: { earlier: NonNullable<ZenDigestView["followUpOf"]> }) {
  return (
    <div data-zen-earlier="" className="flex flex-col gap-1 text-sm text-muted-foreground">
      {earlier.title === undefined ? null : (
        <p className="m-0 text-foreground/80">{earlier.title}</p>
      )}
      {earlier.headlines.map((headline) => (
        <p key={headline} className="m-0">
          {headline}
        </p>
      ))}
    </div>
  );
}
