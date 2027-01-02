import { useAtomValue } from "@effect/atom-react";
import {
  cardsCountAtom,
  cardsFilteredCountAtom,
  globalCardsDeckAtom,
} from "~/state/attention-deck";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { AttentionDeckFilter } from "@t3tools/client-runtime/state/attention-deck";
import { useGT } from "gt-react";
import { LayersIcon } from "lucide-react";
import { lazy, Suspense, use, useState } from "react";
import { Button } from "../ui/button";
import { useNavigate } from "@tanstack/react-router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { useThreadRouteTarget } from "~/hooks/useThreadRouteTarget";
import { desktopCardsStore, filterDesktopCards } from "~/state/desktopCards";
import { buildThreadRouteParams } from "~/threadRoutes";
import { OwnerWindowContext } from "~/lib/ownerWindow";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";

const AttentionDeckDialog = lazy(() => import("./AttentionDeck"));

export function AttentionDeckButton({
  scope,
  filter,
  initialOpen = false,
}: {
  scope?: ScopedThreadRef;
  filter?: AttentionDeckFilter | undefined;
  initialOpen?: boolean;
}) {
  const gt = useGT();
  const ownerWindow = use(OwnerWindowContext);
  const desktop = useMediaQuery("lg") && (!ownerWindow || ownerWindow === globalThis.window);
  const target = useThreadRouteTarget();
  const inlineScope =
    desktop &&
    target?.kind === "server" &&
    scope !== undefined &&
    scopedThreadKey(target.threadRef) === scopedThreadKey(scope);
  const [open, setOpen] = useState(initialOpen && !inlineScope);
  const navigate = useNavigate();
  const showCards = () => {
    if (inlineScope) {
      desktopCardsStore.setState({ open: true });
      return;
    }
    if (desktop && !scope) {
      const { filter } = desktopCardsStore.getState();
      const deck = appAtomRegistry.get(globalCardsDeckAtom);
      const first = filterDesktopCards(deck.items, filter).find((card) => !card.snoozed);
      if (first) {
        desktopCardsStore.setState({ open: true });
        void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(first) });
        return;
      }
      if (target?.kind === "server") {
        desktopCardsStore.setState({ open: true });
        return;
      }
    }
    setOpen(true);
  };
  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        title={gt`Cards`}
        aria-label={scope ? gt`Cards` : undefined}
        onClick={showCards}
      >
        <LayersIcon />
        {scope ? gt`Cards` : <CardsCount filter={filter} />}
      </Button>
      {open ? (
        <Suspense fallback={<span role="status">{gt`Loading…`}</span>}>
          <AttentionDeckDialog
            {...(scope ? { scope } : {})}
            filter={filter}
            onClose={() => setOpen(false)}
          />
        </Suspense>
      ) : null}
    </>
  );
}

function CardsCount({ filter }: { filter: AttentionDeckFilter | undefined }) {
  const atom = filter ? cardsFilteredCountAtom(filter) : cardsCountAtom;
  const count = useAtomValue(atom);
  const gt = useGT();
  return (
    <span className="tabular-nums">
      <span className="sr-only">{gt`Cards`} </span>
      {count ?? "…"}
    </span>
  );
}
