import { clientCallOwnership } from "@t3tools/client-runtime/conversation/callDriver";
import type { CallState } from "@t3tools/client-runtime/conversation/callMachine";
import { AppState } from "react-native";
import { useSyncExternalStore } from "react";
import { createAgendaCallAdapter } from "@t3tools/client-runtime/conversation/agendaCallAdapter";
import { agendaCallPorts } from "./agendaCallPorts";

let environmentId: string | null = null;
const adapter = createAgendaCallAdapter({
  ...agendaCallPorts(() => environmentId),
  ownership: clientCallOwnership,
});
const { driver } = adapter;

// Once the system's microphone setting grants access, a call that failed on it starts by itself.
AppState.addEventListener("change", (next) => {
  const { phase, failure } = driver.getState();
  if (next === "active" && phase === "failed" && failure?.kind === "mic_denied") {
    void driver.start();
  }
});
// A backgrounded app cannot keep the microphone.
AppState.addEventListener("change", (next) => {
  if (next !== "active") driver.pause();
});

/** The one spoken conversation, shared by the list's orb and every item's call row. */
export const agendaCall = {
  driver,
  host: () => environmentId,
  /** Starts a call with the assistant on `host`, or ends the running one. */
  toggle(host: string | null) {
    const { phase } = driver.getState();
    if (phase === "idle" || phase === "ended") {
      environmentId = host;
      void driver.start();
    } else {
      driver.end();
    }
  },
  retry(host: string | null) {
    environmentId = host;
    void driver.start();
  },
};

export function useAgendaCall(): CallState {
  return useSyncExternalStore(driver.subscribe, driver.getState, driver.getState);
}
