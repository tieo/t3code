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
import { extractMarkdownLinkHrefs } from "@t3tools/shared/markdownLinks";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  AlarmClockIcon,
  ArchiveIcon,
  ArrowUpRightIcon,
  BotIcon,
  CircleDashedIcon,
  CircleDotDashedIcon,
  ClockIcon,
  CircleCheckIcon,
  KeyRoundIcon,
  MessageCircleQuestionIcon,
  HandIcon,
  HourglassIcon,
  RotateCwIcon,
  ShieldAlertIcon,
  CircleHelpIcon,
  SmartphoneIcon,
  TriangleAlertIcon,
  XIcon,
  type LucideIcon,
} from "lucide-react";
import { lazy, Suspense, useState, type ReactNode } from "react";

import { cn } from "~/lib/utils";
import { useThreadShell } from "~/state/entities";
import { useEnvironmentScope } from "~/state/session";
import { serverEnvironment } from "~/state/server";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { InfoNeedActions, InfoTime } from "../infoItems/InfoItemParts";
import { useSeen } from "../infoItems/useSeen";
import { DEFAULT_APPROVAL_OPTIONS } from "../chat/ComposerPendingApprovalActions";
import { ProjectFavicon } from "../ProjectFavicon";
import { Button } from "../ui/button";
import { Dialog, DialogHeader, DialogPopup, DialogTitle } from "../ui/dialog";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { editZenDraft, sendZenDraft, useReading } from "./zenReading";
import ChatMarkdown from "../ChatMarkdown";
import { ZenDecision } from "./ZenDecision";
import type { LinkedMock } from "./ZenMockPane";
import {
  readDecisionDetails,
  readDecisionQuestion,
  readLinkedDecisionMocks,
  readNumberedOptionLabels,
} from "./zen.logic";
import { ZenOption } from "./ZenOption";
import { EtaHistoryTrigger } from "./ZenEtaHistory";
import { useZenNow } from "./useZenQueue";
import { formatMinutes, minutesSince } from "./zenOverview.logic";

const WorkspaceBrowserPreview = lazy(() =>
  import("../files/FilePreviewPanel").then((module) => ({
    default: module.WorkspaceBrowserPreview,
  })),
);

const TYPE_ICON: Record<ZenItemType, LucideIcon> = {
  question: MessageCircleQuestionIcon,
  approval: ShieldAlertIcon,
  secret: KeyRoundIcon,
  decide: CircleHelpIcon,
  act: HandIcon,
  result: CircleCheckIcon,
  failure: TriangleAlertIcon,
  owed: HourglassIcon,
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
    return top.type === "secret" && top.infoItem !== undefined ? (
      <span className={cn(base, "text-muted-foreground")}>
        <T context="a sign-in request closed before the user answered it">Sign-in lapsed</T>
      </span>
    ) : (
      <span className={cn(base, "text-muted-foreground")}>
        <Icon role="img" aria-label={label(top.type)} />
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
        <HourglassIcon aria-hidden />
        <T context="the user asked this a time such as 6h ago">
          Owed <Var>{formatMinutes(top.owedMinutes ?? 0, m)}</Var>
        </T>
      </span>
    );
  }
  return (
    <span className={cn(base, "text-muted-foreground")}>
      <Icon role="img" aria-label={label(top.type)} />
      <InfoTime at={top.at} />
    </span>
  );
}

type InlineAnswer = NonNullable<OrchestrationV2PendingRuntimeRequestSummary["inlineAnswer"]>;

/**
 * An approval's command and its options, answered as the thread's own approval panel does. It
 * reads the thread's shell, so a list of waiting sessions opens no thread's detail.
 */
