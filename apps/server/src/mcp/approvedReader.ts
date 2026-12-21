import type {
  OrchestratorMcpApprovedReaderInput,
  OrchestratorMcpApprovedReaderResult,
  ServerProvider,
} from "@t3tools/contracts";
import {
  isProviderAvailable,
  resolveProjectProviderInstanceEnabled,
  type ProjectId,
  type RuntimeMode,
  type ServerSettings,
} from "@t3tools/contracts";
import { modelUsageState, seatRunsRuntimeMode } from "@t3tools/shared/usageLimits";

const APPROVED_FAMILIES = [
  /^(?:claude-)?(?:haiku(?:[-.]\d+)*|\d+(?:[-.]\d+)*-haiku)$/i,
  /^gpt-[\d.]+-luna$/i,
  /^(?:gemini-[\d.]+-)?hydrogen(?:[-.]\d+)*$/i,
];

export function selectApprovedReader(input: {
  readonly fixed: OrchestratorMcpApprovedReaderInput;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly eligible: (provider: ServerProvider) => boolean;
  readonly hidden: (provider: ServerProvider, model: string) => boolean;
  readonly nowMs: number;
}): OrchestratorMcpApprovedReaderResult {
  const { fixed } = input;
  let best: Extract<OrchestratorMcpApprovedReaderResult, { status: "selected" }> | undefined;
  let bestRank = Infinity;
  for (const provider of input.providers) {
    if (
      (fixed.providerInstanceId !== undefined &&
        provider.instanceId !== fixed.providerInstanceId) ||
      !input.eligible(provider)
    ) {
      continue;
    }
    for (const model of provider.models) {
      const slug = model.slug.split("/").at(-1) ?? model.slug;
      const rank =
        fixed.model === undefined
          ? APPROVED_FAMILIES.findIndex((family) => family.test(slug))
          : model.slug === fixed.model || model.aliases?.includes(fixed.model)
            ? 0
            : -1;
      if (
        rank < 0 ||
        rank >= bestRank ||
        (fixed.model === undefined && !model.isCustom && input.hidden(provider, model.slug)) ||
        provider.subProviders?.some(
          (entry) => entry.name === model.subProvider && entry.unavailableReason !== undefined,
        ) ||
        modelUsageState(provider, model.slug, input.nowMs).state !== "room"
      ) {
        continue;
      }
      best = {
        status: "selected",
        target: {
          providerInstanceId: provider.instanceId,
          driverKind: provider.driver,
          model: fixed.model ?? model.slug,
        },
      };
      if (rank === 0) return best;
      bestRank = rank;
    }
  }
  return (
    best ?? {
      status: "unavailable",
      reason:
        fixed.model !== undefined || fixed.providerInstanceId !== undefined
          ? "fixed_target_unavailable"
          : "no_eligible_approved_model",
    }
  );
}

export function providerConstraints(
  provider: ServerProvider | undefined,
  supportsOrchestrationV2: boolean,
): ReadonlyArray<string> {
  const constraints: Array<string> = [];
  if (!supportsOrchestrationV2) {
    constraints.push("No V2 provider adapter is registered.");
  }
  if (provider === undefined) return constraints;
  if (!isProviderAvailable(provider)) {
    constraints.push(provider.unavailableReason ?? "Provider driver is unavailable.");
  }
  if (!provider.enabled) {
    constraints.push("Provider instance is disabled.");
    // Disabled snapshots contain placeholders for installation, health, and auth.
    return constraints;
  }
  if (!provider.installed) constraints.push("Provider executable is not installed.");
  if (provider.status === "error" || provider.status === "disabled") {
    constraints.push(provider.message ?? `Provider status is ${provider.status}.`);
  }
  if (provider.auth.status === "unauthenticated") {
    constraints.push("Provider is not authenticated.");
  }
  return constraints;
}

export function readerEligible(
  provider: ServerProvider,
  settings: ServerSettings,
  projectId: ProjectId,
  group: ServerSettings["providerInstances"][ServerProvider["instanceId"]]["seatGroup"],
  runtimeMode: RuntimeMode,
  adapters: ReadonlySet<ServerProvider["instanceId"]>,
) {
  return (
    resolveProjectProviderInstanceEnabled(settings, projectId, provider.instanceId) &&
    settings.providerInstances[provider.instanceId]?.seatGroup === group &&
    seatRunsRuntimeMode(provider, runtimeMode) &&
    providerConstraints(provider, adapters.has(provider.instanceId)).length === 0
  );
}
