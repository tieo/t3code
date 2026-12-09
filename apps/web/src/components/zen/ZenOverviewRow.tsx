import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import { buildPendingUserInputAnswers } from "@t3tools/client-runtime/state/pending-user-input";
import type {
  ZenItemType,
  ZenOverviewRow as Row,
  ZenRowItem,
} from "@t3tools/client-runtime/state/zen-overview";
import {
  AuthOrchestrationOperateScope,
  type ProviderApprovalDecision,
  type ProviderApprovalOption,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  ArrowUpRightIcon,
  CircleDashedIcon,
  CircleDotDashedIcon,
  ClockIcon,
  FlagIcon,
  KeyRoundIcon,
  MessageCircleQuestionIcon,
  MousePointerClickIcon,
  QuoteIcon,
  ShieldQuestionIcon,
  SignpostIcon,
  SmartphoneIcon,
  TriangleAlertIcon,
  type LucideIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { cn } from "~/lib/utils";
import { useEnvironmentScope } from "~/state/session";
import { environmentThreadDetails, threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { InfoNeedActions, InfoTick, InfoTime } from "../infoItems/InfoItemParts";
import { useSeen, type SeenTracker } from "../infoItems/useSeen";
import { DEFAULT_APPROVAL_OPTIONS } from "../chat/ComposerPendingApprovalActions";
import { ProjectFavicon } from "../ProjectFavicon";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { EtaHistoryTrigger } from "./ZenEtaHistory";
import { useZenNow } from "./useZenQueue";
import { formatMinutes, minutesSince } from "./zenOverview.logic";

const TYPE_ICON: Record<ZenItemType, LucideIcon> = {
  question: MessageCircleQuestionIcon,
  approval: ShieldQuestionIcon,
  secret: KeyRoundIcon,
  decide: SignpostIcon,
  act: MousePointerClickIcon,
  result: FlagIcon,
  failure: TriangleAlertIcon,
  owed: QuoteIcon,
  status: ClockIcon,
};

const OWED_STALE_MINUTES = 24 * 60;

function useTypeLabel() {
  const gt = useGT();
  return (type: ZenItemType) => {
    switch (type) {
      case "question":
        return gt({ context: "an agent asks the user something" })`Question`;
      case "approval":
        return gt({ context: "an agent asks to run something" })`Approval`;
      case "secret":
        return gt({ context: "a sign-in waits on the user" })`Sign-in`;
      case "decide":
        return gt({ context: "a decision waits on the user" })`Decide`;
      case "act":
        return gt({ context: "something only the user can do" })`Act`;
      case "result":
        return gt({ context: "an agent reported a result" })`Result`;
      case "failure":
        return gt({ context: "an agent reported a failure" })`Failed`;
      case "owed":
        return gt({ context: "an agent still owes the user something" })`Owed`;
      case "status":
        return gt({ context: "what a session is doing now" })`Status`;
    }
  };
}

/** The one state a row knows, strongest first, at the end of its first line. */
function StateCell({ row, heading }: { row: Row; heading: ReactNode }) {
  const m = useMessages();
  const label = useTypeLabel();
  const nowMs = Date.parse(useZenNow());
  const top = row.top;
  const base =
    "flex shrink-0 items-center gap-1 text-xs whitespace-nowrap tabular-nums [&_svg]:size-3.5";
  if (top === null) {
    const since = minutesSince(row.activity.since, nowMs);
    if (row.activity.kind === "working") {
      return (
        <span className={cn(base, "text-info-foreground")}>
          <CircleDashedIcon aria-hidden />
          {since === null ? (
            <T context="a session's turn is running">Working</T>
          ) : (
            <T context="a session's turn has run for a time such as 4m">
              Working <Var>{formatMinutes(since, m)}</Var>
            </T>
          )}
        </span>
      );
    }
    if (row.activity.kind === "waiting" && since !== null) {
      return (
        <span className={cn(base, "text-muted-foreground")}>
          <CircleDotDashedIcon aria-hidden />
          <T context="a reply has waited unread for a time such as 12m">
            Waiting <Var>{formatMinutes(since, m)}</Var>
          </T>
        </span>
      );
    }
    return row.activity.since === null ? null : (
      <InfoTime at={row.activity.since} className={cn(base, "text-muted-foreground")} />
    );
  }
  const Icon = TYPE_ICON[top.type];
  if (top.open) {
    return (
      <span className={cn(base, "text-warning-foreground")}>
        <Icon aria-hidden />
        {label(top.type)}
        {top.infoItem !== undefined ? <InfoTick state={top.infoItem.state} /> : null}
      </span>
    );
  }
  if (top.type === "result" || top.type === "failure") {
    const unseen = top.tick === "stored" || top.tick === "delivered";
    return unseen ? (
      <span
        className={cn(
          base,
          top.type === "failure" ? "text-destructive-foreground" : "text-success-foreground",
        )}
      >
        <Icon aria-hidden />
        {label(top.type)}
        {top.infoItem !== undefined ? <InfoTick state={top.infoItem.state} /> : null}
      </span>
    ) : (
      <span className={cn(base, "text-muted-foreground")}>
        {top.infoItem !== undefined ? <InfoTick state={top.infoItem.state} /> : null}
        <InfoTime at={top.at} />
      </span>
    );
  }
  if (top.eta !== undefined) {
    return (
      <EtaHistoryTrigger
        item={top}
        heading={heading}
        className={cn(
          base,
          "pointer-events-auto",
          top.overdueMinutes !== undefined
            ? "text-warning-foreground"
            : top.etaKind === "known"
              ? "text-foreground/80"
              : "text-muted-foreground",
        )}
      />
    );
  }
  if (top.type === "owed") {
    const stale = top.stale === true || (top.owedMinutes ?? 0) >= OWED_STALE_MINUTES;
    return (
      <span className={cn(base, stale ? "text-warning-foreground" : "text-muted-foreground")}>
        <QuoteIcon aria-hidden />
        <T context="the user asked this a time such as 6h ago">
          Owed <Var>{formatMinutes(top.owedMinutes ?? 0, m)}</Var>
        </T>
      </span>
    );
  }
  return <InfoTime at={top.at} className={cn(base, "text-muted-foreground")} />;
}

/** An approval's command and its options, answered as the thread's own approval panel does. */
function RowApproval({ thread, requestId }: { thread: ScopedThreadRef; requestId: string }) {
  const gt = useGT();
  const m = useMessages();
  const pending = useAtomValue(environmentThreadDetails.pendingRequestsAtom(thread));
  const canRespond = useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope);
  const respond = useOrchestrationCommand(threadEnvironment.respondToApproval, {
    reportFailure: false,
  });
  const [responding, setResponding] = useState<ProviderApprovalDecision | null>(null);
  const approval = pending?.approvals.find((entry) => entry.requestId === requestId) ?? null;
  if (approval === null) return null;
  const options: ReadonlyArray<ProviderApprovalOption> =
    approval.options ??
    DEFAULT_APPROVAL_OPTIONS.map((option) => ({ ...option, label: m(option.label) }));
  const live = approval.responseCapability === "live";
  const decide = async (decision: ProviderApprovalDecision) => {
    setResponding(decision);
    const result = await respond({
      environmentId: thread.environmentId,
      input: { threadId: thread.threadId, requestId: approval.requestId, decision },
    });
    if (result._tag === "Failure") setResponding(null);
  };
  return (
    <>
      {approval.detail ? (
        <code className="block truncate rounded-md bg-muted/70 px-2 py-1 font-mono text-xs text-foreground/90">
          {approval.detail}
        </code>
      ) : null}
      {live ? (
        <div className="flex flex-wrap gap-1.5">
          {options.map((option) => (
            <Button
              key={option.decision}
              size="sm"
              variant={option.decision === "accept" ? "default" : "outline"}
              disabled={!canRespond || responding !== null}
              title={option.warning ?? option.label}
              onClick={() => void decide(option.decision)}
            >
              {responding === option.decision ? <Spinner /> : null}
              {option.label}
            </Button>
          ))}
        </div>
      ) : (
        <p className="m-0 text-xs text-warning-foreground">
          {gt`Provider process is gone. Interrupt or restart the run to respond.`}
        </p>
      )}
    </>
  );
}

/** A question with one choice to pick shows its options; any other opens in Zen's card. */
function RowQuestion({ thread, requestId }: { thread: ScopedThreadRef; requestId: string }) {
  const pending = useAtomValue(environmentThreadDetails.pendingRequestsAtom(thread));
  const canRespond = useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope);
  const respond = useOrchestrationCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });
  const [picked, setPicked] = useState<string | null>(null);
  const input = pending?.userInputs.find((entry) => entry.requestId === requestId) ?? null;
  const question = input?.questions.length === 1 ? input.questions[0]! : null;
  if (
    input === null ||
    question === null ||
    question.multiSelect ||
    question.options.length === 0 ||
    input.responseCapability !== "live"
  ) {
    return null;
  }
  const pick = async (value: string) => {
    const answers = buildPendingUserInputAnswers([question], {
      [question.id]: { selectedOptionValues: [value] },
    });
    if (answers === null) return;
    setPicked(value);
    const result = await respond({
      environmentId: thread.environmentId,
      input: { threadId: thread.threadId, requestId: input.requestId, answers },
    });
    if (result._tag === "Failure") setPicked(null);
  };
  return (
    <div className="flex flex-wrap gap-1.5">
      {question.options.map((option, index) => {
        const value = option.value ?? option.label;
        return (
          <Button
            key={value}
            size="sm"
            variant={index === 0 ? "default" : "outline"}
            disabled={!canRespond || picked !== null}
            title={option.description}
            onClick={() => void pick(value)}
          >
            {picked === value ? <Spinner /> : null}
            {option.label}
          </Button>
        );
      })}
    </div>
  );
}

