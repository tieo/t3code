import { useAtomValue } from "@effect/atom-react";
import { createAgendaAtom, type AgendaRow } from "@t3tools/client-runtime/state/agenda";
import {
  agendaEffectiveScope,
  agendaInitialScope,
  agendaListV3,
  type AgendaRowV3,
  type AgendaThreadState,
} from "@t3tools/client-runtime/state/agenda-v3";
import { useMemo } from "react";

import { useSecondClock } from "../../lib/useSecondClock.ts";
import { serverEnvironment, environmentSession } from "../../state/server.ts";
import { workspaceConnections } from "../../state/threadList.ts";
import { environmentProjects, environmentThreadShells } from "../../state/threads.ts";
import { agendaThreadStateOf } from "./agendaPresentation.ts";
import { agendaStreamOrder, useAgendaUi } from "./agendaStore.ts";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

export const agendaAtom = createAgendaAtom(
  workspaceConnections.environmentsAtom,
  serverEnvironment,
  environmentSession,
);

export const PAGE = 50;

/** The live list for the open chat and the Agenda's kept scope, search and paging. */
export function useAgendaList(current: ScopedThreadRef | null, host: string | null) {
  const data = useAtomValue(agendaAtom);
  const shells = useAtomValue(environmentThreadShells.visibleThreadShellsAtom);
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const ui = useAgendaUi();
  const now = useSecondClock(true, (ms) => Math.floor(ms / 60000) * 60000);
  const selected = agendaEffectiveScope(ui.scope ?? agendaInitialScope(current), current);
  const threadStates = useMemo(
    () =>
      new Map<string, AgendaThreadState>(
        shells.map((shell) => [
          JSON.stringify([shell.environmentId, shell.id]),
          agendaThreadStateOf(shell),
        ]),
      ),
    [shells],
  );
  const rows = data.rows as readonly AgendaRowV3[];
  const list = useMemo(
    () =>
      agendaListV3({
        rows,
        scope: selected,
        current,
        shells,
        now,
        host,
        query: ui.query,
        threadStates,
        pageSize: PAGE,
        loaded: ui.loaded,
        assistantBacklog: data.assistantBacklog,
      }),
    [
      rows,
      selected,
      current,
      shells,
      now,
      host,
      ui.query,
      threadStates,
      ui.loaded,
      data.assistantBacklog,
    ],
  );
  const raw = useMemo(() => new Map<string, AgendaRow>(rows.map((row) => [row.key, row])), [rows]);
  const order = useMemo(
    () =>
      agendaStreamOrder(
        list.sections.flatMap((section) => section.rows.map((row) => row.key)),
        ui.later,
      ),
    [list, ui.later],
  );
  const projectNames = useMemo(
    () => new Map(projects.map((p) => [JSON.stringify([p.environmentId, p.id]), p.title])),
    [projects],
  );
  return { data, list, raw, order, scope: selected, query: ui.query, now, projectNames };
}
