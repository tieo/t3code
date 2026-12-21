import type { ProviderInstanceId, ServerProvider } from "@t3tools/contracts";

/**
 * Whether a thread can hold a voice conversation. `unsupported` hides every
 * voice entry point; `unavailable` shows them disabled with `reason`.
 */
export type VoiceAvailability =
  | { readonly kind: "unsupported" }
  | { readonly kind: "unavailable"; readonly reason: string }
  | { readonly kind: "ready" };

const VOICE_UNSUPPORTED: VoiceAvailability = { kind: "unsupported" };

export function resolveVoiceAvailability(input: {
  /** The provider instance that runs (or will run) the thread's turns. */
  readonly provider: Pick<ServerProvider, "supportsVoice"> | null | undefined;
  readonly hasMessages: boolean;
  readonly hasSession: boolean;
  readonly canOperateThread?: boolean;
}): VoiceAvailability {
  if (input.provider?.supportsVoice !== true) return VOICE_UNSUPPORTED;
  if (input.canOperateThread === false) {
    return { kind: "unavailable", reason: "This connection cannot operate threads" };
  }
  if (input.hasMessages && !input.hasSession) {
    return {
      kind: "unavailable",
      reason: "The provider session is no longer running. Send a message first.",
    };
  }
  return { kind: "ready" };
}

/** The thread fields voice availability reads (orchestrator V2 thread shells). */
export interface VoiceThread {
  readonly providerInstanceId: ProviderInstanceId;
  readonly latestUserMessageAt: string | null;
  readonly activeProviderThreadId: string | null;
}

/** Voice follows the provider instance that owns the thread. */
export function resolveThreadVoiceAvailability(
  thread: VoiceThread,
  providers: ReadonlyArray<ServerProvider>,
  canOperateThread = true,
): VoiceAvailability {
  return resolveVoiceAvailability({
    provider: providers.find((provider) => provider.instanceId === thread.providerInstanceId),
    hasMessages: thread.latestUserMessageAt !== null,
    hasSession: thread.activeProviderThreadId !== null,
    canOperateThread,
  });
}
