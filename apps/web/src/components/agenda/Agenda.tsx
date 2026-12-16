import { useZenNow } from "../zen/useZenQueue";
import { InfoTick } from "../infoItems/InfoItemParts";
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  agendaDetail,
  reviewQueue,
  reviewStep,
  agendaLabels,
  agendaScopes,
  agendaSection,
  agendaSections,
  agendaView,
  agendaProjectOptions,
  agendaHosts,
  agendaCandidateScopes,
  filterAgenda,
  createAgendaAtom,
  type AgendaScope,
  type NamedAgendaProject,
  type AgendaRow,
} from "@t3tools/client-runtime/state/agenda";
import { AuthOrchestrationReadScope, type ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useLocale, useGT, useMessages } from "gt-react";
import {
  ArrowUpRightIcon,
  SearchIcon,
  MonitorIcon,
  PlayIcon,
  ChevronDownIcon,
  CircleCheckIcon,
  CircleDotIcon,
  CircleHelpIcon,
  ClockIcon,
  MessagesSquareIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { create } from "zustand";
import { useProjects, useVisibleThreadShells } from "~/state/entities";
import { environmentSummaries } from "~/state/presentation";
import { serverEnvironment } from "~/state/server";
import { readEnvironmentScope, environmentSession } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { formatRelativeTimeLabel } from "~/timestampFormat";
import { openThreadFindOnQuery } from "../chat/threadFindStore";
import { AgendaReview, AgendaAction, AgendaDelivery } from "./AgendaReview";
import { Input } from "../ui/input";
import { CandidateReview } from "./CandidateReview";
import { Menu, MenuItem, MenuTrigger, MenuPopup, MenuRadioGroup, MenuRadioItem } from "../ui/menu";
import { Button } from "../ui/button";

const agendaAtom = createAgendaAtom(
  environmentSummaries.environmentsAtom,
  serverEnvironment,
  environmentSession,
);
export const useAgenda = create<{
  open: boolean;
  scope: AgendaScope | NamedAgendaProject;
  opener: HTMLElement | null;
  digest: boolean;
  host: string | null;
  query: string | null;
}>(() => ({ open: false, scope: "all", opener: null, digest: false, host: null, query: null }));
function close() {
  const { opener } = useAgenda.getState();
  useAgenda.setState({ open: false, opener: null });
  opener?.focus({ preventScroll: true });
}

export function Agenda({ current }: { current: ScopedThreadRef | null }) {
  const open = useAgenda((s) => s.open);
  return open ? <AgendaPanel current={current} /> : null;
}
const icons = [CircleHelpIcon, CircleCheckIcon, ClockIcon, CircleDotIcon, ClockIcon];
const colors = [
  "text-amber-600 dark:text-amber-400",
  "text-emerald-600 dark:text-emerald-400",
  "text-muted-foreground",
  "text-primary",
  "text-muted-foreground",
];

function AgendaPanel({ current }: { current: ScopedThreadRef | null }) {
  const locale = useLocale();
  const now = Date.parse(useZenNow());
  const gt = useGT(),
    m = useMessages();
  const scope = useAgenda((s) => s.scope);
  const data = useAtomValue(agendaAtom);
  const shells = useVisibleThreadShells();
  const active =
    current &&
    shells.find(
      (shell) =>
        shell.environmentId === current.environmentId &&
        shell.id === current.threadId &&
        !shell.archivedAt &&
        !shell.deletedAt,
    );
  const [candidateKey, setCandidateKey] = useState<string | null>(null);
  const environments = useAtomValue(environmentSummaries.environmentsAtom);
  const projectList = useProjects();
  const projects = agendaProjectOptions(projectList, environments);
  const projectKey = (p: NamedAgendaProject) => JSON.stringify([p.environmentId, p.projectId]);
  const selectedScope = typeof scope === "string" ? scope : projectKey(scope);
  const knownScope =
    typeof scope === "string"
      ? scope === "all" || !!current
      : projects.some((project) => project.id === selectedScope);
  const { visible: scoped, source } = agendaView(data.rows, scope, current, shells, data.hosts);
  const digest = useAgenda((s) => s.digest);
  const query = useAgenda((s) => s.query);
  const host = useAgenda((s) => s.host);
  const hosts = agendaHosts(environments);
  const feeds = agendaCandidateScopes(hosts, scope, active, host);
  const activeKey =
    knownScope &&
    (scope === "all" || feeds.length > 0) &&
    JSON.stringify([selectedScope, host, scope === "all" ? null : feeds[0]?.scope]);
  const suggestions = activeKey && activeKey === candidateKey;
  const visible = filterAgenda(scoped, host, query);
  const [folded, setFolded] = useState<ReadonlySet<number>>(new Set());
  const search = useRef<HTMLButtonElement>(null);
  const ready = visible.filter(
    (row) => row.available && agendaSection(row) <= 1 && (row.kind !== "decide" || source(row)),
  );
  function reset() {
    setFolded(new Set());
    setReview(null);
    setExpanded(null);
    setLimit(100);
    list.current?.scrollTo(0, 0);
  }
  const [expanded, setExpanded] = useState<string | null>(null);
  const [review, setReview] = useState<{ keys: string[]; index: number } | null>(null);
  const reviewRow = review && ready.find((row) => row.key === review.keys[review.index]);
  const heading = useRef<HTMLHeadingElement>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  function back() {
    setReview(null);
    requestAnimationFrame(() => {
      if (trigger.current?.isConnected) trigger.current.focus({ preventScroll: true });
      else heading.current?.focus();
    });
  }
  function advance(direction: 1 | -1) {
    if (!review) return;
    const index = reviewStep(ready, review.keys, review.index, direction);
    setReview((current) =>
      current !== review ? current : index === null ? null : { ...review, index },
    );
  }
  const [limit, setLimit] = useState(100);
  const list = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- move keyboard focus to the mounted sidebar
  useEffect(() => {
    heading.current?.focus();
  }, []);
  const navigate = useNavigate();
  function go(thread: ScopedThreadRef) {
    if (!readEnvironmentScope(thread.environmentId, AuthOrchestrationReadScope)) return;
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(thread) });
    if (window.matchMedia("(max-width: 767px)").matches) close();
  }
  return (
    <aside
      data-agenda-panel=""
      aria-label={gt`Agenda`}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        if (reviewRow) {
          back();
          return;
        }
        if (expanded) {
          list.current?.querySelector<HTMLElement>('article [aria-expanded="true"]')?.focus();
          setExpanded(null);
        } else if (query !== null) {
          useAgenda.setState({ query: null });
          reset();
          search.current?.focus();
        } else close();
      }}
      className="fixed inset-0 z-[51] flex h-dvh min-w-0 flex-col border-l bg-background text-foreground md:relative md:z-auto md:w-(--agenda-width) md:shrink-0"
    >
      <div inert={!!reviewRow || !!suggestions} className="flex min-h-0 flex-1 flex-col">
        <header className="flex items-center gap-1 border-b px-2 py-2 wco:pr-(--workspace-native-controls-inset) [-webkit-app-region:no-drag]">
          <h2 className="mr-auto text-base font-medium outline-none" ref={heading} tabIndex={-1}>
            <Menu>
              <MenuTrigger>
                <span className="flex items-center gap-1">
                  {gt`Agenda`}
                  <ChevronDownIcon className="size-3" />
                </span>
              </MenuTrigger>
              <MenuPopup>
                <MenuRadioGroup
                  value={digest ? "digest" : "next"}
                  onValueChange={(value) => {
                    useAgenda.setState({ digest: value === "digest" });
                    reset();
                  }}
                >
                  <MenuRadioItem closeOnClick value="next">{gt`Who acts next`}</MenuRadioItem>
                  <MenuRadioItem closeOnClick value="digest">{gt`Work digest`}</MenuRadioItem>
                </MenuRadioGroup>
                {activeKey && (
                  <MenuItem onClick={() => setCandidateKey(activeKey)}>
                    {scope === "thread" ? gt`Suggestions for current thread` : gt`Suggestions`}
                  </MenuItem>
                )}
              </MenuPopup>
            </Menu>
          </h2>
          <select
            aria-label={gt`Scope`}
            className="min-w-0 rounded bg-background p-1 text-xs"
            value={selectedScope}
            onChange={(event) => {
              const key = event.currentTarget.value;
              const named = projects.find((project) => project.id === key);
              if (named)
                useAgenda.setState({
                  scope: named.scope,
                });
              else if (key === "all" || key === "thread" || key === "project")
                useAgenda.setState({ scope: key });
              reset();
            }}
          >
            {(["all", "project", "thread"] as const).map((s) => (
              <option key={s} disabled={!current && s !== "all"} value={s}>
                {m(agendaScopes[s])}
              </option>
            ))}
            {typeof scope !== "string" && !knownScope && (
              <option disabled value={selectedScope}>{gt`Unavailable`}</option>
            )}
            {projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.title}
              </option>
            ))}
          </select>
          {(hosts.length > 1 || host) && (
            <Menu>
              <MenuTrigger
                render={
                  <Button
                    size="icon-sm"
                    variant={host ? "secondary" : "ghost"}
                    aria-label={gt`Environment`}
                  />
                }
              >
                <MonitorIcon />
              </MenuTrigger>
              <MenuPopup>
                <MenuRadioGroup
                  value={host ?? ""}
                  onValueChange={(value) => {
                    useAgenda.setState({ host: value || null });
                    reset();
                  }}
                >
                  <MenuRadioItem closeOnClick value="">{gt`All environments`}</MenuRadioItem>
                  {hosts.map((h) => (
                    <MenuRadioItem closeOnClick key={h.id} value={h.id}>
                      {h.title}
                    </MenuRadioItem>
                  ))}
                </MenuRadioGroup>
              </MenuPopup>
            </Menu>
          )}
          {ready.length > 0 && (
            <Button
              size="sm"
              variant="secondary"
              aria-label={gt`Review ${{ count: ready.length }}`}
              onClick={(event) => {
                trigger.current = event.currentTarget;
                setReview({ keys: ready.map((row) => row.key), index: 0 });
              }}
            >
              <PlayIcon />
              {ready.length}
            </Button>
          )}
          <Button
            ref={search}
            size="icon-sm"
            variant="ghost"
            aria-label={gt`Search`}
            aria-pressed={query !== null}
            onClick={() => {
              useAgenda.setState({ query: query === null ? "" : null });
              reset();
            }}
          >
            <SearchIcon />
          </Button>
          <Button size="icon-sm" variant="ghost" aria-label={gt`Close`} onClick={close}>
            <XIcon />
          </Button>
        </header>
        {query !== null && (
          <div className="border-b p-2">
            <Input
              type="search"
              ref={(element) => {
                if (
                  element &&
                  element !== document.activeElement &&
                  document.activeElement === search.current
                )
                  element.focus();
              }}
              aria-label={gt`Search`}
              value={query}
              onChange={(event) => {
                useAgenda.setState({ query: event.currentTarget.value });
                reset();
              }}
            />
          </div>
        )}
        <div ref={list} className="min-h-0 flex-1 overflow-y-auto overscroll-contain text-sm">
          {data.unavailable.map(({ environmentId, host }) => (
            <p
              className="px-4 py-2 text-muted-foreground"
              key={environmentId}
            >{gt`Unavailable: ${{ host }}`}</p>
          ))}
          {!visible.length && (
            <p className="p-4 text-muted-foreground">
              {data.known && knownScope && (!host || hosts.some((h) => h.id === host))
                ? gt`No items`
                : gt`Unavailable`}
            </p>
          )}
          {agendaSections.map((label, i) => {
            const rows = visible.filter((row) => agendaSection(row) === i);
            if (!rows.length) return null;
            const Icon = icons[i]!;
            const shown = folded.has(i) ? [] : rows.slice(0, limit);
            return (
              <section key={m(label)}>
                <h3>
                  <button
                    type="button"
                    className="flex w-full items-center gap-2 bg-muted/50 px-3 py-2 text-xs text-muted-foreground"
                    aria-expanded={!folded.has(i)}
                    onClick={() => {
                      const next = new Set(folded);
                      if (next.has(i)) next.delete(i);
                      else next.add(i);
                      setFolded(next);
                    }}
                  >
                    <ChevronDownIcon className={folded.has(i) ? "size-3 -rotate-90" : "size-3"} />
                    {m(label)} {rows.length}
                  </button>
                </h3>
                {shown.map((row) => {
                  const open = row.key === expanded;
                  const detail = agendaDetail(row, now, locale);
                  const owner = source(row);
                  const original = source(row, true);
                  return (
                    <article
                      className="mx-3 border-b border-border/60 py-1 [overflow-wrap:anywhere]"
                      key={row.key}
                    >
                      <button
                        type="button"
                        className="flex min-h-10 w-full items-start gap-2 rounded py-1.5 text-left hover:bg-muted/50"
                        aria-expanded={open}
                        onClick={() => setExpanded(open ? null : row.key)}
                      >
                        {digest ? (
                          <ChevronDownIcon
                            className={
                              open ? "mt-1 size-4 shrink-0" : "mt-1 size-4 shrink-0 -rotate-90"
                            }
                          />
                        ) : (
                          <Icon className={`mt-1 size-4 shrink-0 ${colors[i]}`} />
                        )}
                        <span className="min-w-0 flex-1">
                          <span className={open ? "whitespace-pre-wrap" : "line-clamp-2"}>
                            {row.text}
                          </span>
                          {!open && (!digest || i === 0) && (
                            <span className="line-clamp-1 text-xs text-muted-foreground">
                              {row.waitingFor ?? detail.context ?? detail.changes[0]}
                            </span>
                          )}
                        </span>
                        <time dateTime={row.at} className="pt-0.5 text-xs text-muted-foreground">
                          {formatRelativeTimeLabel(row.at)}
                        </time>
                      </button>
                      {open && (
                        <div className="space-y-3 pb-3 pl-6 text-sm">
                          <div className={colors[i]}>
                            {m(agendaLabels[row.kind])}{" "}
                            {detail.tick && <InfoTick state={detail.tick} />} {detail.eta}
                          </div>
                          {owner ? (
                            <button
                              type="button"
                              className="flex items-center gap-1 text-left text-primary"
                              onClick={() => go(scopeThreadRef(row.environmentId, owner.id))}
                            >
                              <MessagesSquareIcon className="size-4 shrink-0" />
                              {owner.title}
                              <ArrowUpRightIcon className="size-3 shrink-0" />
                            </button>
                          ) : (
                            <span>{gt`Unavailable`}</span>
                          )}
                          {row.deliveryFailures !== null ? (
                            <AgendaDelivery row={row} />
                          ) : i === 0 ? (
                            <Button
                              disabled={!row.available || !owner}
                              onClick={(event) => {
                                trigger.current = event.currentTarget;
                                setReview({ keys: reviewQueue(ready, row.key), index: 0 });
                              }}
                            >{gt`Review`}</Button>
                          ) : i === 1 ? (
                            <AgendaAction row={row} next={() => setExpanded(null)} />
                          ) : row.requestState === "closed" ? (
                            <p>{gt`Closed`}</p>
                          ) : row.requestState === "missing" ? (
                            <p>{gt`Source unavailable`}</p>
                          ) : null}
                          {detail.context && (
                            <p className="whitespace-pre-wrap">{detail.context}</p>
                          )}
                          {detail.changes.length > 0 && (
                            <div className="border-t pt-3">
                              <strong>{gt`What changed?`}</strong>
                              <ul className="list-disc space-y-1 pl-4 pt-1">
                                {detail.changes.map((line) => (
                                  <li key={line}>{line}</li>
                                ))}
                              </ul>
                            </div>
                          )}
                          {detail.original && (
                            <div className="border-t pt-3">
                              <strong>{gt`Original request`}</strong>
                              <blockquote className="my-2 border-l-2 pl-2 whitespace-pre-wrap">
                                {detail.original}
                              </blockquote>
                              {original && row.messageId && row.requestId ? (
                                <SourceButton
                                  key={JSON.stringify([
                                    row.key,
                                    row.messageId,
                                    row.requestThreadId,
                                    row.sourceRevision,
                                  ])}
                                  row={row}
                                  go={go}
                                />
                              ) : (
                                <span className="text-muted-foreground">{gt`Source unavailable`}</span>
                              )}
                            </div>
                          )}
                        </div>
                      )}
                    </article>
                  );
                })}
                {!folded.has(i) && shown.length < rows.length && (
                  <Button
                    variant="ghost"
                    onClick={() => setLimit(limit + 100)}
                  >{gt`Show more`}</Button>
                )}
              </section>
            );
          })}
        </div>
      </div>
      {suggestions && (
        <CandidateReview
          key={activeKey}
          feeds={feeds}
          projectTitles={
            new Map(projectList.map((p) => [JSON.stringify([p.environmentId, p.id]), p.title]))
          }
          available={data.hosts}
          title={
            scope === "thread" && active
              ? active.title
              : typeof scope === "string"
                ? m(agendaScopes[scope])
                : (projects.find((p) => p.id === selectedScope)?.title ?? gt`Unavailable`)
          }
          back={() => {
            setCandidateKey(null);
            requestAnimationFrame(() => heading.current?.focus());
          }}
        />
      )}
      {reviewRow && review && (
        <AgendaReview
          key={reviewRow.key}
          row={reviewRow}
          go={go}
          back={back}
          previous={
            reviewStep(ready, review.keys, review.index, -1) !== null
              ? () => advance(-1)
              : undefined
          }
          next={() => advance(1)}
        />
      )}
    </aside>
  );
}

