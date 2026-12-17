import { extractMarkdownLinks, markdownLinkLabels } from "@t3tools/shared/markdownLinks";
import { formatEta } from "./infoItems.ts";
import type { AtomRegistry } from "effect/reactivity";
import * as DateTime from "effect/DateTime";
import type { createZenReadingStore, ZenOverviewThread, ZenRowItem } from "./zenOverview.ts";
import {
  runAtomCommand,
  isAtomCommandOutcomeUnknown,
  isAtomCommandInterrupted,
} from "./runtime.ts";
import { msg, type M } from "gt-i18n";
import {
  AuthOrchestrationReadScope,
  InfoItemId,
  type InfoItemsAnswerInput,
} from "@t3tools/contracts";
import { sessionDeniesScope, type createEnvironmentSessionAtoms } from "./session.ts";
import type { AgendaItem, EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import type { EnvironmentConnectionSummary } from "./presentation.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import type { createServerEnvironmentAtoms } from "./server.ts";

export type NamedAgendaProject = Pick<EnvironmentThreadShell, "environmentId" | "projectId">;
export type AgendaScope = "all" | "project" | "thread";
type Host = Pick<EnvironmentConnectionSummary, "environmentId" | "environmentLabel" | "isEnabled">;
type Project = {
  readonly id: NamedAgendaProject["projectId"];
  readonly environmentId: EnvironmentId;
  readonly title: string;
};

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
export function agendaProjectOptions(projects: readonly Project[], environments: readonly Host[]) {
  const labels = new Map(agendaHosts(environments).map((h) => [h.id, h.title]));
  const names = new Set<string>(),
    repeated = new Set<string>();
  for (const p of projects) {
    if (names.has(p.title)) repeated.add(p.title);
    names.add(p.title);
  }
  return distinguish(
    projects
      .filter((p) => labels.has(p.environmentId))
      .map(({ environmentId, id: projectId, title }) => ({
        scope: { environmentId, projectId },
        id: JSON.stringify([environmentId, projectId]),
        title: repeated.has(title) ? title + " · " + labels.get(environmentId) : title,
      })),
  );
}
export function filterAgenda(
  rows: readonly AgendaRow[],
  host: string | null,
  query: string | null,
) {
  const needle = query?.trim().toLocaleLowerCase();
  return rows.filter(
    (row) =>
      (!host || row.environmentId === host) &&
      (!needle ||
        [row.text, row.title, row.context, row.original, row.waitingFor, row.progress].some(
          (value) => value?.toLocaleLowerCase().includes(needle),
        )),
  );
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
  const last = new Map<EnvironmentId, readonly AgendaItem[]>();
  return Atom.make((get) => {
    const rows: AgendaRow[] = [];
    const hosts = new Map<EnvironmentId, string>();
    const unavailable: { environmentId: EnvironmentId; host: string }[] = [];
    const enabled = get(environments).filter((m) => m.isEnabled);
    for (const id of last.keys()) if (!enabled.some((m) => m.environmentId === id)) last.delete(id);
    for (const { environmentId, environmentLabel: host, connectionState } of enabled) {
      if (
        sessionDeniesScope(get(session.sessionStateAtom(environmentId)), AuthOrchestrationReadScope)
      ) {
        last.delete(environmentId);
        unavailable.push({ environmentId, host });
        continue;
      }
      const result =
        connectionState === "connected"
          ? get(
              server.agendaLive({
                environmentId,
                input: { includeLapsedSecrets: true, includeHeldRuns: true },
              }),
            )
          : null;
      const available = result !== null && AsyncResult.isSuccess(result);
      if (available) {
        last.set(environmentId, result.value);
        hosts.set(environmentId, host);
      } else {
        unavailable.push({ environmentId, host });
        if (result && AsyncResult.isFailure(result)) last.delete(environmentId);
      }
      for (const item of last.get(environmentId) ?? [])
        rows.push({
          ...item,
          key: JSON.stringify([environmentId, item.id]),
          environmentId,
          host,
          available,
        });
    }
    rows.sort(compareAgenda);
    return { rows, hosts, unavailable, known: enabled.length > 0 && unavailable.length === 0 };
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
  request: 2,
  status: 3,
  held: 4,
};
const gateDefaults = {
  available: true,
  options: null,
  url: null,
  step: null,
  requestState: null,
  deliveryFailures: null,
  jobState: null,
  exitCode: null,
  visuals: [],
  sourceRevision: null,
  progressAt: null,
  waitUntil: null,
  requestId: null,
  requestThreadId: null,
  messageId: null,
  original: null,
  progress: null,
  context: null,
  waitingFor: null,
} as const;
function runtimeRows(shells: readonly Shell[], hosts: ReadonlyMap<EnvironmentId, string>) {
  const rows: AgendaRow[] = [];
  for (const shell of shells) {
    const { environmentId, id: threadId, title, projectId } = shell;
    const request = shell.source?.pendingRuntimeRequest;
    const host = hosts.get(environmentId);
    if (host === undefined || shell.archivedAt || shell.deletedAt) continue;
    for (const task of shell.pendingBackgroundTasks ?? []) {
      if (
        task.needsUserAction !== true ||
        (task.sourceThreadId && task.sourceThreadId !== threadId)
      )
        continue;
      const key = JSON.stringify([environmentId, threadId, "background", task.taskId]);
      const text = task.description?.trim() || title;
      const at = task.needsUserActionAt ?? shell.updatedAt;
      rows.push({
        ...gateDefaults,
        environmentId,
        threadId,
        title,
        projectId,
        host,
        key,
        id: task.taskId,
        at,
        text,
        kind: "act",
        runtime: { key, type: "act", at, text, tick: null, open: true },
      });
    }
    if (!request || request.kind === "auth_refresh" || request.kind === "dynamic_tool_call")
      continue;
    const kind = request.userOnly
      ? "secret"
      : request.kind === "user_input"
        ? "question"
        : "approval";
    const key = JSON.stringify([environmentId, threadId, "runtime", request.id]);
    const at = DateTime.formatIso(request.createdAt);
    const text = request.prompt?.trim() || title;
    const answer = request.inlineAnswer;
    const allowed =
      (kind === "question" && answer?.kind === "pick") ||
      (kind === "approval" && answer?.kind === "approval");
    rows.push({
      key,
      id: request.id,
      environmentId,
      host,
      ...gateDefaults,
      threadId,
      projectId,
      title,
      at,
      text,
      kind,
      runtime: {
        key,
        type: kind,
        at,
        text,
        tick: null,
        open: true,
        requestId: request.id,
        ...(allowed ? { inlineAnswer: answer } : {}),
      },
    });
  }
  return rows;
}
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
export function agendaView(
  rows: readonly AgendaRow[],
  scope: AgendaScope | NamedAgendaProject,
  current: ScopedThreadRef | null,
  shells: readonly Shell[],
  hosts?: ReadonlyMap<EnvironmentId, string>,
) {
  const threads = new Map(shells.map((t) => [JSON.stringify([t.environmentId, t.id]), t]));
  const project =
    current && threads.get(JSON.stringify([current.environmentId, current.threadId]))?.projectId;
  const gates = hosts ? runtimeRows(shells, hosts) : [];
  const matches = (row: Pick<AgendaRow, "environmentId" | "projectId" | "threadId">) =>
    typeof scope === "object"
      ? row.environmentId === scope.environmentId && row.projectId === scope.projectId
      : scope === "all" ||
        (row.environmentId === current?.environmentId &&
          (scope === "thread"
            ? row.threadId === current.threadId
            : project != null && row.projectId === project));
  const visible = (gates.length ? [...rows, ...gates].sort(compareAgenda) : rows).filter(matches);
  function source(row: AgendaRow, original = false) {
    if (!row.available) return null;
    const id = original ? row.requestThreadId : row.threadId;
    const thread = threads.get(JSON.stringify([row.environmentId, id]));
    return thread &&
      !thread.archivedAt &&
      !thread.deletedAt &&
      matches({
        environmentId: thread.environmentId,
        projectId: thread.projectId,
        threadId: thread.id,
      })
      ? thread
      : null;
  }
  return { visible, source };
}

export function agendaSecret(row: AgendaRow) {
  return row.kind === "secret" && !row.runtime && row.available
    ? { environmentId: row.environmentId, itemId: InfoItemId.make(row.id) }
    : null;
}

/**
 * Agents mark the option they would pick with "(Recommended)" at the end of its label, with the
 * certainty when they give one: "Wait for the reset (Recommended, 80 %)". Only that mark counts as
 * a recommendation; an option without it is shown as offered.
 */
const RECOMMENDED_MARK = /\s*\((?:recommended|empfohlen)(?:\s*[,:;]\s*(\d{1,3})\s*%)?\)\s*$/i;

export interface ZenOptionLabel {
  readonly label: string;
  readonly recommended: boolean;
  /** Percent, or null when the agent gave no certainty. */
  readonly certainty: number | null;
}

export function readOptionLabel(label: string): ZenOptionLabel {
  const match = RECOMMENDED_MARK.exec(label);
  if (match === null) return { label, recommended: false, certainty: null };
  const percent = match[1] === undefined ? null : Number.parseInt(match[1], 10);
  return {
    label: label.slice(0, match.index).trimEnd() || label,
    recommended: true,
    certainty: percent !== null && percent >= 0 && percent <= 100 ? percent : null,
  };
}

export function agendaPreview(
  row: AgendaRow,
  brief: ReturnType<typeof agendaBrief>,
  detail: ReturnType<typeof agendaDetail>,
) {
  if (brief.summary) return brief.summary;

  // A progress note belongs to the underlying request, not necessarily this decision.
  return [row.waitingFor, detail.context].find(
    (line) =>
      line?.trim() && line.trim() !== row.text.trim() && line.trim() !== detail.original?.trim(),
  );
}

// Hermes does not always provide Intl.Segmenter. Only lift a single standalone
// question. A declarative or ambiguous brief must stay readable in its entirety.
export function agendaBrief(row: AgendaRow) {
  const raw = row.text;
  const links = raw.includes("](")
    ? [
        ...new Map(
          extractMarkdownLinks(raw)
            .filter((link) => !legacyPreview(row, link))
            .map((link) => [link.href, link]),
        ).values(),
      ]
    : [];
  const text =
    markdownLinkLabels(
      raw.replace(/\[([^\]\n]+)\]\(([^)\n]+)\)/gu, (match, label: string, href: string) =>
        legacyPreview(row, { label, href }) ? "" : match,
      ),
    ).trim() || markdownLinkLabels(raw);
  if (
    row.kind === "decide" &&
    !text.includes("?") &&
    /^(choose|pick|select|decide)\b/i.test(text)
  ) {
    const first = /^(.+?[.!])\s+([\s\S]+)$/.exec(text);
    if (first) return { heading: first[1]!, summary: first[2]!.trim(), links };
  }
  const end = text.indexOf("?");
  if (
    row.kind !== "decide" ||
    end < 1 ||
    /\s/.test(text.charAt(end - 1)) ||
    end !== text.lastIndexOf("?") ||
    text.includes("`") ||
    (end + 1 < text.length && !/\s/.test(text.charAt(end + 1)))
  ) {
    return { heading: text, summary: "", links };
  }
  const prefix = text.slice(0, end);
  const start =
    Math.max(prefix.lastIndexOf("\n"), prefix.lastIndexOf(". "), prefix.lastIndexOf("! ")) + 1;
  const heading = text.slice(start, end + 1).trim();
  if (heading === "?") return { heading: text, summary: "", links };
  const summary = [text.slice(0, start).trim(), text.slice(end + 1).trim()]
    .filter(Boolean)
    .join("\n");
  return { heading, summary, links };
}

export function agendaDetail(row: AgendaRow, now: number, locale?: string) {
  const eta = row.eta ?? (row.kind === "request" ? row.waitUntil : null);
  const original = row.kind === "request" ? row.text : row.original;
  const changes = [
    row.waitingFor,
    row.progress,
    row.kind === "held" ? row.id.slice("held:".length) : null,
  ].filter(
    (line, index, lines): line is string =>
      Boolean(line) &&
      line !== original &&
      line !== row.context &&
      line !== row.text &&
      lines.indexOf(line) === index,
  );
  const headline = row.text.trim();
  const secondary = [row.waitingFor, row.progress, row.context].find(
    (line) => line?.trim() && line.trim() !== headline && line.trim() !== original?.trim(),
  );
  return {
    secondary,
    original,
    eta: eta ? formatEta({ eta, etaKind: row.etaKind ?? "estimate", locale, now }) : null,
    changes,
    context: row.context === original || row.context === row.text ? null : row.context,
  };
}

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

export function agendaSwitch(m: M, current: ScopedThreadRef | null, selected: "project" | "all") {
  const scope = current ? selected : "all";
  const options = (["project", "all"] as const).map((value) => ({
    value,
    label: m(agendaScopes[value]),
  }));
  return { scope, options };
}

export const agendaSections = [
  msg("On you"),
  msg("New answers"),
  msg("Follow up"),
  msg("In progress"),
  msg("Paused"),
];
export function agendaSection(row: AgendaRow) {
  if (row.deliveryFailures !== null)
    return row.kind === "failure" && row.deliveryFailures > 0 ? 2 : 3;
  if (
    (row.kind === "decide" || row.kind === "act") &&
    (row.requestState === "closed" || row.requestState === "missing")
  )
    return 2;
  return rank[row.kind];
}

export function agendaList(visible: readonly AgendaRow[], collapsed: readonly number[]) {
  const counts = new Map<number, number>();
  const rows = visible.filter((row) => {
    const section = agendaSection(row),
      count = counts.get(section) ?? 0;
    counts.set(section, count + 1);
    return count === 0 || !collapsed.includes(section);
  });
  return { rows, counts };
}

function legacyPreview(row: AgendaRow, link: { label: string; href: string }, option?: string) {
  return (
    row.kind === "decide" &&
    /\.html?(?:[?#]|$)/i.test(link.href) &&
    row.options?.some(
      (value) =>
        (!option || value === option) &&
        readOptionLabel(value).label === readOptionLabel(link.label).label,
    )
  );
}

export function agendaVisualIndex(row: AgendaRow, option?: string) {
  const pages = row.visuals;
  if (!row.available || !row.threadId || pages.length === 0) return -1;
  const value = option ?? row.options?.[0];
  if (value === undefined) return 0;
  const match = (page: AgendaRow["visuals"][number]) =>
    readOptionLabel(page.title ?? "").label === readOptionLabel(value).label;
  const index = pages.findIndex(match);
  if (index >= 0) return pages.findLastIndex(match) === index ? index : -1;
  return pages.length === 1 && row.options?.length === 1 && row.options[0] === value ? 0 : -1;
}

export function agendaPreviews(row: AgendaRow) {
  if (!row.available || !row.threadId) return [];
  return row.visuals;
}
export function agendaVisualMissing(row: AgendaRow, option?: string) {
  if (agendaVisualIndex(row, option) >= 0) return false;
  return extractMarkdownLinks(row.text).some((link) =>
    legacyPreview(row, link, option ?? row.options?.[0]),
  );
}

export function agendaAnswer(
  row: AgendaRow,
  option: string | undefined,
  reply: string,
): InfoItemsAnswerInput | null {
  if (
    row.kind !== "decide" ||
    !row.available ||
    agendaSection(row) !== 0 ||
    !row.threadId ||
    reply.length > 4000
  )
    return null;
  const itemId = InfoItemId.make(row.id);
  if (option !== undefined)
    return row.options?.includes(option)
      ? { itemId, option, ...(reply.trim() ? { note: reply } : {}) }
      : null;
  return reply.trim() ? { itemId, reply } : null;
}

export function agendaSubmitAction(row: AgendaRow) {
  if (row.runtime || !row.available || row.step === "phone") return null;
  if (row.deliveryFailures !== null) return row.deliveryFailures > 0 ? "retry" : null;
  if (row.threadId === null && (row.kind === "result" || row.kind === "failure")) return "done";
  if (agendaSection(row) !== 0) return null;
  return row.kind === "act" ? "done" : row.kind === "decide" ? "answer" : null;
}

export function agendaSubmission(
  row: AgendaRow,
  option: string | undefined,
  reply: string,
): InfoItemsAnswerInput | null {
  if (!row.available || !row.threadId) return null;
  if (row.deliveryFailures === null) return agendaAnswer(row, option, reply);
  return row.deliveryFailures > 0 ? { itemId: InfoItemId.make(row.id), retryDelivery: true } : null;
}

export function reviewStep(
  rows: readonly AgendaRow[],
  keys: readonly string[],
  index: number,
  direction: 1 | -1,
) {
  const available = new Set(
    rows.filter((row) => row.available && agendaSection(row) <= 1).map((row) => row.key),
  );
  for (let i = index + direction; i >= 0 && i < keys.length; i += direction) {
    if (available.has(keys[i]!)) return i;
  }
  return null;
}

export function reviewQueue(rows: readonly AgendaRow[], start?: string) {
  const keys = rows.filter((row) => row.available && agendaSection(row) <= 1).map((row) => row.key);
  if (start === undefined) return keys;
  const index = keys.indexOf(start);
  return index < 0 ? [] : [...keys.slice(index), ...keys.slice(0, index)];
}

type Commands = Pick<
  ReturnType<typeof createServerEnvironmentAtoms>,
  "answerInfoItem" | "markInfoItemsDone" | "agendaSource"
>;
export function createAgendaControls(
  server: Commands,
  reading: ReturnType<typeof createZenReadingStore>,
) {
  const pending = new Set<string>();
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    pending: (key: string) => pending.has(key),
    async submit(
      registry: AtomRegistry.AtomRegistry,
      row: AgendaRow,
      prepare?: () => Promise<NonNullable<InfoItemsAnswerInput["uploads"]> | null>,
    ) {
      const { key, environmentId } = row;
      const state = reading.snapshot();
      const option = state.choices[key];
      const input = agendaSubmission(row, option, state.replies?.[key] ?? "");
      const action = agendaSubmitAction(row);
      if (!action || pending.has(key) || (action !== "done" && !input)) return false;
      pending.add(key);
      notify();
      try {
        const uploads = prepare && input && !input.retryDelivery ? await prepare() : undefined;
        if (
          uploads === null ||
          (uploads &&
            (uploads.threadId !== row.threadId ||
              reading.snapshot().choices[key] !== option ||
              reading.snapshot().replies?.[key] !== state.replies?.[key]))
        )
          return false;
        const result = input
          ? await runAtomCommand(registry, server.answerInfoItem, {
              environmentId,
              input: uploads ? { ...input, uploads } : input,
            })
          : await runAtomCommand(registry, server.markInfoItemsDone, {
              environmentId,
              input: { itemIds: [InfoItemId.make(row.id)] },
            });
        if (result._tag === "Failure") {
          reading.recordDelivery(
            key,
            option ?? "",
            isAtomCommandOutcomeUnknown(result) || isAtomCommandInterrupted(result)
              ? "unconfirmed"
              : "failed",
          );
          return false;
        }
        reading.recordDelivery(key, option ?? "", "sent");
        if (
          !input?.retryDelivery &&
          state.replies?.[key] === reading.snapshot().replies?.[key] &&
          state.replies?.[key]
        )
          reading.reply(key, "");
        return true;
      } finally {
        pending.delete(key);
        notify();
      }
    },
    async source(registry: AtomRegistry.AtomRegistry, row: AgendaRow, signal: AbortSignal) {
      const {
        environmentId,
        requestId,
        requestThreadId: threadId,
        messageId,
        sourceRevision,
      } = row;
      if (!row.available || !requestId || !threadId || !messageId) return null;
      const result = await runAtomCommand(
        registry,
        server.agendaSource,
        { environmentId, input: { requestId, threadId, messageId, sourceRevision } },
        { signal },
      );
      return result._tag === "Success" && !signal.aborted ? result.value : null;
    },
  };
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
