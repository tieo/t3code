import type { AgendaServerActions } from "./agendaActions";

const notYet = (what: string) => () =>
  Promise.reject(new Error(`This server does not offer ${what} yet`));

/**
 * The two server calls the Agenda taps make. They are rejected here until the server's
 * contracts carry `startRequestThread` and `retryDecisionMock`; the tap states already run
 * against them, so wiring is these two bodies.
 */
export const agendaServerActions: AgendaServerActions = {
  startRequestThread: notYet("starting a thread for a request"),
  retryDecisionMock: notYet("reloading a mock"),
};
