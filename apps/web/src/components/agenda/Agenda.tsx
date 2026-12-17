import { useZenNow } from "../zen/useZenQueue";
import { markdownLinkLabels } from "@t3tools/shared/markdownLinks";
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  agendaDetail,
  agendaBrief,
  agendaPreview,
  reviewStep,
  agendaScopes,
  agendaSection,
  agendaSections,
  agendaView,
  agendaHosts,
  agendaCandidateScopes,
  filterAgenda,
  createAgendaAtom,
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
  LightbulbIcon,
  PlayIcon,
  ChevronDownIcon,
  CircleDotIcon,
  TriangleAlertIcon,
  CircleHelpIcon,
  ClockIcon,
  MessagesSquareIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useAgenda, closeAgenda as close } from "./agendaStore";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { useProjects, useVisibleThreadShells } from "~/state/entities";
import { environmentSummaries } from "~/state/presentation";
import { serverEnvironment } from "~/state/server";
import { readEnvironmentScope, environmentSession } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { formatRelativeTimeLabel } from "~/timestampFormat";
import { openThreadFindOnQuery } from "../chat/threadFindStore";
import { AgendaReview } from "./AgendaReview";
import { Input } from "../ui/input";
import { CandidateReview } from "./CandidateReview";
import { Menu, MenuTrigger, MenuPopup, MenuRadioGroup, MenuRadioItem } from "../ui/menu";
import { Button } from "../ui/button";

const agendaAtom = createAgendaAtom(
  environmentSummaries.environmentsAtom,
  serverEnvironment,
  environmentSession,
);
type AgendaProps = { current: ScopedThreadRef | null; draft: NamedAgendaProject | null };
export function Agenda({ current, draft }: AgendaProps) {
  const open = useAgenda((s) => s.open);
  return open ? <AgendaPanel current={current} draft={draft} /> : null;
}
const icons = [CircleHelpIcon, MessagesSquareIcon, ClockIcon, CircleDotIcon, ClockIcon];
const colors = [
  "text-amber-600 dark:text-amber-400",
  "text-emerald-600 dark:text-emerald-400",
  "text-muted-foreground",
  "text-primary",
  "text-muted-foreground",
];