export function RowApproval({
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
export function RowQuestion({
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
  const labels = readNumberedOptionLabels(answer.options.map((option) => option.label));
  return (
    <div className="grid gap-2">
      <div className="grid min-w-0 auto-rows-fr gap-2 empty:hidden">
        {answer.options.map((option, index) => {
          const value = option.value ?? option.label;
          return (
            <ZenOption
              key={value}
              index={index}
              {...labels[index]!}
              description={option.description}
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
      </div>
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
export function RowLapsedSecret({
  item,
}: {
  item: Pick<ClientInfoItem, "environmentId" | "itemId">;
}) {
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
  later,
  row,
  item,
  onOpenSession,
}: {
  later: ReactNode;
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

  if (item.type === "act" && item.infoItem !== undefined) {
    return <InfoNeedActions later={later} key={item.infoItem.itemId} item={item.infoItem} />;
  }
  return null;
}

/**
 * One session: its name, the state its strongest item puts it in, that item's text and controls.
 * The heading opens the session while the request and response remain selectable.
 */
export function ZenOverviewRow({
  renderDecisionContext,
  onOpenMock,
  later,
  row,
  project,
  context,
  onOpen,
}: {
  later: ReactNode;
  row: Row;
  project: EnvironmentProject | null;
  renderDecisionContext: (linkedMocks: ReadonlyArray<LinkedMock>) => ReactNode;
  onOpenMock: (index: number) => void;
  context: ReactNode;
  onOpen: (row: Row) => void;
}) {
  const gt = useGT();
  const top = row.top;
  const { attach } = useSeen(top?.infoItem ?? null);
  const decision = top?.type === "decide" && top.open ? top.infoItem : undefined;
  const details = decision && top ? readDecisionDetails(top.text, decision.options ?? []) : null;
  const title = row.title ?? gt({ context: "a session whose title is not known" })`Unknown topic`;
  const question = details ?? (top?.type === "decide" ? readDecisionQuestion(top.text) : null);
  const headingText = question?.heading;
  const summary = question?.summary;
  const [mock, setMock] = useState<{
    path: string;
    title: string;
    item: string | undefined;
  } | null>(null);
  const sourceRef = top?.subagent?.thread ?? row.thread;
  const sourceThread = useThreadShell(sourceRef);
  const workspaceRoot = sourceThread?.worktreePath ?? project?.workspaceRoot;
  const selectedMock = mock?.item === top?.key ? mock : null;
  const linkedMocks =
    decision && top
      ? readLinkedDecisionMocks(
          [summary ?? top.text, decision.zenContext, ...(decision.options ?? []), decision.url]
            .filter(Boolean)
            .join("\n\n"),
          workspaceRoot,
        )
      : [];
  const openMock = (path: string, title: string) => {
    const index = linkedMocks.findIndex((entry) => entry.path === path);
    if (index >= 0) {
      onOpenMock(index);
      return;
    }
    setMock({ path, title, item: top?.key });
  };
  const seenResult =
    top !== null &&
    (top.type === "result" || top.type === "failure") &&
    !(top.tick === "stored" || top.tick === "delivered");
  const heading = (
    <span className="flex min-w-0 items-center gap-2">
      {project !== null ? <ProjectFavicon project={project} className="size-6 shrink-0" /> : null}
      <span className="truncate">{title}</span>
    </span>
  );
  const open = () => onOpen(row);
  const ended = row.sessionEnded;
  return (
    <div
      ref={attach}
      data-zen-decision-row={decision ? "" : undefined}
      className={cn(
        "group/row relative flex flex-col gap-3.5",
        top?.type === "decide" && top.open && "sm:grid sm:auto-rows-min sm:items-start sm:gap-x-8",
        top?.type === "decide" &&
          top.open &&
          "sm:not-has-[>[data-zen-context]]:mx-auto sm:not-has-[>[data-zen-context]]:max-w-140 sm:has-[>[data-zen-context]]:grid-cols-[repeat(2,minmax(0,1fr))] sm:[&:has(>[data-zen-context])>*:not([data-zen-context])]:col-start-2",
      )}
    >
      {/* An archived or deleted session has nothing to open; only what it owes stays. */}
      {ended !== null ? null : (
        <SharedTooltipTrigger
          label={gt`Open the thread`}
          render={
            <button
              type="button"
              aria-label={gt`Open the thread ${{ title }}`}
              onClick={open}
              className="absolute inset-x-0 top-0 h-8 cursor-pointer rounded-[inherit] outline-none hover:bg-accent/70 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            />
          }
        />
      )}
      <div className="pointer-events-none relative flex min-h-8 min-w-0 items-center gap-2">
        {project !== null ? <ProjectFavicon project={project} className="size-6 shrink-0" /> : null}
        <span
          className={cn(
            "min-w-0 flex-1 text-sm wrap-anywhere",
            seenResult || row.section === "quiet" ? "text-muted-foreground" : "text-foreground",
          )}
        >
          {project && project.title !== title ? (
            <span className="font-semibold text-foreground">{project.title} / </span>
          ) : null}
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
        <StateCell row={row} heading={heading} />
      </div>
      {top?.type === "decide" ? null : context}
      {top !== null && top.type === "owed" ? (
        <>
          <p className="pointer-events-none relative m-0 flex min-w-0 items-start gap-1.5 text-xs text-muted-foreground">
            <span className="whitespace-pre-wrap wrap-anywhere">{top.text}</span>
          </p>
          {top.progress !== undefined ? (
            <p className="relative m-0 whitespace-pre-wrap py-4 text-question font-semibold tracking-tight text-pretty select-text text-foreground/85 wrap-anywhere">
              {top.progress}
            </p>
          ) : null}
        </>
      ) : null}
      {top?.subagent !== undefined && top.subagent.title !== title ? (
        <p className="pointer-events-none relative m-0 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          <BotIcon aria-hidden className="size-3 shrink-0" />
          <span className="truncate">{top.subagent.title ?? gt`Subagent`}</span>
        </p>
      ) : null}
      {headingText ? (
        <div className="relative min-w-0 space-y-2 select-text wrap-anywhere">
          <h2 className="text-question font-semibold tracking-tight text-pretty">{headingText}</h2>
          {summary ? (
            <ChatMarkdown
              text={summary.replace(/(^|\s)\((file:\/\/\/[^\s()<>]+)\)/gu, "$1<$2>")}
              cwd={workspaceRoot}
              threadRef={sourceRef}
              onOpenHtmlFile={openMock}
              onOpenFilePanel={() => onOpen(row)}
              lineBreaks
              preferHtmlLinkLabels
              parseRawHtml={false}
              className="text-base text-muted-foreground [&_p]:m-0"
            />
          ) : null}
        </div>
      ) : top !== null &&
        (top.type === "decide" || top.type === "result" || top.type === "failure") &&
        (top.text.includes("file:///") || extractMarkdownLinkHrefs(top.text).length > 0) ? (
        <ChatMarkdown
          text={top.text.replace(/(^|\s)\((file:\/\/\/[^\s()<>]+)\)/gu, "$1<$2>")}
          cwd={workspaceRoot}
          threadRef={sourceRef}
          onOpenHtmlFile={openMock}
          onOpenFilePanel={() => onOpen(row)}
          preferHtmlLinkLabels
          lineBreaks
          parseRawHtml={false}
          className={cn(
            "relative min-w-0 text-base leading-relaxed select-text wrap-anywhere [&_p]:m-0",
            seenResult && "text-muted-foreground",
          )}
        />
      ) : top !== null && top.type === "owed" ? null : top !== null && top.text !== "" ? (
        <p
          className={cn(
            "relative m-0 whitespace-pre-wrap text-question font-semibold tracking-tight text-pretty select-text wrap-anywhere",
            seenResult ? "text-muted-foreground" : "text-foreground",
          )}
        >
          {top.text}
        </p>
      ) : top === null && row.turnEnd !== null && row.turnEnd.lastMessage.trim() !== "" ? (
        <p className="pointer-events-none relative m-0 wrap-anywhere text-xs text-muted-foreground">
          {row.turnEnd.lastMessage}
        </p>
      ) : null}
      {selectedMock && (
        <Dialog open onOpenChange={(open) => !open && setMock(null)}>
          <DialogPopup
            bottomStickOnMobile={false}
            className="h-[88dvh] max-w-[min(94vw,90rem)] overflow-hidden"
          >
            <DialogHeader>
              <DialogTitle className="me-10">{selectedMock.title}</DialogTitle>
            </DialogHeader>
            <Suspense fallback={<Spinner size="lg" className="m-auto" />}>
              <WorkspaceBrowserPreview
                key={selectedMock.path}
                environmentId={sourceRef.environmentId}
                threadRef={sourceRef}
                workspaceRoot={workspaceRoot ?? ""}
                absolutePath={selectedMock.path}
                title={selectedMock.title}
                draft={false}
                workspaceMutationId={null}
                onUnhandledEscape={() => setMock(null)}
              />
            </Suspense>
          </DialogPopup>
        </Dialog>
      )}
      {top?.type === "decide" && !decision ? context : null}
      {top?.infoItem?.answer !== undefined ? (
        <blockquote className="relative whitespace-pre-wrap rounded-xl bg-muted p-4 text-base wrap-anywhere">
          {top.infoItem.answer}
        </blockquote>
      ) : null}
      {decision && top ? (
        <ZenDecision
          key={top.key}
          row={row}
          item={decision}
          later={later}
          details={details}
          renderContext={() => renderDecisionContext(linkedMocks)}
        />
      ) : top !== null ? (
        <div
          className={cn(
            "flex flex-col gap-2 bg-background py-2 empty:hidden",
            top.type !== "decide" && "sticky bottom-0",
          )}
        >
          <Controls later={later} row={row} item={top} onOpenSession={open} />
        </div>
      ) : null}
      {top?.open && (top.type === "decide" || (top.type === "act" && top.infoItem?.url)) ? null : (
        <div>{later}</div>
      )}
    </div>
  );
}
