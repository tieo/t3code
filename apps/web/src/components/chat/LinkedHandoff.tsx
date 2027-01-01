import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { HandoffRequestItem } from "@t3tools/client-runtime/handoff-request";
import { linkedHandoffModel, type LinkedThreadTarget } from "@t3tools/client-runtime/linked-thread";
import {
  linkedThreadPullState,
  createHandoffPullLinks,
  pullLinkedThread,
} from "@t3tools/client-runtime/state/peerLinks";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { Link, useNavigate, useRouter } from "@tanstack/react-router";
import { PlugIcon } from "lucide-react";
import { Spinner } from "../ui/spinner";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import { T, useGT } from "gt-react";
import { useRef, useState } from "react";

import { useEnvironmentSettings } from "~/hooks/useSettings";
import { isProviderInstancePickerReady, providerInstanceEntriesFor } from "~/providerInstances";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useEnvironmentProviders } from "~/state/environments";
import { peerLinkEnvironment } from "~/state/peerLinks";
import { environmentServerConfigsAtom } from "~/state/server";
import { environmentSession } from "~/state/session";
import { threadHandoffEnvironment } from "~/state/threadHandoff";
import { buildThreadRouteParams } from "~/threadRoutes";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { ProviderModelPicker } from "./ProviderModelPicker";
import { TraitsPicker } from "./TraitsPicker";
import { useHandoffProject } from "./useHandoffProject";
import * as Atom from "effect/reactivity/Atom";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";

const pullLinks = createHandoffPullLinks({
  configs: environmentServerConfigsAtom,
  session: environmentSession.sessionStateAtom,
  peers: peerLinkEnvironment,
  handoff: threadHandoffEnvironment,
});

const inactive = Atom.make(null);

export function useLinkedMoveNotice(
  target: LinkedThreadTarget,
  pending: boolean,
): ComposerBannerStackItem | null {
  const links = useAtomValue(pending ? pullLinks(target.viaEnvironmentId) : inactive);
  const gt = useGT();
  if (links === null) return null;
  const state = linkedThreadPullState(links, target.environmentId);
  if (state === "ready") return null;
  const title = () => {
    switch (state) {
      case "checking":
        return gt`Checking…`;
      case "unsupported":
        return gt`Unsupported`;
      case "forbidden":
        return gt`Limited permissions`;
      case "missing":
        return gt`Not connected`;
      case "limited":
        return gt`Limited access`;
      case "expired":
        return gt({ context: "status of a link between two machines" })`Expired`;
      case "unreachable":
        return gt`Not answering`;
      case "failing":
      case "failed":
        return gt`Connection failed`;
    }
  };
  return {
    id: "move",
    variant: state === "checking" ? "info" : "warning",
    icon: state === "checking" ? <Spinner size="sm" /> : <PlugIcon />,
    title: gt`Move thread`,
    description: title(),
    actions:
      state === "checking" ? null : (
        <Button render={<Link to="/settings/connections" />} size="sm" variant="outline">
          <T>Open Environments</T>
        </Button>
      ),
  };
}

type LinkedHandoffProps = {
  target: LinkedThreadTarget;
  request: HandoffRequestItem;
  via: string;
};
export function LinkedHandoff(props: LinkedHandoffProps) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        size="sm"
        variant="outline"
        onClick={() => setOpen(true)}
      >{gt`Move to ${{ machine: props.via }}`}</Button>
      {open && <LinkedHandoffDialog {...props} close={() => setOpen(false)} />}
    </>
  );
}
function LinkedHandoffDialog(props: LinkedHandoffProps & { close: () => void }) {
  const { target, request, via, close } = props;
  const destination = target.viaEnvironmentId;

  const gt = useGT();
  const navigate = useNavigate();
  const router = useRouter();

  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const project = useHandoffProject(target, destination, true, busy, []);
  const settings = useEnvironmentSettings(destination);
  const providers = useEnvironmentProviders().get(destination) ?? [];
  const entries = providerInstanceEntriesFor(providers, settings, project.projectId ?? null).filter(
    isProviderInstancePickerReady,
  );
  const [picked, setPicked] = useState<ModelSelection | null>(null);
  const active = entries.find(
    (entry) =>
      entry.instanceId === picked?.instanceId &&
      entry.models.some((model) => model.slug === picked.model),
  );
  const selection = active && picked ? linkedHandoffModel(picked, active.models) : null;
  const first = entries.find((entry) => entry.models.length > 0);
  const modelOptions = new Map(entries.map((entry) => [entry.instanceId, entry.models]));

  const move = async () => {
    if (inFlight.current || !selection || !project.projectId) return;
    if (
      linkedThreadPullState(appAtomRegistry.get(pullLinks(destination)), target.environmentId) !==
      "ready"
    ) {
      setError(gt`The thread could not be moved.`);
      return;
    }
    inFlight.current = true;
    setBusy(true);
    setError(null);
    const startedOn = router.state.location.href;
    const result = await pullLinkedThread(
      appAtomRegistry,
      threadHandoffEnvironment,
      target,
      request,
      project.projectId,
      selection,
    );
    inFlight.current = false;
    setBusy(false);
    if (!result.moved) {
      setError(result.error ?? gt`The thread could not be moved.`);
      return;
    }
    close();
    if (router.state.location.href === startedOn)
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(scopeThreadRef(destination, result.moved.threadId)),
      });
  };
  return (
    <Dialog
      open
      onOpenChange={(value) => {
        if (!busy && !value) close();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{gt`Move to ${{ machine: via }}`}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-3">
            <p className="text-sm break-words">{target.title || target.label}</p>
            {project.picker ?? gt`No project is available on this machine.`}
            {project.projectId &&
              (first ? (
                <div className="flex flex-wrap gap-2">
                  <ProviderModelPicker
                    environmentId={destination}
                    activeInstanceId={active?.instanceId ?? first.instanceId}
                    model={active && picked ? picked.model : ""}
                    lockedProvider={null}
                    instanceEntries={entries}
                    modelOptionsByInstance={modelOptions}
                    disabled={busy}
                    {...(!active ? { triggerLabel: gt`Model` } : {})}
                    onInstanceModelChange={(instanceId, model) => {
                      const next = pickModelSelection(selection, instanceId, model);
                      setPicked(
                        linkedHandoffModel(next, modelOptions.get(instanceId) ?? []) ?? next,
                      );
                      setError(null);
                    }}
                  />
                  {picked && active ? (
                    <TraitsPicker
                      provider={active.driverKind}
                      instanceId={active.instanceId}
                      models={active.models}
                      model={picked.model}
                      modelOptions={selection?.options ?? []}
                      disabled={busy}
                      allowPromptInjectedEffort={false}
                      onModelOptionsChange={(options) =>
                        setPicked(createModelSelection(picked.instanceId, picked.model, options))
                      }
                    />
                  ) : null}
                </div>
              ) : (
                gt`No providers available`
              ))}
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" size="sm" disabled={busy} onClick={close}>
            <T>Cancel</T>
          </Button>
          <Button
            size="sm"
            disabled={busy || !project.projectId || !selection}
            onClick={() => void move()}
          >
            {busy ? gt`Moving to ${{ machine: via }}…` : gt`Move thread`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
