import { createCardsAtoms } from "@t3tools/client-runtime/state/attention-deck";
import {
  cardReviewOutboxFile,
  installCardReviewCapture,
} from "@t3tools/client-runtime/state/card-review-capture";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import * as Atom from "effect/reactivity/Atom";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentSummaries } from "./presentation";
import { serverEnvironment } from "./server";
import { environmentThreadDetails, environmentThreadShells } from "./threads";

const { cardsCountAtom, cardsDeckAtom, cardsFilteredCountAtom, cardReviewDeckAtom } =
  createCardsAtoms({
    threadShellsAtom: environmentThreadShells.threadShellsAtom,
    visibleTurnItemsAtom: environmentThreadDetails.visibleTurnItemsAtom,
    quietThreadAtom: environmentThreadDetails.quietThreadAtom,
    pendingRequestsAtom: environmentThreadDetails.pendingRequestsAtom,
  });

export { cardsCountAtom, cardsDeckAtom, cardsFilteredCountAtom };

export function installCardsReview(surface: "web" | "desktop") {
  return installCardReviewCapture({
    registry: appAtomRegistry,
    surface,
    deckAtom: cardReviewDeckAtom,
    enabledEnvironments: Atom.make((get) =>
      get(environmentSummaries.connectedEnvironmentIdsAtom).filter(
        (id) =>
          get(serverEnvironment.configValueAtom(id))?.featureFlags?.cardReviewInbox === true &&
          get(serverEnvironment.recordCardReview.permissionAtom(id)),
      ),
    ),
    permittedSources: Atom.make(
      (get) =>
        new Set(
          get(environmentSummaries.connectedEnvironmentIdsAtom).filter(
            (id) => get(serverEnvironment.configValueAtom(id))?.featureFlags?.cardReview === true,
          ),
        ),
    ),
    storage: {
      load: async () => window.localStorage.getItem(cardReviewOutboxFile),
      save: async (snapshot) => window.localStorage.setItem(cardReviewOutboxFile, snapshot),
    },
    record: async (observation) =>
      (await runAtomCommand(appAtomRegistry, serverEnvironment.recordCardReview, observation))
        ._tag === "Success",
  });
}

export const globalCardsDeckAtom = cardsDeckAtom();
