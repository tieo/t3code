import { useAtomValue } from "@effect/atom-react";
import { cardsCountAtom } from "~/state/attention-deck";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";
import { LayersIcon } from "lucide-react";
import { lazy, Suspense, useState } from "react";
import { Button } from "../ui/button";

const AttentionDeckDialog = lazy(() => import("./AttentionDeck"));

export function AttentionDeckButton({
  scope,
  initialOpen = false,
}: {
  scope?: ScopedThreadRef;
  initialOpen?: boolean;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(initialOpen);
  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        title={gt`Cards`}
        aria-label={scope ? gt`Cards` : undefined}
        onClick={() => setOpen(true)}
      >
        <LayersIcon />
        {scope ? gt`Cards` : <CardsCount />}
      </Button>
      {open ? (
        <Suspense fallback={<span role="status">{gt`Loading…`}</span>}>
          <AttentionDeckDialog {...(scope ? { scope } : {})} onClose={() => setOpen(false)} />
        </Suspense>
      ) : null}
    </>
  );
}

function CardsCount() {
  const count = useAtomValue(cardsCountAtom);
  const gt = useGT();
  return (
    <span className="tabular-nums">
      <span className="sr-only">{gt`Cards`} </span>
      {count ?? "…"}
    </span>
  );
}
