import type { createZenReadingStore, ZenOverviewThread, ZenRowItem } from "./zenOverview.ts";
import { msg, type M } from "gt-i18n";
import { AuthOrchestrationReadScope } from "@t3tools/contracts";
import { sessionDeniesScope, type createEnvironmentSessionAtoms } from "./session.ts";
import type { AgendaItem, EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom } from "effect/reactivity";
import type { EnvironmentConnectionSummary } from "./presentation.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import type { createServerEnvironmentAtoms } from "./server.ts";

export type NamedAgendaProject = Pick<EnvironmentThreadShell, "environmentId" | "projectId">;
export type AgendaScope = "all" | "project" | "thread";
type Host = Pick<EnvironmentConnectionSummary, "environmentId" | "environmentLabel" | "isEnabled">;

function distinguish<T extends { title: string }>(items: readonly T[]) {
  const count = new Map<string, number>();
  const seen = new Map<string, number>();
  for (const item of items) count.set(item.title, (count.get(item.title) ?? 0) + 1);
  return items.map((item) => {
    if (count.get(item.title) === 1) return item;
    const index = (seen.get(item.title) ?? 0) + 1;
    seen.set(item.title, index);
    return { ...item, title: item.title + " (" + index + ")" };
  });
}
/** Whether a scope's list reads this host: All projects reads every host, a chat or project only the chat's own. */
function scopeReads(
  environmentId: EnvironmentId,
  scope: string,
  currentEnvironmentId: EnvironmentId | null | undefined,
  filter: string | null | undefined,
) {
  return (
    (!filter || environmentId === filter) &&
    (scope === "all" || currentEnvironmentId === environmentId)
  );
}
export function agendaUnavailableHost(
  unavailable: readonly { readonly environmentId: EnvironmentId; readonly host: string }[],
  scope: string,
  currentEnvironmentId: EnvironmentId | null | undefined,
  filter?: string | null,
): string | null {
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const { environmentId, host } of unavailable) {
    if (!scopeReads(environmentId, scope, currentEnvironmentId, filter)) continue;
    if (!host || seen.has(host)) continue;
    seen.add(host);
    labels.push(host);
  }
  return labels.length > 0 ? labels.join(", ") : null;
}
export type AgendaRowSource = {
  readonly host: string;
  readonly project: string | null;
  readonly full: string;
};

/** Host/project label for a row: host alone when project is missing, null when neither is present. */
export function agendaRowSource(host: string, project: string | null): AgendaRowSource | null {
  const h = host.trim();
  const p = project?.trim() || null;
  if (!h && !p) return null;
  if (!h) return { host: "", project: p, full: p! };
  return { host: h, project: p, full: p ? `${h}/${p}` : h };
}

export type AgendaHostLoadStatus = "answered" | "loading" | "connecting" | "unavailable";

export type AgendaHostState = {
  readonly environmentId: EnvironmentId;
  readonly host: string;
  readonly status: AgendaHostLoadStatus;
  readonly count: number;
  readonly since: number;
};

/**
 * Per-host status for the hosts a scope reads, driving both the loading strip,
 * the unavailable banner, and whether an empty list can claim nothing is held.
 */
export function agendaScopeStatus(
  data: {
    readonly hostCount: number;
    readonly unavailable: readonly {
      readonly environmentId: EnvironmentId;
      readonly host: string;
    }[];
    readonly hostStates?: readonly AgendaHostState[];
  },
  scope: string,
  currentEnvironmentId: EnvironmentId | null | undefined,
  filter?: string | null,
) {
  if (data.hostStates) {
    const hosts = data.hostStates.filter((entry) =>
      scopeReads(entry.environmentId, scope, currentEnvironmentId, filter),
    );
    const loading = hosts.some(
      (entry) => entry.status === "loading" || entry.status === "connecting",
    );
    const unavailableLabels: string[] = [];
    const seen = new Set<string>();
    for (const entry of hosts) {
      if (entry.status !== "unavailable" || !entry.host || seen.has(entry.host)) continue;
      seen.add(entry.host);
      unavailableLabels.push(entry.host);
    }
    return {
      hosts,
      loading,
      known: hosts.length > 0 && hosts.every((entry) => entry.status === "answered"),
      unavailableHost: unavailableLabels.length > 0 ? unavailableLabels.join(", ") : null,
    };
  }
  const unavailableHost = agendaUnavailableHost(
    data.unavailable,
    scope,
    currentEnvironmentId,
    filter,
  );
  return {
    hosts: [] as readonly AgendaHostState[],
    loading: false,
    known: agendaScopeKnown(data, scope, currentEnvironmentId, filter),
    unavailableHost,
  };
}

/**
 * Whether every host the scope reads answered, so an empty list there means
 * nothing is held. A host outside the scope being unavailable says nothing
 * about the rows the scope shows.
 */
