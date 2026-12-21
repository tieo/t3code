import { useAtomValue } from "@effect/atom-react";
import { createAgendaAtom, type AgendaRow } from "@t3tools/client-runtime/state/agenda";
import {
  agendaProjectOptions,
  agendaListV3,
  type AgendaRowV3,
  type AgendaThreadState,
} from "@t3tools/client-runtime/state/agenda-v3";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useMemo } from "react";

import { useSecondClock } from "../../lib/useSecondClock.ts";
import { serverEnvironment, environmentSession } from "../../state/server.ts";
import { workspaceConnections } from "../../state/threadList.ts";
import { environmentProjects, environmentThreadShells } from "../../state/threads.ts";
import { agendaThreadStateOf } from "./agendaPresentation.ts";
import { useAgendaUi } from "./agendaStore.ts";

export const agendaAtom = createAgendaAtom(
  workspaceConnections.environmentsAtom,
  serverEnvironment,
  environmentSession,
);

export const PAGE = 50;

/** The live list for the open chat and the Agenda's kept scope, search and paging. */
export function useAgendaList(
  current: ScopedThreadRef | null,
  host: string | null,
  opened: string | null = null,
) {
  const data = useAtomValue(agendaAtom);
  const shells = useAtomValue(environmentThreadShells.visibleThreadShellsAtom);
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const ui = useAgendaUi();
  const now = useSecondClock(true, (ms) => Math.floor(ms / 60000) * 60000);
  const projectOptions = useMemo(
    () =>
      agendaProjectOptions(
        projects,
        new Map(data.hostStates.map((entry) => [entry.environmentId, entry.host])),
        host,
      ),
    [projects, data.hostStates, host],
  );
  const project = projectOptions.find((option) => option.id === ui.project) ?? null;
  const filter = project?.environmentId ?? host;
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
        scope: "all",
        project,
        current,
        shells,
        now,
        host: filter,
        query: ui.query,
        threadStates,
        pageSize: PAGE,
        loaded: ui.loaded,
        reviewAll: { later: ui.later, opened },
        assistantBacklog: data.assistantBacklog,
      }),
    [
      rows,
      project,
      current,
      shells,
      now,
      filter,
      ui.query,
      threadStates,
      ui.loaded,
      ui.later,
      opened,
      data.assistantBacklog,
    ],
  );
  const raw = useMemo(() => new Map<string, AgendaRow>(rows.map((row) => [row.key, row])), [rows]);
  const projectNames = useMemo(
    () => new Map(projects.map((p) => [JSON.stringify([p.environmentId, p.id]), p.title])),
    [projects],
  );
  return { data, list, raw, later: ui.later, projectOptions, project, filter, now, projectNames };
}
