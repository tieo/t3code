import {
  DEFAULT_MODEL_BY_PROVIDER,
  PROVIDER_DEFINITIONS,
  PROVIDER_DISPLAY_NAMES,
} from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isProviderAvailable,
  type ServerConfig,
  type ServerProvider,
} from "@t3tools/contracts/server";
import { formatMessageTimestamp } from "@t3tools/shared/messageTimestamp";
import { mSource, msg, type M, type Msg } from "gt-i18n";

import { isProviderCheckPending } from "./state/providerInstanceDisplay.ts";

export type ProviderStatusKey = "disabled" | "error" | "neutral" | "ready" | "warning";

/** The server names a custom endpoint in English; other auth labels are product or plan names. */
export function providerAuthLabel(
  auth: Pick<ServerProvider["auth"], "label" | "type">,
  resolve: M = mSource,
): string | undefined {
  if (auth.type === "customEndpoint") return resolve(msg("Custom API endpoint"));
  return auth.label ?? auth.type;
}

// Antigravity's local health check verifies installation, not Google sign-in.
// API-key and Agent Platform warnings still need attention.
function isAntigravitySignInUnchecked(provider: ServerProvider): boolean {
  return (
    provider.driver === "antigravity" &&
    provider.installed &&
    provider.status === "warning" &&
    provider.auth.status === "unknown" &&
    (provider.auth.type === undefined ||
      provider.auth.type === "oauth-personal" ||
      provider.auth.type === "oauth-business")
  );
}

export function getProviderStatusKey(provider: ServerProvider | undefined): ProviderStatusKey {
  if (provider?.unknownSince !== undefined) return "neutral";
  if (provider && !provider.enabled) return "disabled";
  if (provider && isAntigravitySignInUnchecked(provider)) return "neutral";
  return provider?.status ?? "warning";
}

export function getProviderSummary(
  provider: ServerProvider | undefined,
  resolve: M = mSource,
  formatTime: (iso: string) => string = formatMessageTimestamp,
) {
  if (!provider) {
    return {
      headline: resolve(msg("Checking provider status")),
      detail: resolve(
        msg("Waiting for the server to report installation and authentication details."),
      ),
    };
  }
  // The last check could not run, so every other field is the reading from before then.
  if (provider.unknownSince !== undefined) {
    return {
      headline: resolve(msg`Status unknown since ${{ time: formatTime(provider.unknownSince) }}`),
      detail: null,
    };
  }
  if (!provider.enabled || provider.status === "disabled") {
    return {
      headline: resolve(msg({ context: "provider status" })`Disabled`),
      detail:
        provider.message ??
        resolve(msg("This provider is installed but disabled for new sessions in T3 Code.")),
    };
  }
  // An ACP agent that is not prepared reports the same fields as one still being checked.
  if (
    isProviderAvailable(provider) &&
    provider.driver !== "acpRegistry" &&
    isProviderCheckPending(provider)
  ) {
    return {
      headline: resolve(msg("Checking provider status")),
      detail: provider.message ?? null,
    };
  }
  if (!provider.installed) {
    return {
      headline: resolve(msg({ context: "provider status, CLI is missing" })`Not found`),
      detail: provider.message ?? resolve(msg("CLI not detected on PATH.")),
    };
  }
  if (provider.auth.status === "unauthenticated") {
    const authLabel = providerAuthLabel(provider.auth, resolve);
    return {
      headline: authLabel
        ? resolve(msg`Not authenticated · ${{ method: authLabel }}`)
        : resolve(msg("Not authenticated")),
      detail: provider.message ?? null,
    };
  }
  if (isAntigravitySignInUnchecked(provider)) {
    return {
      headline: resolve(msg("Installed · Sign-in not checked")),
      detail: provider.message ?? null,
    };
  }
  if (provider.status === "warning") {
    return {
      headline: resolve(msg("Needs attention")),
      detail:
        provider.message ??
        resolve(msg("The provider is installed, but the server could not fully verify it.")),
    };
  }
  if (provider.status === "error") {
    return {
      headline: resolve(msg({ context: "provider status" })`Unavailable`),
      detail: provider.message ?? resolve(msg("The provider failed its startup checks.")),
    };
  }
  if (provider.auth.status === "authenticated") {
    const authLabel = providerAuthLabel(provider.auth, resolve);
    return {
      headline: authLabel
        ? resolve(msg`Authenticated · ${{ method: authLabel }}`)
        : resolve(msg("Authenticated")),
      detail: provider.message ?? null,
    };
  }
  return {
    headline: resolve(msg({ context: "provider status" })`Available`),
    detail: provider.message ?? null,
  };
}

