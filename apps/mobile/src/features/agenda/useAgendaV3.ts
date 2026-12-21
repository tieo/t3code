import { useAtomValue } from "@effect/atom-react";
import { createAgendaAtom, type AgendaRow } from "@t3tools/client-runtime/state/agenda";
import {
  agendaInitialScope,
  agendaListV3,
  type AgendaRowV3,
  type AgendaThreadState,
} from "@t3tools/client-runtime/state/agenda-v3";
import { agendaThreadStateOf } from "@t3tools/client-runtime/state/agenda-stage-v3";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useNowMinuteMs } from "../../lib/clock";
import { useVisibleThreadShells } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { workspaceConnections } from "../../state/workspace";
import { agendaViewState, useAgendaViewState } from "./agendaViewState";

export const agendaAtom = createAgendaAtom(
  workspaceConnections.environmentsAtom,
  serverEnvironment,
  environmentSession,
);

export function useAgendaV3(input: {
  readonly current: ScopedThreadRef | null;
  readonly query: string;
  readonly opened?: string;
}) {
  const data = useAtomValue(agendaAtom);
  const shells = useVisibleThreadShells();
  const now = useNowMinuteMs();
  const view = useAgendaViewState();
  const threadStates = new Map<string, AgendaThreadState>();
  for (const shell of shells) {
    const state = agendaThreadStateOf(
      shell.runtime
        ? {
            status: shell.runtime.status,
            pendingRuntimeRequest:
              shell.hasPendingApprovals ||
              shell.hasPendingUserInput ||
              shell.hasPendingRuntimeRequest === true,
          }
        : null,
    );
    if (state !== "unknown")
      threadStates.set(JSON.stringify([shell.environmentId, shell.id]), state);
  }
  const list = agendaListV3({
    rows: data.rows as readonly AgendaRowV3[],
    scope: view.scope ?? agendaInitialScope(input.current),
    current: input.current,
    shells,
    now,
    host: view.host,
    query: input.query,
    threadStates,
    loaded: view.loaded,
    reviewAll: { later: view.later, opened: input.opened ?? null },
  });
  const rows = new Map<string, AgendaRow>(data.rows.map((row) => [row.key, row]));
  return {
    data,
    list,
    rows,
    now,
    shells,
    host: view.host,
    later: view.later,
    toggleLater: agendaViewState.toggleLater,
    select: agendaViewState.select,
    selectHost: agendaViewState.selectHost,
    loadMore: agendaViewState.loadMore,
  };
}
