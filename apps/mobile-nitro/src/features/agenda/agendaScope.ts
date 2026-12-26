import { agendaScopeSegments, type AgendaScopeV3 } from "@t3tools/client-runtime/state/agenda-v3";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

export const NO_CHAT_TOOLTIP = "No chat is open";

/** The three segments with their disabled state and the tooltip a disabled one carries. */
export function agendaScopeAvailability(current: ScopedThreadRef | null) {
  return agendaScopeSegments(current).map(({ scope, disabled }) => ({
    scope: scope as AgendaScopeV3,
    disabled,
    tooltip: disabled ? NO_CHAT_TOOLTIP : null,
  }));
}
