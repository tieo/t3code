import { useSyncExternalStore } from "react";

import { onAppStateChange } from "../../platform/deviceSignals.ts";
import { createAgendaCallAdapter } from "@t3tools/client-runtime/conversation/agendaCallAdapter";
import { agendaCallPorts } from "./agendaCallPorts.ts";

let environmentId: string | null = null;
const adapter = createAgendaCallAdapter(agendaCallPorts(() => environmentId));

/** The one spoken conversation, shared by the list's orb and every item's call row. */
export const agendaCall = {
  ...adapter.driver,
  /** Starts a call with the assistant on `host`; a call that runs keeps running. */
  begin(host: string | null) {
    environmentId = host ?? environmentId;
    void adapter.driver.start();
  },
};

// A backgrounded app cannot keep the microphone; once the system setting grants it, a call that
// failed on it starts again by itself.
onAppStateChange((next) => {
  const { phase, failure } = adapter.driver.getState();
  if (next === "active" && phase === "failed" && failure?.kind === "mic_denied") {
    void adapter.driver.start();
  } else if (next !== "active" && next !== "inactive") {
    adapter.driver.pause();
  }
});

export const useAgendaCall = () =>
  useSyncExternalStore(adapter.driver.subscribe, adapter.driver.getState, adapter.driver.getState);
