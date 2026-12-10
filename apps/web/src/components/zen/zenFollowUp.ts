import { RunId, type OrchestrationV2ZenFollowUp } from "@t3tools/contracts";

const ABOUT_LIMIT = 200;

/** What a follow-up is about: the ask of a decision card, else the card's title, in 200 characters. */
export function zenFollowUpAbout(title: string, ask: string | null): string {
  return (ask ?? title).trim().slice(0, ABOUT_LIMIT);
}

/**
 * The card a follow-up is asked from, as the dispatch carries it: the card's run, the open
 * decision when the card asks one, and what it is about.
 */
export function zenFollowUpMarker(input: {
  readonly runId: string;
  readonly decideItemId: string | null;
  readonly title: string;
  readonly ask: string | null;
}): OrchestrationV2ZenFollowUp {
  return {
    runId: RunId.make(input.runId),
    ...(input.decideItemId === null ? {} : { itemId: input.decideItemId }),
    about: zenFollowUpAbout(input.title, input.ask),
  };
}