function SourceButton({ row, go }: { row: AgendaRow; go: (ref: ScopedThreadRef) => void }) {
  const gt = useGT();
  const read = useAtomCommand(serverEnvironment.agendaSource);
  const [state, setState] = useState<"closed" | "pending" | "missing" | "expanded" | "open">(
    "closed",
  );
  const pending = useRef<AbortController | null>(null);
  const [excerpt, setExcerpt] = useState<string | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const destination = useRef<HTMLButtonElement>(null);
  function dismiss() {
    setState("expanded");
    button.current?.focus({ preventScroll: true });
  }
  async function toggle() {
    if (state === "pending" || state === "expanded" || state === "open") {
      pending.current?.abort();
      setExcerpt(null);
      setState("closed");
      return;
    }
    const { requestId, requestThreadId: threadId, messageId, environmentId } = row;
    if (
      !requestId ||
      !threadId ||
      !messageId ||
      !readEnvironmentScope(environmentId, AuthOrchestrationReadScope)
    ) {
      setState("missing");
      return;
    }
    const controller = new AbortController();
    pending.current = controller;
    setState("pending");
    const result = await read(
      {
        environmentId,
        input: { requestId, threadId, messageId, sourceRevision: row.sourceRevision },
      },
      { signal: controller.signal },
    );
    if (controller.signal.aborted) return;
    if (
      result._tag !== "Success" ||
      !result.value ||
      !readEnvironmentScope(environmentId, AuthOrchestrationReadScope)
    ) {
      setState("missing");
      return;
    }
    setExcerpt(result.value);
    setState("expanded");
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focus the destination after the exact source has loaded
  useEffect(() => {
    if (state === "open") destination.current?.focus({ preventScroll: true });
  }, [state]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancel a pending source read when its disclosure leaves the list
  useEffect(() => () => pending.current?.abort(), []);
  return (
    <>
      {state === "open" && excerpt && row.requestThreadId && row.messageId && (
        <section
          role="region"
          aria-label={gt`Original message`}
          className="fixed inset-0 z-[52] flex flex-col bg-background p-4 md:right-(--agenda-width)"
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.stopPropagation();
              dismiss();
            }
          }}
        >
          <header className="flex items-center justify-between border-b pb-2">
            <Button variant="ghost" ref={destination} onClick={dismiss}>{gt`Back`}</Button>
            <Button
              variant="outline"
              onClick={() => {
                if (!row.requestThreadId || !row.messageId) return;
                const ref = scopeThreadRef(row.environmentId, row.requestThreadId);
                openThreadFindOnQuery(scopedThreadKey(ref), {
                  query: excerpt.slice(0, 64),
                  start: { entryId: row.messageId, occurrence: 0 },
                });
                dismiss();
                go(ref);
              }}
            >
              <MessagesSquareIcon />
              {gt`Open thread`}
            </Button>
          </header>
          <blockquote className="mx-auto w-full max-w-3xl overflow-auto py-6 whitespace-pre-wrap [overflow-wrap:anywhere]">
            {excerpt}
          </blockquote>
        </section>
      )}
      <Button
        variant="ghost"
        size="sm"
        aria-expanded={state !== "closed" && state !== "missing"}
        aria-busy={state === "pending"}
        onClick={() => void toggle()}
      >
        <MessagesSquareIcon />
        {gt`Your messages`}
        <ChevronDownIcon className={state === "closed" ? "-rotate-90" : ""} />
      </Button>
      {state === "pending" && <div role="status">{gt`Loading…`}</div>}
      {state === "missing" && <div role="status">{gt`Source unavailable`}</div>}
      {excerpt && (
        <button
          type="button"
          ref={button}
          className="block w-full rounded border-l-2 px-2 py-1 text-left whitespace-pre-wrap [overflow-wrap:anywhere] hover:bg-muted/50"
          onClick={() => {
            if (!readEnvironmentScope(row.environmentId, AuthOrchestrationReadScope)) {
              setExcerpt(null);
              setState("missing");
              return;
            }
            setState("open");
          }}
        >
          <span className="line-clamp-3">{excerpt}</span>
        </button>
      )}
    </>
  );
}
