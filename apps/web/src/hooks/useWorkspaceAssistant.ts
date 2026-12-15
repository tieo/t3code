import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope, CommandId } from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import { useRouter } from "@tanstack/react-router";
import { msg } from "gt-react";

import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { m } from "~/i18n/messages";
import { resolveProjectDefaultProviderModelSelection } from "~/providerInstances";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentServerConfigsAtom } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { useEnvironments, usePrimaryEnvironmentId } from "~/state/environments";
import { orchestrationEnvironment } from "~/state/orchestration";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { useScratchProject } from "./useScratchProject";
import { useThreadRouteRef } from "./useThreadRouteTarget";

const lookup = orchestrationEnvironment.workspaceAssistant;

function fail(description: string) {
  toastManager.add(
    stackedThreadToast({ type: "error", title: m(msg("Could not open a thread")), description }),
  );
}

function reportFailure(result: Extract<AtomCommandResult<unknown, unknown>, { _tag: "Failure" }>) {
  if (!isAtomCommandInterrupted(result)) {
    fail(thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")));
  }
}

export function useWorkspaceAssistant() {
  const router = useRouter();
  const { environments } = useEnvironments();
  const primary = usePrimaryEnvironmentId();
  const current = useThreadRouteRef();
  const environmentId =
    primary ??
    current?.environmentId ??
    (environments.length === 1 ? environments[0]!.environmentId : null);
  const target = environments.find((entry) => entry.environmentId === environmentId);
  const canRead = useAtomValue(lookup.permissionAtom(environmentId));
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const { openScratchProject } = useScratchProject();
  const locate = useAtomCommand(lookup, { reportFailure: false });
  const create = useAtomCommand(orchestrationEnvironment.launchThread, { reportFailure: false });

  if (
    !environmentId ||
    !canRead ||
    !canOperate ||
    target?.connection.phase !== "connected" ||
    target.serverConfig?.workspaceAssistant !== true
  )
    return null;

  const open = async () => {
    const location = router.state.location;
    const request = { environmentId, input: {} };
    const found = await locate(request);
    if (found._tag === "Failure") return reportFailure(found);
    if (router.state.location !== location) return;
    const { threadId, exists } = found.value;
    if (!exists) {
      const project = await openScratchProject(environmentId);
      if (!project || router.state.location !== location) return;
      const config = appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId);
      if (!config) return fail(m(msg("T3 Code could not open a new thread.")));
      const { settings } = resolveProjectSettings(config.settings, project.id, project);
      const { selection } = resolveNewThreadModelSelection({
        defaultSelection:
          settings.defaultModelSelection ??
          resolveProjectDefaultProviderModelSelection(
            config.providers,
            config.settings,
            project.id,
          ),
        modelChain: config.settings.modelChain,
        providers: config.providers,
        settings: config.settings,
        projectId: project.id,
        runtimeMode: settings.defaultRuntimeMode,
        now: Date.now(),
      });
      if (!selection) return fail(m(msg("No provider available")));
      const created = await create({
        environmentId,
        input: {
          commandId: CommandId.make(`launch:${threadId}`),
          threadId,
          projectId: project.id,
          title: m(msg("Assistant")),
          modelSelection: selection,
          runtimeMode: settings.defaultRuntimeMode,
          interactionMode: "default",
          workspaceStrategy: { type: "root" },
        },
      });
      if (created._tag === "Failure") {
        // Another client can win creation, or the acknowledgement can be lost.
        const check = await locate(request);
        if (check._tag === "Failure" || !check.value.exists || check.value.threadId !== threadId) {
          return reportFailure(created);
        }
      }
    }
    if (router.state.location === location) {
      await router.navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
      });
    }
  };

  return async () => {
    const pending = toastManager.add({ type: "loading", title: m(msg("Assistant")), timeout: 0 });
    await open().finally(() => toastManager.close(pending));
  };
}
