import { CallPortError, createCallDriver } from "@t3tools/client-runtime/conversation/callDriver";
import type { CallFailureKind, CallState } from "@t3tools/client-runtime/conversation/callMachine";
import { msg } from "gt-i18n";
import { useSyncExternalStore } from "react";

import { m } from "../../i18n/messages.ts";

/** What the orb shows, read from the call driver's phase and nothing else. */
export type OrbView =
  | { readonly kind: "idle" }
  | { readonly kind: "live"; readonly paused: boolean; readonly typing: boolean; readonly pending: boolean }
  | { readonly kind: "failed"; readonly reason: CallFailureKind; readonly message: string };

export function orbViewOf(state: Pick<CallState, "phase" | "failure">): OrbView {
  switch (state.phase) {
    case "idle":
    case "ended":
      return { kind: "idle" };
    case "failed":
      return {
        kind: "failed",
        reason: state.failure?.kind ?? "call_dropped",
        message: state.failure?.message ?? "",
      };
    case "paused":
      return { kind: "live", paused: true, typing: false, pending: false };
    case "typing":
      return { kind: "live", paused: false, typing: true, pending: false };
    case "starting":
      return { kind: "live", paused: false, typing: false, pending: true };
    default:
      return { kind: "live", paused: false, typing: false, pending: false };
  }
}

/**
 * Ports for this app. Capture, the assistant thread and spoken replies are not available here
 * yet (no read-aloud voice or assistant thread plumbing), so opening the call fails up front with
 * that in words, and the driver reports it as voice_unavailable.
 */
const unavailable = () =>
  new CallPortError({
    kind: "voice_unavailable",
    message: m(msg("The Agenda conversation is not available in this app yet")),
  });

export const agendaCall = createCallDriver({
  now: () => Date.now(),
  every: (ms, tick) => {
    const handle = setInterval(tick, ms);
    return () => clearInterval(handle);
  },
  openCapture: () => Promise.reject(unavailable()),
  send: () => Promise.reject(unavailable()),
  play: () => Promise.reject(unavailable()),
});

export const useAgendaCall = () =>
  useSyncExternalStore(agendaCall.subscribe, agendaCall.getState, agendaCall.getState);