function Controls({
  row,
  item,
  onOpenSession,
}: {
  row: Row;
  item: ZenRowItem;
  onOpenSession: () => void;
}) {
  const gt = useGT();
  if (!item.open) return null;
  if (item.type === "approval" && item.requestId !== undefined) {
    return <RowApproval thread={row.thread} requestId={item.requestId} />;
  }
  if (item.type === "question" && item.requestId !== undefined) {
    return <RowQuestion thread={row.thread} requestId={item.requestId} />;
  }
  if (item.type === "secret") {
    return (
      <div className="flex flex-wrap gap-1.5">
        <Button size="sm" title={gt`Open the session to sign in`} onClick={onOpenSession}>
          <SmartphoneIcon />
          <T context="verb, opens where the user signs in">Open</T>
          <ArrowUpRightIcon />
        </Button>
      </div>
    );
  }
  if ((item.type === "decide" || item.type === "act") && item.infoItem !== undefined) {
    return <InfoNeedActions item={item.infoItem} />;
  }
  return null;
}

/** Fills once along the row's foot while an unseen item stays on screen. */
function RowSeenMeter({
  unseen,
  dwelling,
  dwellMs,
}: Pick<SeenTracker, "unseen" | "dwelling" | "dwellMs">) {
  if (!unseen) return null;
  return (
    <span
      aria-hidden
      className="pointer-events-none absolute inset-x-2.5 bottom-0.5 h-0.5 overflow-hidden rounded-full bg-foreground/6"
    >
      <span
        className="block h-full bg-info-foreground transition-[width] ease-linear"
        style={{
          width: dwelling ? "100%" : "0%",
          transitionDuration: `${dwelling ? dwellMs : 0}ms`,
        }}
      />
    </span>
  );
}