export function agendaScopeKnown(
  data: {
    readonly hostCount: number;
    readonly unavailable: readonly { readonly environmentId: EnvironmentId }[];
    readonly hostStates?: readonly AgendaHostState[];
  },
  scope: string,
  currentEnvironmentId: EnvironmentId | null | undefined,
  filter?: string | null,
): boolean {
  if (data.hostStates) {
    const hosts = data.hostStates.filter((entry) =>
      scopeReads(entry.environmentId, scope, currentEnvironmentId, filter),
    );
    return hosts.length > 0 && hosts.every((entry) => entry.status === "answered");
  }
  return (
    data.hostCount > 0 &&
    !data.unavailable.some(({ environmentId }) =>
      scopeReads(environmentId, scope, currentEnvironmentId, filter),
    )
  );
}

export function agendaHosts(environments: readonly Host[]) {
  return distinguish(
    environments
      .filter((e) => e.isEnabled)
      .map((e) => ({ id: e.environmentId, title: e.environmentLabel })),
  );
}
export function agendaCandidateScopes(
  hosts: ReturnType<typeof agendaHosts>,
  scope: AgendaScope | NamedAgendaProject,
  active: Pick<EnvironmentThreadShell, "environmentId" | "id" | "projectId"> | null | undefined,
  filter: string | null,
) {
  const owner = typeof scope === "object" ? scope : active;
  return hosts
    .filter(
      ({ id }) => (!filter || id === filter) && (scope === "all" || id === owner?.environmentId),
    )
    .map(({ id, title }) => ({
      title,
      scope: {
        environmentId: id,
        projectId: scope === "all" ? null : owner!.projectId,
        threadId: scope === "thread" ? active!.id : null,
      },
    }));
}

export type AgendaReviewParams = {
  readonly keys: readonly string[];
  readonly scope: AgendaScope | NamedAgendaProject;
  readonly current: ScopedThreadRef | null;
};
type RuntimeKind = "secret" | "question" | "approval";
export type AgendaRow = Omit<AgendaItem, "kind"> & {
  readonly kind: AgendaItem["kind"] | RuntimeKind;
  readonly runtime?: ZenRowItem;
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly host: string;
  readonly available: boolean;
};

export function createAgendaAtom(
  environments: Atom.Atom<
    ReadonlyArray<
      Pick<
        EnvironmentConnectionSummary,
        "environmentId" | "environmentLabel" | "isEnabled" | "connectionState"
      >
    >
  >,
  server: Pick<ReturnType<typeof createServerEnvironmentAtoms>, "agendaLive">,
  session: Pick<ReturnType<typeof createEnvironmentSessionAtoms>, "sessionStateAtom">,
) {
  const last = new Map<EnvironmentId, { items: readonly AgendaItem[]; backlog: number }>();
  const statusSince = new Map<EnvironmentId, { status: AgendaHostLoadStatus; at: number }>();
  return Atom.make((get) => {
    const rows: AgendaRow[] = [];
    const hosts = new Map<EnvironmentId, string>();
    const unavailable: { environmentId: EnvironmentId; host: string }[] = [];
    const hostStates: AgendaHostState[] = [];
    const enabled = get(environments).filter((m) => m.isEnabled);
    const hostLabels = new Map(agendaHosts(enabled).map((h) => [h.id, h.title]));
    const now = DateTime.toEpochMillis(DateTime.nowUnsafe());
    for (const id of last.keys()) if (!enabled.some((m) => m.environmentId === id)) last.delete(id);
    for (const id of statusSince.keys())
      if (!enabled.some((m) => m.environmentId === id)) statusSince.delete(id);
    for (const { environmentId, environmentLabel, connectionState } of enabled) {
      const host = hostLabels.get(environmentId) ?? environmentLabel;
      const recordState = (status: AgendaHostLoadStatus, count: number) => {
        const prev = statusSince.get(environmentId);
        const at = prev && prev.status === status ? prev.at : now;
        statusSince.set(environmentId, { status, at });
        hostStates.push({ environmentId, host, status, count, since: at });
      };
      if (
        sessionDeniesScope(get(session.sessionStateAtom(environmentId)), AuthOrchestrationReadScope)
      ) {
        last.delete(environmentId);
        unavailable.push({ environmentId, host });
        recordState("unavailable", 0);
        continue;
      }
      const result =
        connectionState === "connected"
          ? get(
              server.agendaLive({
                environmentId,
                input: { includeLapsedSecrets: true, includeHeldRuns: true, includeAnswers: true },
              }),
            )
          : null;
      const available = result !== null && AsyncResult.isSuccess(result);
      if (available) {
        last.set(environmentId, {
          items: result.value.items,
          backlog: result.value.assistantBacklog,
        });
        hosts.set(environmentId, host);
        recordState("answered", result.value.items.length);
      } else if (connectionState === "connecting" || connectionState === "reconnecting") {
        recordState("connecting", 0);
      } else if (result !== null && !AsyncResult.isFailure(result)) {
        recordState("loading", 0);
      } else {
        unavailable.push({ environmentId, host });
        if (result !== null) last.delete(environmentId);
        recordState("unavailable", 0);
      }
      for (const item of last.get(environmentId)?.items ?? [])
        rows.push({
          ...item,
          visuals: agendaVisuals(item),
          key: JSON.stringify([environmentId, item.id]),
          environmentId,
          host,
          available,
        });
    }
    rows.sort(compareAgenda);
    let assistantBacklog = 0;
    for (const { backlog } of last.values()) assistantBacklog += backlog;
    return {
      rows,
      hosts,
      unavailable,
      hostStates,
      assistantBacklog,
      hostCount: enabled.length,
    };
  });
}
function compareAgenda(a: AgendaRow, b: AgendaRow) {
  return (
    agendaSection(a) - agendaSection(b) || b.at.localeCompare(a.at) || a.key.localeCompare(b.key)
  );
}
const rank = {
  decide: 0,
  act: 0,
  approval: 0,
  question: 0,
  secret: 0,
  failure: 1,
  result: 1,
  answer: 1,
  request: 2,
  status: 3,
  held: 4,
};
type Shell = Partial<Pick<EnvironmentThreadShell, "pendingBackgroundTasks">> &
  Pick<
    ZenOverviewThread,
    | "environmentId"
    | "id"
    | "projectId"
    | "title"
    | "source"
    | "archivedAt"
    | "deletedAt"
    | "updatedAt"
  >;
