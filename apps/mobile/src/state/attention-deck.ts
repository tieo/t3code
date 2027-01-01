import { writeFileAtomically } from "../lib/atomic-file";
import { createCardsAtoms } from "@t3tools/client-runtime/state/attention-deck";
import {
  cardReviewOutboxFile,
  installCardReviewCapture,
} from "@t3tools/client-runtime/state/card-review-capture";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import * as Atom from "effect/reactivity/Atom";
import { appAtomRegistry } from "./atom-registry";
import { connectedEnvironmentIdsAtom } from "./presentation";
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

export function installCardsReview() {
  return installCardReviewCapture({
    registry: appAtomRegistry,
    surface: "mobile",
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
      load: async () => {
        const { File, Paths } = await import("expo-file-system");
        const file = new File(Paths.document, cardReviewOutboxFile);
        return file.exists ? file.text() : null;
      },
      save: async (snapshot) => {
        const { File, Paths } = await import("expo-file-system");
        await writeFileAtomically(new File(Paths.document, cardReviewOutboxFile), snapshot);
      },
    },
    record: async (observation) =>
      (await runAtomCommand(appAtomRegistry, serverEnvironment.recordCardReview, observation))
        ._tag === "Success",
  });
}