/**
 * One session: its name, the state its strongest item puts it in, that item's text and controls.
 * A click anywhere outside the controls goes to the session.
 */
export function ZenOverviewRow({
  row,
  project,
  hasCard,
  onOpen,
}: {
  row: Row;
  project: EnvironmentProject | null;
  /** Zen holds a card for the session; otherwise a click opens the thread. */
  hasCard: boolean;
  onOpen: (row: Row) => void;
}) {
  const gt = useGT();
  const label = useTypeLabel();
  const top = row.top;
  const { attach, unseen, dwelling, dwellMs } = useSeen(top?.infoItem ?? null);
  const title = row.title ?? project?.title ?? gt`Thread`;
  const mark =
    row.section === "need"
      ? "before:bg-warning"
      : row.section === "res" && top !== null && (top.tick === "stored" || top.tick === "delivered")
        ? top.type === "failure"
          ? "before:bg-destructive"
          : "before:bg-success"
        : null;
  const seenResult =
    top !== null &&
    (top.type === "result" || top.type === "failure") &&
    !(top.tick === "stored" || top.tick === "delivered");
  const heading = (
    <span className="flex min-w-0 items-center gap-2">
      {project !== null ? <ProjectFavicon project={project} className="size-4 shrink-0" /> : null}
      <span className="truncate">{title}</span>
    </span>
  );
  const open = () => onOpen(row);
  return (
    <div
      ref={attach}
      className={cn(
        "group/row relative flex flex-col gap-1 rounded-lg px-3 pt-2 pb-2.5 [contain-intrinsic-size:auto_4rem] [content-visibility:auto]",
        mark !== null &&
          "bg-foreground/[0.035] before:absolute before:inset-y-2.5 before:start-0.75 before:w-0.75 before:rounded-full",
        mark,
      )}
    >
      <SharedTooltipTrigger
        label={hasCard ? gt`Open its Zen card` : gt`Open the thread`}
        render={
          <button
            type="button"
            aria-label={
              hasCard ? gt`Open the Zen card of ${{ title }}` : gt`Open the thread ${{ title }}`
            }
            onClick={open}
            className="absolute inset-0 cursor-pointer rounded-[inherit] outline-none hover:bg-accent/70 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          />
        }
      />
      <div className="pointer-events-none relative flex h-5 min-w-0 items-center gap-2">
        {project !== null ? <ProjectFavicon project={project} className="size-4 shrink-0" /> : null}
        <span
          className={cn(
            "min-w-0 flex-1 truncate text-sm",
            seenResult || row.section === "quiet" ? "text-muted-foreground" : "text-foreground",
          )}
        >
          {title}
        </span>
        {row.marks.length > 0 ? (
          <span className="flex shrink-0 items-center gap-1 text-muted-foreground">
            {[...new Set(row.marks)].map((type) => {
              const Icon = TYPE_ICON[type];
              return (
                <Icon
                  key={type}
                  role="img"
                  aria-label={gt`Also: ${{ type: label(type) }}`}
                  className="size-3.5"
                />
              );
            })}
          </span>
        ) : null}
        <StateCell row={row} heading={heading} />
      </div>
      {top !== null && top.type === "owed" ? (
        <>
          <p className="pointer-events-none relative m-0 flex min-w-0 items-start gap-1.5 text-xs text-muted-foreground">
            <QuoteIcon aria-hidden className="mt-0.5 size-3 shrink-0 text-owed-foreground" />
            <span className="line-clamp-2 wrap-anywhere">{top.text}</span>
          </p>
          {top.progress !== undefined ? (
            <p className="pointer-events-none relative m-0 line-clamp-2 text-sm leading-snug text-foreground/85 wrap-anywhere">
              {top.progress}
            </p>
          ) : null}
        </>
      ) : top !== null && top.text !== "" ? (
        <p
          className={cn(
            "pointer-events-none relative m-0 line-clamp-2 text-sm leading-snug wrap-anywhere",
            seenResult ? "text-muted-foreground" : "text-foreground/85",
          )}
        >
          {top.text}
        </p>
      ) : top === null && row.turnEnd !== null && row.turnEnd.lastMessage.trim() !== "" ? (
        <p className="pointer-events-none relative m-0 truncate text-xs text-muted-foreground">
          {row.turnEnd.lastMessage}
        </p>
      ) : null}
      {top !== null ? (
        <div className="relative flex flex-col gap-1.5 pt-1 empty:hidden">
          <Controls row={row} item={top} onOpenSession={open} />
        </div>
      ) : null}
      <RowSeenMeter unseen={unseen} dwelling={dwelling} dwellMs={dwellMs} />
    </div>
  );
}
