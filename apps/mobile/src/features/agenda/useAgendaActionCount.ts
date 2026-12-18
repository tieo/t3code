import { useAtomValue } from "@effect/atom-react";

import { agendaAtom } from "./useAgendaV3";

/** How many Agenda rows wait on the user, for the badge of the bar entry. */
export function useAgendaActionCount() {
  return useAtomValue(agendaAtom).rows.filter((row) => row.section === "needs_you").length;
}
