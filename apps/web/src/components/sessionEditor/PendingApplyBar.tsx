import {
  ArrowRightLeftIcon,
  FilePenLineIcon,
  HourglassIcon,
  TriangleAlertIcon,
  XIcon,
  ZapIcon,
} from "lucide-react";
import { T, useGT } from "gt-react";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  pendingApplyBarView,
  type ApplyMode,
  type ApplyRoute,
  type PendingApplyBarInput,
} from "./pendingApplyBar.logic";

/**
 * The editor's apply bar while changes are pending. Plugs into the transcript editor
 * (t3/session-editor-1) as its Apply bar: the editor passes the thread's pending count, run
 * status, the armed mode from the server's PendingApplyService, and the route from `changeRoute`.
 */
export function PendingApplyBar(
  props: PendingApplyBarInput & {
    readonly route: ApplyRoute;
    readonly onApply: () => void;
    readonly onArm: (mode: ApplyMode) => void;
    readonly onCancel: () => void;
  },
) {
  const gt = useGT();
  const view = pendingApplyBarView(props);
  if (view.kind === "hidden") return null;
  const routeBadge =
    props.route === "in_place" ? (
      <Badge
        variant="outline"
        data-testid="apply-route"
        title={gt`Written into the provider's own history`}
      >
        <FilePenLineIcon />
        <T>In place</T>
      </Badge>
    ) : (
      <Badge
        variant="outline"
        data-testid="apply-route"
        title={gt`Continues this thread in a new provider chat`}
      >
        <ArrowRightLeftIcon />
        <T>New chat</T>
      </Badge>
    );
  return (
    <div
      role="status"
      data-testid="pending-apply-bar"
      data-view={view.kind}
      className="flex flex-wrap items-center gap-2 rounded-xl border border-border bg-popover px-3 py-2 text-sm text-foreground shadow-lg/10"
    >
      <Badge variant="secondary" data-testid="apply-pending-count">
        {props.pendingCount}
      </Badge>
      {routeBadge}
      <span className="flex-1" />
      {view.kind === "apply" ? (
        <Button size="sm" onClick={props.onApply}>
          <T>Apply</T>
        </Button>
      ) : null}
      {view.kind === "choose" ? (
        <>
          <Button size="sm" variant="outline" onClick={() => props.onArm("after_turn")}>
            <HourglassIcon />
            <T>Apply after this turn</T>
          </Button>
          <Button size="sm" onClick={() => props.onArm("now")}>
            <ZapIcon />
            <T>Apply now</T>
          </Button>
        </>
      ) : null}
      {view.kind === "armed" ? (
        <>
          <Badge variant="info" size="control" data-testid="apply-armed" data-mode={view.mode}>
            {view.mode === "after_turn" ? <HourglassIcon /> : <ZapIcon />}
            {view.mode === "after_turn" ? <T>After this turn</T> : <T>Now</T>}
          </Badge>
          <Button size="sm" variant="ghost" onClick={props.onCancel}>
            <XIcon />
            <T>Cancel</T>
          </Button>
        </>
      ) : null}
      {view.kind === "applying" ? (
        <Badge variant="info" size="control" data-testid="apply-applying">
          <ZapIcon />
          <T>Applying</T>
        </Badge>
      ) : null}
      {view.kind === "refused" ? (
        <>
          <Badge
            variant="error"
            size="control"
            data-testid="apply-refused"
            data-kind={view.refusal.kind}
          >
            <TriangleAlertIcon />
            {view.refusal.kind === "turn_started" ? <T>A turn started</T> : null}
            {view.refusal.kind === "conflict" ? <T>Changed meanwhile</T> : null}
            {view.refusal.kind === "failed" ? <T>Not applied</T> : null}
            {view.refusal.kind === "over_budget" ? (
              <>
                {Math.ceil(view.refusal.bytes / 1000)} / {Math.floor(view.refusal.budget / 1000)} KB
              </>
            ) : null}
          </Badge>
          <Button size="sm" onClick={props.onApply}>
            <T>Apply</T>
          </Button>
        </>
      ) : null}
    </div>
  );
}
