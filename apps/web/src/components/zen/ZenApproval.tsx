import type { ProviderApprovalDecision, ProviderApprovalOption } from "@t3tools/contracts";
import {
  FULL_ACCESS_OVERRIDE_QUESTION,
  fullAccessOverrideExplanation,
  PUSH_HOOKS_APPROVAL_QUESTION,
  type ThreadPendingApproval,
} from "@t3tools/client-runtime/state/thread-requests";
import { T, useMessages } from "gt-react";
import {
  BanIcon,
  CheckIcon,
  EyeIcon,
  HammerIcon,
  LoaderCircleIcon,
  SquarePenIcon,
  TerminalIcon,
  TriangleAlertIcon,
  WrenchIcon,
  type LucideIcon,
} from "lucide-react";

import { cn } from "~/lib/utils";
import { ApprovalText } from "../chat/ApprovalText";
import { DEFAULT_APPROVAL_OPTIONS } from "../chat/ComposerPendingApprovalActions";
import { PushHooksApprovalDetails } from "../chat/PushHooksApprovalDetails";
import { APPROVAL_PRESENTATION } from "../chat/TimelinePendingApprovalRow";
import { Button } from "../ui/button";
import { InlineButton } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";

const KIND_ICON: Record<ThreadPendingApproval["requestKind"], LucideIcon> = {
  command: TerminalIcon,
  "file-change": SquarePenIcon,
  "file-read": EyeIcon,
  permission: WrenchIcon,
  "mcp-elicitation": HammerIcon,
};

// Approve leads; the session-wide allow and the refusals follow it.
const DECISION_ORDER: Record<ProviderApprovalDecision, number> = {
  accept: 0,
  acceptForSession: 1,
  acceptAlways: 2,
  decline: 3,
  cancel: 4,
};

export function ZenApproval({
  approval,
  responding,
  decided,
  disabled,
  onDecide,
}: {
  approval: ThreadPendingApproval;
  /** The decision on its way to the agent. */
  responding: ProviderApprovalDecision | null;
  /** The thread was answered elsewhere while this showed. */
  decided: boolean;
  disabled: boolean;
  onDecide: (decision: ProviderApprovalDecision) => void;
}) {
  const m = useMessages();
  const presentation = APPROVAL_PRESENTATION[approval.requestKind];
  const options: ReadonlyArray<ProviderApprovalOption> = [
    ...(approval.options ??
      DEFAULT_APPROVAL_OPTIONS.map((option) => ({ ...option, label: m(option.label) }))),
  ].sort((left, right) => DECISION_ORDER[left.decision] - DECISION_ORDER[right.decision]);
  const live = approval.responseCapability === "live";
  const locked = disabled || responding !== null || decided || !live;
  const KindIcon = KIND_ICON[approval.requestKind];
  return (
    <section className="flex flex-col gap-4" aria-label={m(presentation.label)}>
      {approval.pushHooks ? (
        <>
          <h2 className="text-xl leading-snug font-medium text-foreground sm:text-2xl">
            {m(PUSH_HOOKS_APPROVAL_QUESTION)}
          </h2>
          <PushHooksApprovalDetails pushHooks={approval.pushHooks} />
        </>
      ) : (
        <div className="flex gap-3 rounded-xl bg-muted/60 px-4 py-3.5">
          <KindIcon className="mt-1 size-4 shrink-0 text-muted-foreground" aria-hidden />
          <div className="min-w-0 flex-1">
            <ApprovalText
              text={approval.detail || m(presentation.label)}
              label={m(presentation.detailLabel)}
              className="max-h-[50vh] text-sm leading-6"
            />
          </div>
        </div>
      )}
      {approval.appName || approval.reason ? (
        <p className="text-sm text-muted-foreground wrap-anywhere">
          {[approval.appName, approval.reason].filter(Boolean).join(" · ")}
        </p>
      ) : null}
      {live ? (
        <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-center">
          {options.map((option) => {
            const primary = option.decision === "accept";
            const refusal = option.decision === "decline" || option.decision === "cancel";
            return (
              <Button
                key={option.decision}
                size="xl"
                variant={primary ? "default" : "outline"}
                disabled={locked}
                title={option.warning ?? option.label}
                className={cn(primary && "max-sm:col-span-2")}
                onClick={() => onDecide(option.decision)}
              >
                {responding === option.decision ? (
                  <LoaderCircleIcon className="animate-spin" />
                ) : option.warning ? (
                  <TriangleAlertIcon className="text-warning" />
                ) : primary ? (
                  <CheckIcon />
                ) : refusal ? (
                  <BanIcon />
                ) : null}
                {option.label}
              </Button>
            );
          })}
        </div>
      ) : (
        <p className="text-sm text-warning">
          <T>Provider process is gone. Interrupt or restart the run to respond.</T>
        </p>
      )}
      {approval.fullAccessOverride ? (
        <Popover>
          <PopoverTrigger openOnHover render={<InlineButton tone="muted" className="self-start" />}>
            {m(FULL_ACCESS_OVERRIDE_QUESTION)}
          </PopoverTrigger>
          <PopoverPopup
            aria-label={m(FULL_ACCESS_OVERRIDE_QUESTION)}
            tooltipStyle
            side="top"
            className="max-w-[min(22rem,calc(100vw-2rem))] whitespace-normal"
          >
            {fullAccessOverrideExplanation(approval.fullAccessOverride, m)}
          </PopoverPopup>
        </Popover>
      ) : null}
    </section>
  );
}
