import { t3Platform } from "../platform/native.ts";
import { createCardsAtoms } from "@t3tools/client-runtime/state/attention-deck";
import {
  cardReviewOutboxFile,
  installCardReviewCapture,
} from "@t3tools/client-runtime/state/card-review-capture";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import * as Atom from "effect/reactivity/Atom";
import { appAtomRegistry } from "./registry.ts";
import { connectedEnvironmentIdsAtom } from "./threadList.ts";
import { serverEnvironment } from "./server.ts";
import { environmentThreadDetails, environmentThreadShells } from "./threads.ts";

const { cardsCountAtom, cardsDeckAtom, cardsFilteredCountAtom, cardReviewDeckAtom } =
  createCardsAtoms({
    threadShellsAtom: environmentThreadShells.threadShellsAtom,
    visibleTurnItemsAtom: environmentThreadDetails.visibleTurnItemsAtom,
    quietThreadAtom: environmentThreadDetails.quietThreadAtom,
    pendingRequestsAtom: environmentThreadDetails.pendingRequestsAtom,
  });

export { cardsCountAtom, cardsDeckAtom, cardsFilteredCountAtom };

export function installCardsReview() {
  return installCardReviewCapture({
    registry: appAtomRegistry,
    surface: "mobile-nitro",
    deckAtom: cardReviewDeckAtom,
    enabledEnvironments: Atom.make((get) =>
      get(connectedEnvironmentIdsAtom).filter(
        (id) =>
          get(serverEnvironment.configValueAtom(id))?.featureFlags?.cardReviewInbox === true &&
          get(serverEnvironment.recordCardReview.permissionAtom(id)),
      ),
    ),
    permittedSources: Atom.make(
      (get) =>
        new Set(
          get(connectedEnvironmentIdsAtom).filter(
            (id) => get(serverEnvironment.configValueAtom(id))?.featureFlags?.cardReview === true,
          ),
        ),
    ),
    storage: {
      load: async () => t3Platform().readDocumentFile(cardReviewOutboxFile),
      save: async (snapshot) => {
        await t3Platform().writeDocumentFile(cardReviewOutboxFile, snapshot);
      },
    },
    record: async (observation) =>
      (await runAtomCommand(appAtomRegistry, serverEnvironment.recordCardReview, observation))
        ._tag === "Success",
  });
}
