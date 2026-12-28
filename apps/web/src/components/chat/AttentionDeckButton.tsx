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
        size={scope ? "sm" : "icon-sm"}
        variant="ghost"
        title={gt`Cards`}
        aria-label={gt`Cards`}
        onClick={() => setOpen(true)}
      >
        <LayersIcon />
        {scope ? gt`Cards` : null}
      </Button>
      {open ? (
        <Suspense fallback={<span role="status">{gt`Loading…`}</span>}>
          <AttentionDeckDialog {...(scope ? { scope } : {})} onClose={() => setOpen(false)} />
        </Suspense>
      ) : null}
    </>
  );
}