/** An instance's status under its effective switch, which a project override can move off the snapshot's. */
export function getProviderInstanceSummary(
  provider: ServerProvider | undefined,
  enabled: boolean,
  resolve: M = mSource,
  formatTime?: (iso: string) => string,
) {
  return enabled
    ? getProviderSummary(provider && { ...provider, enabled }, resolve, formatTime)
    : { headline: resolve(msg({ context: "provider status" })`Disabled`), detail: null };
}

export function getProviderVersionLabel(version: string | null | undefined) {
  if (!version) return null;
  const antigravity = /^agy_acp_server_(\d{4})(\d{2})(\d{2})_\d+(?:_(\w+))?$/.exec(version);
  if (antigravity) {
    const [, year, month, day, candidate] = antigravity;
    return `${year}-${month}-${day}${candidate ? ` ${candidate}` : ""}`;
  }
  return /^\d/.test(version) ? `v${version}` : version;
}

export function providerSendBlock(
  provider:
    | Pick<
        ServerProvider,
        | "driver"
        | "displayName"
        | "installed"
        | "auth"
        | "availability"
        | "unavailableReason"
        | "models"
        | "status"
        | "unknownSince"
        | "modelsIncomplete"
        | "modelsRetained"
      >
    | null
    | undefined,
  model: string,
  seatGroup?: string,
): Msg | string | null {
  if (!provider || provider.unknownSince || isProviderCheckPending(provider)) return null;
  const name = provider.displayName ?? PROVIDER_DISPLAY_NAMES[provider.driver] ?? provider.driver;
  if (seatGroup || provider.auth.type === "customEndpoint" || provider.auth.endpoint) return null;
  if (!provider.installed && provider.status !== "disabled") {
    return msg`Install ${{ name }} in provider settings before sending.`;
  }
  if (provider.auth.status === "unauthenticated") {
    return msg`Sign in to ${{ name }} in provider settings before sending.`;
  }
  if (provider.availability === "unavailable") {
    return provider.unavailableReason ?? msg("Unavailable");
  }
  if (provider.auth.status === "unknown") return null;
  // Antigravity's account supplies the whole catalog. Other drivers can accept models
  // outside their reported catalogs, including custom models and gateway models.
  if (
    !PROVIDER_DEFINITIONS[provider.driver]?.completeModelCatalog ||
    provider.modelsIncomplete ||
    provider.modelsRetained
  ) {
    return null;
  }
  const slug = model.trim();
  if (!slug) return msg`Choose a model for ${{ name }} before sending.`;
  if (provider.models.length === 0) {
    return msg`Refresh models for ${{ name }} in provider settings before sending.`;
  }
  if (
    provider.status === "ready" &&
    slug !== DEFAULT_MODEL_BY_PROVIDER[provider.driver] &&
    !provider.models.some((entry) => entry.slug === slug || entry.aliases?.includes(slug))
  ) {
    return msg`That model is no longer available for ${{ name }}. Choose another model.`;
  }
  return null;
}

export function getProviderSendBlockReason(
  provider: Parameters<typeof providerSendBlock>[0],
  model: string,
  resolve: M = mSource,
  seatGroup?: string,
): string | null {
  const block = providerSendBlock(provider, model, seatGroup);
  return block === null || typeof block === "string" ? block : resolve(block);
}

export function modelSelectionSendBlockReason(
  config: ServerConfig | null | undefined,
  selection: ModelSelection | null,
  m?: M,
): string | null {
  if (!config || !selection) return null;
  return getProviderSendBlockReason(
    config.providers.find((candidate) => candidate.instanceId === selection.instanceId),
    selection.model,
    m,
    config.settings?.providerInstances[selection.instanceId]?.seatGroup,
  );
}
