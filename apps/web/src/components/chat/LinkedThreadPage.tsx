import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { Navigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { lazy, Suspense, useState } from "react";

import { isElectron } from "~/env";
import { textDirection } from "~/textDirection";
import { linkedThreadSurface } from "../../linkedThreadSurface";
import {
  useEnvironment,
  useEnvironmentConnected,
  useEnvironmentLabel,
  useEnvironments,
  useRetainedRelayEnvironments,
} from "../../state/environments";
import { useVisibleThreadShells } from "../../state/entities";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { SidebarInset } from "../ui/sidebar";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { LinkedThread } from "./LinkedThreadPane";

const AddEnvironmentDialog = lazy(async () => ({
  default: (await import("../settings/AddEnvironmentDialog")).AddEnvironmentDialog,
}));

function DirectConnection({
  retry,
  environmentId,
  threadId,
}: {
  retry: () => void;
  environmentId: EnvironmentId;
  threadId: ThreadId;
}) {
  const gt = useGT();
  const { environments, isReady } = useEnvironments();
  const machines = useRetainedRelayEnvironments();
  const handoff = useVisibleThreadShells().find(
    ({ handoff }) =>
      handoff?.state === "departed" &&
      handoff.environmentId === environmentId &&
      handoff.threadId === threadId,
  )?.handoff;
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!isReady) return <Spinner size="md" />;
  if (environments.some((entry) => entry.environmentId === environmentId)) {
    return (
      <Navigate
        to="/$environmentId/$threadId"
        params={buildThreadRouteParams(scopeThreadRef(environmentId, threadId))}
        replace
      />
    );
  }
  const label = machines.get(environmentId)?.environment.label || handoff?.label || environmentId;
  return (
    <div className="chat-composer-lane flex flex-1 flex-col items-center justify-center gap-3 px-4">
      <h1 className="max-w-full text-center font-medium wrap-anywhere">{gt`Connect to ${{ environment: label }}`}</h1>
      <Button size="sm" onClick={retry}>
        <T>Try again</T>
      </Button>
      <Suspense fallback={<Spinner size="md" />}>
        <AddEnvironmentDialog
          open={open}
          onOpenChange={(next) => {
            setOpen(next);
            if (!next) setError(null);
          }}
          prefill={{ environmentId, label, host: null }}
          routeTarget={null}
          savedEnvironments={environments.filter(
            (entry) => entry.entry.target._tag !== "PrimaryConnectionTarget",
          )}
          error={error}
          onErrorChange={setError}
        />
      </Suspense>
    </div>
  );
}

/**
 * A linked environment's thread on the main screen, read through `viaEnvironmentId`. Once this
 * client is connected to the thread's own environment, the thread opens there instead.
 */
export function LinkedThreadPage(props: {
  readonly viaEnvironmentId: EnvironmentId;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** Pair with the thread's environment at once instead of waiting for "Connect to interact". */
  readonly autoConnect?: boolean;
}) {
  const { viaEnvironmentId, environmentId, threadId } = props;
  const gt = useGT();
  const ownLabel = useEnvironmentLabel(environmentId);
  const connected = useEnvironmentConnected(environmentId);
  const linkedLabel = useLinkedEnvironments(connected ? null : viaEnvironmentId, environmentId).get(
    environmentId,
  );
  if (connected) {
    return (
      <Navigate
        to="/$environmentId/$threadId"
        params={buildThreadRouteParams(scopeThreadRef(environmentId, threadId))}
        replace
      />
    );
  }
  const surface = linkedThreadSurface({
    viaEnvironmentId,
    environmentId,
    threadId,
    label: ownLabel ?? linkedLabel ?? gt`a linked environment`,
    title: null,
  });
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <LinkedThread
        key={surface.id}
        panelRef={null}
        surface={surface}
        visible
        autoConnect={props.autoConnect === true}
        renderMissingLink={(retry) => (
          <DirectConnection retry={retry} environmentId={environmentId} threadId={threadId} />
        )}
        renderHeader={(title) => (
          <WorkspacePageHeader electron={isElectron} className="relative bg-background">
            <WorkspaceBreadcrumb ariaLabel={gt`Thread breadcrumb`}>
              <WorkspaceBreadcrumbItem current>
                <h1 className="truncate" dir={textDirection(title)}>
                  {title}
                </h1>
              </WorkspaceBreadcrumbItem>
            </WorkspaceBreadcrumb>
          </WorkspacePageHeader>
        )}
      />
    </SidebarInset>
  );
}
