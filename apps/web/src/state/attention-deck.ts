import { createCardsAtoms } from "@t3tools/client-runtime/state/attention-deck";
import { environmentThreadDetails, environmentThreadShells } from "./threads";

export const { cardsCountAtom, cardsDeckAtom } = createCardsAtoms({
  threadShellsAtom: environmentThreadShells.threadShellsAtom,
  visibleTurnItemsAtom: environmentThreadDetails.visibleTurnItemsAtom,
  quietThreadAtom: environmentThreadDetails.quietThreadAtom,
  pendingRequestsAtom: environmentThreadDetails.pendingRequestsAtom,
});

export const globalCardsDeckAtom = cardsDeckAtom();
