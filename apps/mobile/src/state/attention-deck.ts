import {
  createAttentionCountAtom,
  createAttentionDeckAtom,
} from "@t3tools/client-runtime/state/attention-deck";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { environmentThreadDetails, environmentThreadShells } from "./threads";

const sources = {
  threadShellsAtom: environmentThreadShells.threadShellsAtom,
  quietThreadAtom: environmentThreadDetails.quietThreadAtom,
  pendingRequestsAtom: environmentThreadDetails.pendingRequestsAtom,
};
const globalDeck = createAttentionDeckAtom(sources);

export function cardsDeckAtom(scope?: ScopedThreadRef) {
  return scope ? createAttentionDeckAtom({ ...sources, scope }) : globalDeck;
}

export const cardsCountAtom = createAttentionCountAtom(globalDeck);
