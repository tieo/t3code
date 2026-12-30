import { modelUsageState } from "@t3tools/shared/usageLimits";
import type {
  OrchestratorMcpApprovedReaderInput,
  OrchestratorMcpApprovedReaderResult,
} from "@t3tools/contracts/orchestratorMcp";
import type { ServerProvider } from "@t3tools/contracts/server";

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
