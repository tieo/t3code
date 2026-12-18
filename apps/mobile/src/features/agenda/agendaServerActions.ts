import type { AgendaServerActions } from "./agendaActions";

const unavailable = () => Promise.reject(new Error("This action is not available here"));

let installed: AgendaServerActions = {
  startRequestThread: unavailable,
  retryDecisionMock: unavailable,
};

/** The app installs the live calls when its Agenda screens load; anything else keeps the refusal. */
export function installAgendaServerActions(actions: AgendaServerActions) {
  installed = actions;
}

export const agendaServerActions: AgendaServerActions = {
  startRequestThread: (input) => installed.startRequestThread(input),
  retryDecisionMock: (input) => installed.retryDecisionMock(input),
};