function AgendaPanel({ current, draft }: AgendaProps) {
  const locale = useLocale();
  const now = Date.parse(useZenNow());
  const gt = useGT(),
    m = useMessages();
  const selectedScope = useAgenda((s) => s.scope);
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
  const project = active ?? draft;
  const scope = selectedScope === "project" && project ? "project" : "all";
  const filter = scope === "project" && project ? project : "all";
  const { visible: scoped, source } = agendaView(data.rows, filter, current, shells, data.hosts);
  const query = useAgenda((s) => s.query);
  const host = useAgenda((s) => s.host);
  const hosts = agendaHosts(environments);
  const feeds = agendaCandidateScopes(hosts, filter, active, host);
  const activeKey =
    (scope === "all" || feeds.length > 0) &&
    JSON.stringify([scope, host, scope === "all" ? null : feeds[0]?.scope]);
  const suggestions = activeKey && activeKey === candidateKey;
  const visible = filterAgenda(scoped, host, query);
  const [folded, setFolded] = useState<ReadonlySet<number>>(new Set());
  const search = useRef<HTMLButtonElement>(null);
  const canReview = (row: AgendaRow) =>
    row.available && agendaSection(row) <= 1 && (row.kind !== "decide" || !!source(row));
  const ready = visible.filter(canReview);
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
        <header className="flex flex-wrap items-center justify-between gap-1 border-b p-1.5 wco:pr-(--workspace-native-controls-inset) [-webkit-app-region:no-drag]">
          <h2 className="sr-only" ref={heading} tabIndex={-1}>{gt`Agenda`}</h2>
          <div className="flex items-center gap-0.5">
            {activeKey && (
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={gt`Suggestions`}
                title={gt`Suggestions`}
                onClick={() => setCandidateKey(activeKey)}
              >
                <LightbulbIcon />
              </Button>
            )}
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
          </div>
          <div className="ml-auto">
            <ToggleGroup
              aria-label={gt`Scope`}
              value={[scope]}
              onValueChange={([next]) => {
                if (next !== "project" && next !== "all") return;
                useAgenda.setState({ scope: next, host: null });
                reset();
              }}
            >
              <ToggleGroupItem value="project" disabled={!project}>
                {m(agendaScopes.project)}
              </ToggleGroupItem>
              <ToggleGroupItem value="all">{m(agendaScopes.all)}</ToggleGroupItem>
            </ToggleGroup>
          </div>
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
          {data.unavailable
            .filter(
              ({ environmentId }) =>
                (scope === "all" || project?.environmentId === environmentId) &&
                (!host || host === environmentId),
            )
            .map(({ environmentId, host }) => (
              <p
                className="px-3 py-1.5 text-xs text-muted-foreground [overflow-wrap:anywhere]"
                key={environmentId}
              >{gt`Unavailable: ${{ host }}`}</p>
            ))}
          {!visible.length && (
            <p className="p-4 text-muted-foreground">
              {data.known && (!host || hosts.some((h) => h.id === host))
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
                    className="flex w-full items-center gap-2 bg-muted/50 px-3 py-2 text-xs font-medium text-muted-foreground"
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
                  const brief = agendaBrief(row);
                  const secondary = agendaPreview(row, brief, detail);
                  const actionable = canReview(row);
                  const disclose = () => setExpanded(open ? null : row.key);
                  const context = detail.context !== secondary ? detail.context : null;
                  const changes = detail.changes.filter((line) => line !== secondary);
                  return (
                    <article
                      key={row.key}
                      className="mx-3 flex items-start border-b border-border/60 py-1 text-sm [overflow-wrap:anywhere]"
                    >
                      <button
                        type="button"
                        className="-ml-2 flex size-9 shrink-0 items-center justify-center rounded hover:bg-muted/50"
                        aria-label={gt`Details` + " · " + brief.heading}
                        aria-expanded={open}
                        onClick={disclose}
                      >
                        {open ? (
                          <ChevronDownIcon className="size-4" />
                        ) : row.kind === "failure" ? (
                          <TriangleAlertIcon className="size-4 text-destructive" />
                        ) : (
                          <Icon className={`size-4 ${colors[i]}`} />
                        )}
                      </button>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-start gap-2">
                          <button
                            type="button"
                            className="min-h-9 min-w-0 flex-1 rounded py-1.5 text-left font-medium leading-5 hover:bg-muted/50"
                            onClick={(event) => {
                              if (actionable) {
                                trigger.current = event.currentTarget;
                                setReview({ keys: [row.key], index: 0 });
                              } else if (owner) go(scopeThreadRef(row.environmentId, owner.id));
                              else disclose();
                            }}
                          >
                            <span className={open ? "whitespace-pre-wrap" : "line-clamp-2"}>
                              {brief.heading}
                            </span>
                          </button>
                          <time
                            dateTime={row.at}
                            className="shrink-0 pt-2 text-xs text-muted-foreground"
                          >
                            {detail.eta ?? formatRelativeTimeLabel(row.at)}
                          </time>
                        </div>
                        {secondary && (
                          <p
                            className={`pb-1 text-xs leading-4 text-muted-foreground ${open ? "whitespace-pre-wrap" : "line-clamp-1"}`}
                          >
                            {markdownLinkLabels(secondary)}
                          </p>
                        )}
                        {open && (
                          <div className="space-y-1.5 pb-2 text-xs leading-4">
                            {context && <p>{markdownLinkLabels(context)}</p>}
                            {(!actionable ? changes : context ? [] : changes.slice(0, 1)).map(
                              (line) => (
                                <p key={line}>{markdownLinkLabels(line)}</p>
                              ),
                            )}
                            {actionable && !context && !changes.length && (
                              <p className="text-muted-foreground">
                                {[owner?.title, row.host].filter(Boolean).join(" · ")}
                              </p>
                            )}
                            {row.requestState === "closed" ? (
                              <p>{gt`Closed`}</p>
                            ) : row.requestState === "missing" ? (
                              <p>{gt`Source unavailable`}</p>
                            ) : null}
                            {!actionable && (
                              <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
                                {owner ? (
                                  <button
                                    type="button"
                                    className="inline-flex min-w-0 items-center gap-1 text-left hover:text-primary"
                                    onClick={() => go(scopeThreadRef(row.environmentId, owner.id))}
                                  >
                                    <span className="truncate">{owner.title}</span>
                                    <ArrowUpRightIcon className="size-3 shrink-0" />
                                  </button>
                                ) : (
                                  <span>{gt`Unavailable`}</span>
                                )}
                                {original && row.messageId && row.requestId && (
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
                                )}
                              </div>
                            )}
                            {!actionable && detail.original && detail.original !== row.text && (
                              <blockquote className="border-l-2 pl-2 whitespace-pre-wrap">
                                {detail.original}
                              </blockquote>
                            )}
                          </div>
                        )}
                      </div>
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
          title={m(agendaScopes[scope])}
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
          owner={source(reviewRow)?.title}
          source={
            source(reviewRow, true) && reviewRow.messageId && reviewRow.requestId ? (
              <SourceButton
                key={JSON.stringify([
                  reviewRow.key,
                  reviewRow.messageId,
                  reviewRow.requestThreadId,
                  reviewRow.sourceRevision,
                ])}
                row={reviewRow}
                go={go}
              />
            ) : null
          }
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