export const agendaScopes = {
  all: msg("All projects"),
  project: msg("Current project"),
  thread: msg("Current thread"),
};
export function agendaMenu(
  m: M,
  storage: ReturnType<typeof createZenReadingStore>,
  environments: readonly Host[],
  reset: () => void,
) {
  const { agendaHost: host = null } = storage.snapshot();
  const hosts = agendaHosts(environments);
  const hostLabel = hosts.find((h) => h.id === host)?.title;
  const unavailable = m(msg("Unavailable"));
  const items =
    hosts.length > 1 || host
      ? [{ id: null, title: m(msg("All environments")) }, ...hosts].map((h) => ({
          id: JSON.stringify(["host", h.id]),
          title: h.title,
          icon: "desktopcomputer",
          selected: h.id === host,
          onPress: () => {
            reset();
            storage.setAgendaHost(h.id);
          },
        }))
      : [];
  return {
    items,
    host,
    known: !host || !!hostLabel,
    subtitle: host ? (hostLabel ?? unavailable) : "",
  };
}

function agendaSection(row: AgendaRow) {
  if (row.deliveryFailures !== null)
    return row.kind === "failure" && row.deliveryFailures > 0 ? 2 : 3;
  if (
    (row.kind === "decide" || row.kind === "act") &&
    (row.requestState === "closed" || row.requestState === "missing")
  )
    return 2;
  return rank[row.kind];
}

/** The stored mock of one option of a decide entry, found by the option's id. */
function agendaChoiceMock(row: Pick<AgendaItem, "decisionMocks">, optionId: string) {
  return row.decisionMocks?.[optionId];
}

const MOCK_FRAME_HEIGHT = 600;

/**
 * A decide entry's pages: each option's own stored mock first, named by the option; the pages
 * bound by run order stay for options without one.
 */
function agendaVisuals(item: Pick<AgendaItem, "decisionQuestions" | "decisionMocks" | "visuals">) {
  const own = (item.decisionQuestions ?? [])
    .flatMap((question) => question.options)
    .flatMap((option) => {
      const mock = agendaChoiceMock(item, option.id);
      return mock !== undefined && "attachmentId" in mock
        ? [
            {
              attachmentId: mock.attachmentId,
              title: option.label,
              height: mock.height ?? MOCK_FRAME_HEIGHT,
            },
          ]
        : [];
    });
  if (own.length === 0) return item.visuals;
  const named = new Set(own.map((page) => page.title));
  return [...own, ...item.visuals.filter((page) => !named.has(page.title))];
}

export {
  candidateSession,
  createCandidateSession,
  candidateSessions,
  candidateKey,
  candidateOrigin,
  candidateList,
  suggestionControls,
  suggestionsTitle,
} from "./agendaCandidates.ts";
export type AgendaSuggestionsParams = Omit<AgendaReviewParams, "keys"> & {
  host: string | null;
  sessionKey?: string;
};
export function suggestionFeeds(
  params: AgendaSuggestionsParams,
  hosts: readonly Host[],
  shells: readonly Shell[],
) {
  const { current, scope, host } = params;
  const active =
    current &&
    shells.find(
      (s) =>
        s.id === current.threadId &&
        s.environmentId === current.environmentId &&
        !s.archivedAt &&
        !s.deletedAt,
    );
  return agendaCandidateScopes(agendaHosts(hosts), scope, active, host);
}
