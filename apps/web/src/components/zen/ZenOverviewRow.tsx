import type { ClientInfoItem } from "@t3tools/client-runtime/state/info-items";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import type {
  ZenItemType,
  ZenOverviewRow as Row,
  ZenRowItem,
} from "@t3tools/client-runtime/state/zen-overview";
import {
  AuthOrchestrationOperateScope,
  type OrchestrationV2PendingRuntimeRequestSummary,
  type ProviderApprovalDecision,
  type ProviderApprovalOption,
  type RuntimeRequestId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  AlarmClockIcon,
  ArchiveIcon,
  ArrowUpRightIcon,
  BotIcon,
  CircleDashedIcon,
  CircleDotDashedIcon,
  ClockIcon,
  FlagIcon,
  KeyRoundIcon,
  MessageCircleQuestionIcon,
  MousePointerClickIcon,
  QuoteIcon,
  RotateCwIcon,
  ShieldQuestionIcon,
  SignpostIcon,
  SmartphoneIcon,
  TriangleAlertIcon,
  XIcon,
  type LucideIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { cn } from "~/lib/utils";
import { useEnvironmentScope } from "~/state/session";
import { serverEnvironment } from "~/state/server";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { InfoNeedActions, InfoTick, InfoTime } from "../infoItems/InfoItemParts";
import { useSeen, type SeenTracker } from "../infoItems/useSeen";
import { DEFAULT_APPROVAL_OPTIONS } from "../chat/ComposerPendingApprovalActions";
import { ProjectFavicon } from "../ProjectFavicon";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { editZenDraft, sendZenDraft, useReading } from "./zenReading";
import { ZenOption } from "./ZenOption";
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
        {top.type === "secret" && top.infoItem !== undefined ? (
          <T context="a sign-in request closed before the user answered it">Sign-in lapsed</T>
        ) : (
          label(top.type)
        )}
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

type InlineAnswer = NonNullable<OrchestrationV2PendingRuntimeRequestSummary["inlineAnswer"]>;

/**
 * An approval's command and its options, answered as the thread's own approval panel does. It
 * reads the thread's shell, so a list of waiting sessions opens no thread's detail.
 */
function RowApproval({
  thread,
  requestId,
  detail,
  answer,
}: {
  thread: ScopedThreadRef;
  requestId: RuntimeRequestId;
  detail: string;
  answer: Extract<InlineAnswer, { kind: "approval" }>;
}) {
  const gt = useGT();
  const m = useMessages();
  const canRespond = useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope);
  const respond = useOrchestrationCommand(threadEnvironment.respondToApproval, {
    reportFailure: false,
  });
  const [responding, setResponding] = useState<ProviderApprovalDecision | null>(null);
  const options: ReadonlyArray<ProviderApprovalOption> =
    answer.options ??
    DEFAULT_APPROVAL_OPTIONS.map((option) => ({ ...option, label: m(option.label) }));
  const decide = async (decision: ProviderApprovalDecision) => {
    setResponding(decision);
    const result = await respond({
      environmentId: thread.environmentId,
      input: { threadId: thread.threadId, requestId, decision },
    });
    if (result._tag === "Failure") setResponding(null);
  };
  return (
    <>
      {detail ? (
        <code className="block truncate rounded-md bg-muted/70 px-2 py-1 font-mono text-xs text-foreground/90">
          {detail}
        </code>
      ) : null}
      {answer.live ? (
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

/**
 * A question with one choice to pick shows its options; any other, one answered by a message
 * included, opens in Zen's card or the thread.
 */
function RowQuestion({
  thread,
  requestId,
  answer,
}: {
  thread: ScopedThreadRef;
  requestId: RuntimeRequestId;
  answer: Extract<InlineAnswer, { kind: "pick" }>;
}) {
  const canRespond = useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope);
  const respond = useOrchestrationCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });
  const gt = useGT();
  const key = JSON.stringify([thread.environmentId, thread.threadId, requestId, answer.questionId]);
  const draft = useReading((state) => state.drafts[key]);
  const selected = answer.options.find(
    (option) => (option.value ?? option.label) === draft?.option,
  );
  const locked =
    !canRespond || !answer.live || draft?.status === "sending" || draft?.status === "sent";
  return (
    <div className="grid gap-2">
      {answer.options.map((option, index) => {
        const value = option.value ?? option.label;
        return (
          <ZenOption
            key={value}
            index={index}
            label={option.label}
            description={option.description}
            recommended={false}
            certainty={null}
            multiSelect={false}
            state={selected === option ? "picked" : "idle"}
            disabled={locked}
            onSelect={() =>
              editZenDraft(key, {
                option: selected === option ? undefined : value,
                status: undefined,
              })
            }
          />
        );
      })}
      {draft?.status ? (
        <span role="status">
          {
            {
              sent: gt`Sent`,
              sending: gt`Sending`,
              failed: gt`Failed`,
              unknown: gt`Delivery unknown`,
            }[draft.status]
          }
        </span>
      ) : null}
      <Button
        data-zen-primary=""
        disabled={locked || !selected}
        onClick={() => {
          if (!selected) return;
          void sendZenDraft(key, () =>
            respond({
              environmentId: thread.environmentId,
              input: {
                threadId: thread.threadId,
                requestId,
                answers: { [answer.questionId]: selected.value ?? selected.label },
              },
            }),
          );
        }}
      >
        {draft?.status === "unknown"
          ? gt`Retry (may duplicate)`
          : draft?.status === "failed"
            ? gt`Retry`
            : gt`Send answer`}
      </Button>
    </div>
  );
}

/** A sign-in that closed unanswered: ask the session for it again, or let it go. */
function RowLapsedSecret({ item }: { item: ClientInfoItem }) {
  const gt = useGT();
  const canAct = useEnvironmentScope(item.environmentId, AuthOrchestrationOperateScope);
  const retry = useAtomCommand(serverEnvironment.retryInfoSecret, { reportFailure: false });
  const dismiss = useAtomCommand(serverEnvironment.markInfoItemsDone, { reportFailure: false });
  const [pending, setPending] = useState<"retry" | "dismiss" | null>(null);
  const run = async (which: "retry" | "dismiss") => {
    setPending(which);
    const result =
      which === "retry"
        ? await retry({ environmentId: item.environmentId, input: { itemId: item.itemId } })
        : await dismiss({ environmentId: item.environmentId, input: { itemIds: [item.itemId] } });
    if (result._tag === "Failure") setPending(null);
  };
  return (
    <div className="flex flex-wrap gap-1.5">
      <Button
        size="sm"
        disabled={!canAct || pending !== null}
        title={gt`Ask the session for this sign-in again`}
        onClick={() => void run("retry")}
      >
        {pending === "retry" ? <Spinner /> : <RotateCwIcon />}
        <T context="verb, asks the session for a lapsed sign-in again">Retry</T>
      </Button>
      <Button
        size="sm"
        variant="outline"
        disabled={!canAct || pending !== null}
        title={gt`Remove this sign-in from the list`}
        onClick={() => void run("dismiss")}
      >
        {pending === "dismiss" ? <Spinner /> : <XIcon />}
        <T context="verb, removes a lapsed sign-in">Dismiss</T>
      </Button>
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
  const answer = item.inlineAnswer;
  if (item.type === "approval" && item.requestId !== undefined && answer?.kind === "approval") {
    return (
      <RowApproval
        thread={row.thread}
        requestId={item.requestId}
        detail={item.text}
        answer={answer}
      />
    );
  }
  if (item.type === "question" && item.requestId !== undefined && answer?.kind === "pick") {
    return <RowQuestion thread={row.thread} requestId={item.requestId} answer={answer} />;
  }
  if (item.type === "secret" && item.infoItem !== undefined) {
    return <RowLapsedSecret item={item.infoItem} />;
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
    return <InfoNeedActions key={item.infoItem.itemId} item={item.infoItem} />;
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
  const title = row.title ?? gt({ context: "a session whose title is not known" })`Unknown topic`;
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
  const ended = row.sessionEnded;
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
      {/* An archived or deleted session has nothing to open; only what it owes stays. */}
      {ended !== null ? null : (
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
      )}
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
        {ended !== null ? (
          <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground [&_svg]:size-3.5">
            <ArchiveIcon aria-hidden />
            {ended === "archived" ? (
              <T context="the session that owes this was archived">Archived</T>
            ) : (
              <T context="the session that owes this was deleted">Deleted</T>
            )}
          </span>
        ) : null}
        {row.snoozed ? (
          <AlarmClockIcon
            role="img"
            aria-label={gt`Snoozed`}
            className="size-3.5 shrink-0 text-muted-foreground"
          />
        ) : null}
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
            <span className="whitespace-pre-wrap wrap-anywhere">{top.text}</span>
          </p>
          {top.progress !== undefined ? (
            <p className="relative m-0 whitespace-pre-wrap py-4 text-xl font-medium leading-snug select-text text-foreground/85 wrap-anywhere">
              {top.progress}
            </p>
          ) : null}
        </>
      ) : null}
      {top?.subagent !== undefined ? (
        <p className="pointer-events-none relative m-0 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          <BotIcon aria-hidden className="size-3 shrink-0" />
          <span className="truncate">{top.subagent.title ?? gt`Subagent`}</span>
        </p>
      ) : null}
      {top !== null && top.type === "owed" ? null : top !== null && top.text !== "" ? (
        <p
          className={cn(
            "relative m-0 whitespace-pre-wrap py-4 text-xl font-medium leading-snug select-text wrap-anywhere",
            seenResult ? "text-muted-foreground" : "text-foreground/85",
          )}
        >
          {top.text}
        </p>
      ) : top === null && row.turnEnd !== null && row.turnEnd.lastMessage.trim() !== "" ? (
        <p className="pointer-events-none relative m-0 wrap-anywhere text-xs text-muted-foreground">
          {row.turnEnd.lastMessage}
        </p>
      ) : null}
      {top?.infoItem?.answer !== undefined ? (
        <blockquote className="relative whitespace-pre-wrap rounded-xl bg-muted p-4 text-base wrap-anywhere">
          {top.infoItem.answer}
        </blockquote>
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
