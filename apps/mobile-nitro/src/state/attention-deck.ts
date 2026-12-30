import { createCardsAtoms } from "@t3tools/client-runtime/state/attention-deck";
import { environmentThreadDetails, environmentThreadShells } from "./threads.ts";

export const { cardsCountAtom, cardsDeckAtom, cardsFilteredCountAtom } = createCardsAtoms({
  threadShellsAtom: environmentThreadShells.threadShellsAtom,
  visibleTurnItemsAtom: environmentThreadDetails.visibleTurnItemsAtom,
  quietThreadAtom: environmentThreadDetails.quietThreadAtom,
  pendingRequestsAtom: environmentThreadDetails.pendingRequestsAtom,
});
