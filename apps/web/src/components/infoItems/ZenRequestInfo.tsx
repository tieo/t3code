import { requestInfo } from "@t3tools/client-runtime/state/info-items";
import type { ZenOpenItem } from "@t3tools/client-runtime/state/zen-queue";

import {
  InfoInferredTag,
  InfoNeed,
  InfoNotAResultButton,
  InfoResultNote,
  InfoTick,
  InfoTime,
  InfoTurnEnded,
  SeenMeter,
} from "./InfoItemParts";
import { useInfoItems } from "./useInfoItems";
import { useSeen } from "./useSeen";

/** What agents reported on one of the user's requests, inside its Zen card. */
export function ZenRequestInfo({ openItem }: { openItem: ZenOpenItem }) {
  const { items, turnEnds } = useInfoItems();
  const info = requestInfo({
    environmentId: openItem.environmentId,
    itemId: openItem.itemId,
    ownerThreadId: openItem.blockedOnThreadId ?? openItem.askerThreadId,
    lastActivityAt: openItem.lastProgressAt ?? openItem.createdAt,
    items,
    turnEnds,
  });
  const result = info.result;
  const tracker = useSeen(result);
  if (result === null && info.needs.length === 0 && info.turnEnded === null) return null;
  const inferred = result?.source === "inferred";
  return (
    <div className="flex flex-col gap-3">
      {result !== null ? (
        <>
          <InfoResultNote item={result} dim={false} large attach={tracker.attach} />
          {inferred && result.state !== "done" ? (
            <div className="ps-8">
              <InfoNotAResultButton item={result} />
            </div>
          ) : null}
          <div className="flex items-center gap-2.5 text-sm text-muted-foreground">
            <SeenMeter tracker={tracker} className="w-24" />
            <span className="flex-1" />
            {inferred ? <InfoInferredTag /> : null}
            <InfoTime at={result.createdAt} />
            <InfoTick state={result.state} />
          </div>
        </>
      ) : null}
      {info.turnEnded !== null ? <InfoTurnEnded end={info.turnEnded} /> : null}
      {info.needs.map((need) => (
        <InfoNeed key={need.itemId} item={need} />
      ))}
    </div>
  );
}
