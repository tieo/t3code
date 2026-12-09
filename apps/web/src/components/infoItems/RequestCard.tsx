import type { ClientInfoItem, RequestInfo } from "@t3tools/client-runtime/state/info-items";
import type { ZenOpenItem } from "@t3tools/client-runtime/state/zen-queue";
import { CornerDownRightIcon } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";
import {
  InfoInferredTag,
  InfoNeed,
  InfoNotAResultButton,
  InfoResultNote,
  InfoThreadLink,
  InfoTick,
  InfoTime,
  InfoTurnEnded,
  SeenMeter,
} from "./InfoItemParts";
import { useSeen } from "./useSeen";

type Tone = "plain" | "landed" | "need" | "dim";

function CardShell({
  tone,
  inferred,
  children,
}: {
  tone: Tone;
  inferred: boolean;
  children: ReactNode;
}) {
  return (
    <article
      className={cn(
        "flex flex-col gap-2 rounded-xl border px-3.5 pt-3 pb-2.5 [contain-intrinsic-size:auto_7rem] [content-visibility:auto]",
        tone === "landed" && "border-success/45 bg-success/6",
        tone === "need" && "border-warning/45 bg-card",
        tone === "plain" && "bg-card",
        tone === "dim" && "border-border/50 bg-transparent",
        inferred && "border-dashed",
      )}
    >
      {children}
    </article>
  );
}

function OwnerRow({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">{children}</div>
  );
}

/** The user's request with what its agents reported on it: a result, what it needs, or silence. */
export function RequestCard({ request, info }: { request: ZenOpenItem; info: RequestInfo }) {
  const result = info.result;
  const tracker = useSeen(result);
  const inferred = result?.source === "inferred";
  const tone: Tone =
    info.needs.length > 0 ? "need" : result === null ? "plain" : tracker.unseen ? "landed" : "dim";
  const ownerThreadId = request.blockedOnThreadId ?? request.askerThreadId;
  return (
    <CardShell tone={tone} inferred={inferred}>
      <p
        className={cn(
          "m-0 line-clamp-2 text-sm whitespace-pre-wrap wrap-anywhere",
          tone === "dim" ? "text-muted-foreground" : "text-foreground",
        )}
      >
        {request.text}
      </p>
      {result !== null ? (
        <InfoResultNote item={result} dim={tone === "dim"} attach={tracker.attach} />
      ) : request.lastNote !== null ? (
        <p className="m-0 grid grid-cols-[1.125rem_minmax(0,1fr)] items-start gap-2 text-sm text-muted-foreground">
          <CornerDownRightIcon className="mt-0.5 size-4" aria-hidden />
          <span className="wrap-anywhere">{request.lastNote}</span>
        </p>
      ) : null}
      {inferred && result !== null && result.state !== "done" ? (
        <div className="ps-6.5">
          <InfoNotAResultButton item={result} />
        </div>
      ) : null}
      {info.turnEnded !== null ? <InfoTurnEnded end={info.turnEnded} /> : null}
      {info.needs.map((need) => (
        <InfoNeed key={need.itemId} item={need} />
      ))}
      <OwnerRow>
        <InfoThreadLink
          environmentId={request.environmentId}
          threadId={ownerThreadId}
          className="-ms-1"
        />
        <span className="flex-1" />
        {inferred ? <InfoInferredTag /> : null}
        {result !== null ? <SeenMeter tracker={tracker} /> : null}
        <InfoTime at={result?.createdAt ?? request.lastProgressAt ?? request.createdAt} />
        {result !== null ? <InfoTick state={result.state} /> : null}
      </OwnerRow>
    </CardShell>
  );
}

/** A result, failure, decision or action about no request. */
export function LoneInfoCard({ item }: { item: ClientInfoItem }) {
  const tracker = useSeen(item);
  const need = item.kind === "decide" || item.kind === "act";
  const inferred = item.source === "inferred";
  const tone: Tone = need ? "need" : tracker.unseen ? "landed" : "dim";
  return (
    <CardShell tone={tone} inferred={inferred}>
      {need ? (
        <InfoNeed item={item} attach={tracker.attach} />
      ) : (
        <InfoResultNote item={item} dim={tone === "dim"} attach={tracker.attach} />
      )}
      {inferred && !need && item.state !== "done" ? (
        <div className="ps-6.5">
          <InfoNotAResultButton item={item} />
        </div>
      ) : null}
      <OwnerRow>
        {item.threadId !== null ? (
          <InfoThreadLink
            environmentId={item.environmentId}
            threadId={item.threadId}
            className="-ms-1"
          />
        ) : null}
        <span className="flex-1" />
        {inferred ? <InfoInferredTag /> : null}
        <SeenMeter tracker={tracker} />
        <InfoTime at={item.createdAt} />
        <InfoTick state={item.state} />
      </OwnerRow>
    </CardShell>
  );
}

/** A seen lone result, one line. */
export function SeenInfoRow({ item }: { item: ClientInfoItem }) {
  return (
    <div className="flex min-w-0 items-center gap-2.5 rounded-xl border border-border/50 px-3 py-2 text-sm text-muted-foreground [contain-intrinsic-size:auto_2.5rem] [content-visibility:auto]">
      <span className="min-w-0 flex-1 truncate">{item.text}</span>
      {item.threadId !== null ? (
        <InfoThreadLink
          environmentId={item.environmentId}
          threadId={item.threadId}
          className="max-w-[40%] text-xs"
        />
      ) : null}
      <InfoTime at={item.createdAt} className="text-xs" />
      <InfoTick state={item.state} />
    </div>
  );
}
