import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  createAgendaAtom,
  agendaHosts,
  agendaCandidateScopes,
} from "@t3tools/client-runtime/state/agenda";
import { answerComposeMessage } from "@t3tools/client-runtime/state/agendaAnswerFlow";
import {
  agendaInitialScope,
  agendaListV3,
  agendaThreadStates,
  type AgendaBlockedOn,
  type AgendaRowV3,
  type AgendaRowViewV3,
} from "@t3tools/client-runtime/state/agendaV3";
import {
  AuthOrchestrationReadScope,
  MessageId,
  ThreadId,
  type AgendaQuote,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  ChevronDownIcon,
  ChevronUpIcon,
  EllipsisIcon,
  ListIcon,
  SearchIcon,
  XIcon,
} from "lucide-react";
import { useRef, useState } from "react";
import { useProjects, useVisibleThreadShells } from "~/state/entities";
import { environmentSummaries } from "~/state/presentation";
import { serverEnvironment } from "~/state/server";
import { readEnvironmentScope, environmentSession } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { randomUUID } from "~/lib/utils";
import { observeResize } from "~/lib/observeResize";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { openThreadFindOnQuery } from "../chat/threadFindStore";
import { useOpenItemUrl } from "../infoItems/InfoItemParts";
import { useZenNow } from "../zen/useZenQueue";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Menu, MenuTrigger, MenuPopup, MenuItem, MenuRadioGroup, MenuRadioItem } from "../ui/menu";
import { CandidateReview } from "./CandidateReview";
import { AgendaItemView, type DecisionAnswer, type ItemActions } from "./AgendaItemView";
import { AgendaListView } from "./AgendaList";
import { CallRow, MiniBar, Orb, ReviewPill, ScopeSegments } from "./AgendaChrome";
import { KIND_ICON, type RowActions } from "./AgendaRows";
import {
  answerFlowFor,
  dispatchAnswer,
  setAnswerImages,
  useAnswerImages,
  useAnswers,
  type AnswerPost,
} from "./agendaAnswers";
import {
  closeAgenda,
  laterAgendaItem,
  loadMoreAgenda,
  openAgendaItem,
  setAgendaCall,
  setAgendaScope,
  useAgenda,
} from "./agendaStore";

const agendaAtom = createAgendaAtom(
  environmentSummaries.environmentsAtom,
  serverEnvironment,
  environmentSession,
);

type AgendaProps = {
  current: ScopedThreadRef | null;
  draft: { environmentId: string; projectId: unknown } | null;
};
export function Agenda({ current, draft }: AgendaProps) {
  const open = useAgenda((s) => s.open);
  return open ? <AgendaPanel current={current} draft={draft} /> : null;
}

const readFile = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });

function AgendaPanel({ current }: AgendaProps) {
  const gt = useGT();
  const navigate = useNavigate();
  const now = Date.parse(useZenNow());
  const data = useAtomValue(agendaAtom);
  const shells = useVisibleThreadShells();
  const projects = useProjects();
  const environments = useAtomValue(environmentSummaries.environmentsAtom);
  const store = useAgenda();
  const flows = useAnswers((s) => s.flows);
  const images = useAnswerImages((s) => s.images);
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn);
  const openUrl = useOpenItemUrl(current?.environmentId ?? ("" as never));
  const desktop = useMediaQuery("md");
  const [width, setWidth] = useState(0);
  const [started, setStarted] = useState<
    Readonly<
      Record<
        string,
        {
          phase: "pending" | "failed" | "started";
          threadId?: string;
          name?: string;
          failure?: string;
        }
      >
    >
  >({});
  const [suggestions, setSuggestions] = useState(false);
  const search = useRef<HTMLButtonElement>(null);

  const scope = store.scope ?? agendaInitialScope(current);
  const list = agendaListV3({
    rows: data.rows,
    scope,
    current,
    shells,
    now,
    host: store.host,
    query: store.query,
    threadStates: agendaThreadStates(shells),
    loaded: store.loaded,
    assistantBacklog: data.assistantBacklog,
  });
  const raw = new Map<string, AgendaRowV3>(data.rows.map((row) => [row.key, row]));
  const flat = list.sections.flatMap((section) => section.rows);
  const queue = [
    ...flat.filter((row) => !store.later.includes(row.key)),
    ...store.later.flatMap((key) => flat.filter((row) => row.key === key)),
  ];
  const openedIndex =
    store.opened === null ? -1 : queue.findIndex((row) => row.key === store.opened);
  const opened = openedIndex < 0 ? null : queue[openedIndex]!;
  const call = store.call;
  const iconOnly = opened !== null || (desktop && width < 480);

  const go = (thread: ScopedThreadRef) => {
    if (!readEnvironmentScope(thread.environmentId, AuthOrchestrationReadScope)) return;
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(thread) });
    if (window.matchMedia("(max-width: 767px)").matches) closeAgenda();
  };
  const goQuote = (
    environmentId: AgendaRowV3["environmentId"],
    quote: AgendaQuote,
    text: string | null,
  ) => {
    const ref = scopeThreadRef(environmentId, quote.threadId);
    if (text) {
      openThreadFindOnQuery(scopedThreadKey(ref), {
        query: text.slice(0, 64),
        start: { entryId: quote.messageId, occurrence: 0 },
      });
    }
    go(ref);
  };
  const goBlocked = (row: AgendaRowViewV3, blocked: AgendaBlockedOn) => {
    if (blocked.ref && blocked.kind === "session")
      go(scopeThreadRef(row.environmentId, ThreadId.make(blocked.ref)));
    else if (blocked.quote) goQuote(row.environmentId, blocked.quote, null);
  };
  const rowActions: RowActions = {
    open: (key) => openAgendaItem(key),
    openThread: (row, threadId) => go(scopeThreadRef(row.environmentId, ThreadId.make(threadId))),
    openBlocked: goBlocked,
    openEta: (row, eta) => eta.quote && goQuote(row.environmentId, eta.quote, null),
  };

  const startThread = async (row: Extract<AgendaRowViewV3, { kind: "request" }>) => {
    const source = shells.find(
      (shell) => shell.environmentId === row.environmentId && shell.id === row.threadId,
    );
    if (!source || started[row.key]?.phase === "pending") return;
    setStarted((s) => ({ ...s, [row.key]: { phase: "pending" } }));
    const threadId = ThreadId.make(randomUUID());
    const createdAt = new Date().toISOString();
    const result = await startTurn({
      environmentId: row.environmentId,
      input: {
        threadId,
        message: {
          messageId: MessageId.make(randomUUID()),
          role: "user",
          text: row.subject,
          attachments: [],
        },
        modelSelection: source.modelSelection,
        titleSeed: row.subject,
        runtimeMode: source.runtimeMode,
        interactionMode: source.interactionMode,
        bootstrap: {
          createThread: {
            projectId: source.projectId,
            title: row.subject.slice(0, 80),
            modelSelection: source.modelSelection,
            runtimeMode: source.runtimeMode,
            interactionMode: source.interactionMode,
            branch: source.branch,
            worktreePath: null,
            createdAt,
          },
        },
        createdAt,
      },
    } as never);
    setStarted((s) => ({
      ...s,
      [row.key]:
        result._tag === "Success"
          ? { phase: "started", threadId, name: row.subject.slice(0, 80) }
          : { phase: "failed", failure: gt`Could not start the thread` },
    }));
  };

  const sendMessage = async (
    row: AgendaRowV3,
    text: string,
    attachments: readonly never[] = [],
  ) => {
    const shell = shells.find(
      (t) => t.environmentId === row.environmentId && t.id === row.threadId,
    );
    if (!shell || !row.threadId)
      return { ok: false as const, reason: gt`The thread is not available` };
    const result = await startTurn({
      environmentId: row.environmentId,
      input: {
        threadId: ThreadId.make(row.threadId),
        message: { messageId: MessageId.make(randomUUID()), role: "user", text, attachments },
        runtimeMode: shell.runtimeMode,
        interactionMode: shell.interactionMode,
        dispatchMode: "queue",
        createdAt: new Date().toISOString(),
        resendAfterSocketLoss: false,
      },
    } as never);
    return result._tag === "Success"
      ? { ok: true as const }
      : { ok: false as const, reason: gt`The message did not reach the thread` };
  };

  const itemActions = (row: AgendaRowViewV3): ItemActions => ({
    openThread: (threadId) => go(scopeThreadRef(row.environmentId, ThreadId.make(threadId))),
    openQuote: (quote, text) => goQuote(row.environmentId, quote, text),
    openBlocked: (blocked) => goBlocked(row, blocked),
    openUrl,
    startThread: () => row.kind === "request" && void startThread(row),
    sendFollowUp: (text) => {
      const source = raw.get(row.key);
      if (source) void sendMessage(source, text);
    },
  });

  const answerFor = (row: AgendaRowViewV3): DecisionAnswer | null => {
    if (row.kind !== "decide") return null;
    const rawRow = raw.get(row.key);
    const options = row.options.map((o) => o.id);
    const labels = new Map(row.options.map((o) => [o.id, o.label]));
    const kept = images[row.key] ?? [];
    const post: AnswerPost = (effect) =>
      rawRow
        ? sendMessage(
            rawRow,
            answerComposeMessage(labels, effect.pick, effect.note) ?? "",
            kept
              .filter((image) => effect.attachments.includes(image.id))
              .map((image) => ({
                type: "image",
                name: image.name,
                mimeType: image.mimeType,
                sizeBytes: image.sizeBytes,
                dataUrl: image.dataUrl,
              })) as never,
          )
        : Promise.resolve({ ok: false as const, reason: gt`The thread is not available` });
    return {
      flow: flows[row.key] ?? answerFlowFor(row.key, options),
      images: kept,
      now,
      onEvent: (event) => {
        if (event.type === "detach")
          setAnswerImages(row.key, (all) => all.filter((i) => i.id !== event.id));
        dispatchAnswer(row.key, options, event, post);
      },
      onFiles: (files) => {
        for (const file of files.filter((f) => f.type.startsWith("image/"))) {
          void readFile(file).then((dataUrl) => {
            const id = randomUUID();
            setAnswerImages(row.key, (all) => [
              ...all,
              {
                id,
                name: file.name || "image",
                dataUrl,
                mimeType: file.type,
                sizeBytes: file.size,
              },
            ]);
            dispatchAnswer(row.key, options, { type: "attach", id }, post);
          });
        }
      },
    };
  };

  const step = (direction: 1 | -1) => {
    const next = queue[openedIndex + direction];
    if (next) openAgendaItem(next.key);
  };
  const hosts = agendaHosts(environments);
  const activeKey = scope !== "chat" || current ? JSON.stringify([scope, store.host]) : null;
  const active = current
    ? shells.find((s) => s.environmentId === current.environmentId && s.id === current.threadId)
    : null;
  const feeds = agendaCandidateScopes(
    hosts,
    scope === "all" ? "all" : scope === "chat" ? "thread" : "project",
    active,
    store.host,
  );
  const projectNames =
    scope === "all" ? new Map(projects.map((p) => [p.id as string, p.title])) : null;
  const callActive = call.phase !== "idle";
  const showOrbInHeader =
    opened === null && desktop === false ? true : opened === null && width >= 480;

  return (
    <aside
      data-agenda-panel=""
      aria-label={gt`Agenda`}
      ref={(element) =>
        element
          ? observeResize(element, ([entry]) => entry && setWidth(entry.contentRect.width))
          : undefined
      }
      onKeyDown={(event) => {
        const target = event.target instanceof HTMLElement ? event.target : null;
        const typing = !!target?.closest("input,textarea,[contenteditable=true]");
        if (event.key === "Escape") {
          if (typing) return;
          event.stopPropagation();
          if (opened) openAgendaItem(null);
          else if (store.query !== null) useAgenda.setState({ query: null });
          else closeAgenda();
          return;
        }
        if (typing || !desktop || event.ctrlKey || event.metaKey) return;
        if (event.key === "j") step(1);
        else if (event.key === "k") step(-1);
        else if (event.key === "l" && opened) {
          laterAgendaItem(opened.key);
          step(1);
        } else if (event.key === "Enter" && !opened && target?.closest("[data-agenda-row]")) return;
      }}
      className="fixed inset-0 z-[51] flex h-dvh min-w-0 flex-col border-l bg-background text-foreground md:relative md:z-auto md:w-(--agenda-width) md:shrink-0"
    >
      <header className="flex flex-wrap items-center gap-1.5 border-b p-1.5 wco:pr-(--workspace-native-controls-inset) [-webkit-app-region:no-drag]">
        {opened ? (
          <>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={gt`Agenda`}
              onClick={() => openAgendaItem(null)}
            >
              <ListIcon />
            </Button>
            <Button size="sm" variant="ghost-muted" onClick={() => openAgendaItem(null)}>
              {(() => {
                const Icon = KIND_ICON[opened.kind];
                return <Icon />;
              })()}
              <span className="tabular-nums">{gt`${{ n: openedIndex + 1 }} / ${{ total: queue.length }}`}</span>
            </Button>
            <Button
              size="sm"
              variant="ghost-muted"
              onClick={() => {
                laterAgendaItem(opened.key);
                step(1);
              }}
            >{gt`Later`}</Button>
            {desktop ? (
              <>
                <Button
                  size="icon-sm"
                  variant="ghost-muted"
                  aria-label={gt`Previous`}
                  disabled={openedIndex <= 0}
                  onClick={() => step(-1)}
                >
                  <ChevronUpIcon />
                </Button>
                <Button
                  size="icon-sm"
                  variant="ghost-muted"
                  aria-label={gt`Next`}
                  disabled={openedIndex >= queue.length - 1}
                  onClick={() => step(1)}
                >
                  <ChevronDownIcon />
                </Button>
              </>
            ) : null}
          </>
        ) : (
          <>
            {showOrbInHeader && call.phase === "idle" ? (
              <Orb
                size="md"
                label={gt`Talk it through: the assistant reads each open item and takes your spoken answers`}
                onClick={() => void navigate({ to: "/zen" })}
              />
            ) : null}
            <h2 className="px-1 text-sm font-medium">{gt`Agenda`}</h2>
          </>
        )}
        <div className="ml-auto flex items-center gap-1">
          <ScopeSegments
            scope={list.scope}
            segments={list.segments}
            iconOnly={iconOnly}
            onScope={(next) => {
              setAgendaScope(next);
              document.querySelector("[data-agenda-scroll]")?.scrollTo(0, 0);
            }}
          />
          {opened === null ? (
            <Button
              ref={search}
              size="icon-sm"
              variant="ghost"
              aria-label={gt`Search`}
              aria-pressed={store.query !== null}
              onClick={() => useAgenda.setState({ query: store.query === null ? "" : null })}
            >
              <SearchIcon />
            </Button>
          ) : null}
          <Menu>
            <MenuTrigger render={<Button size="icon-sm" variant="ghost" aria-label={gt`More`} />}>
              <EllipsisIcon />
            </MenuTrigger>
            <MenuPopup align="end">
              {activeKey ? (
                <MenuItem onClick={() => setSuggestions(true)}>{gt`Suggestions`}</MenuItem>
              ) : null}
              <MenuItem
                onClick={() => void navigate({ to: "/zen" })}
              >{gt`Conversation mode`}</MenuItem>
              {hosts.length > 1 ? (
                <MenuRadioGroup
                  value={store.host ?? ""}
                  onValueChange={(value) => useAgenda.setState({ host: value || null })}
                >
                  <MenuRadioItem closeOnClick value="">{gt`All environments`}</MenuRadioItem>
                  {hosts.map((h) => (
                    <MenuRadioItem closeOnClick key={h.id} value={h.id}>
                      {h.title}
                    </MenuRadioItem>
                  ))}
                </MenuRadioGroup>
              ) : null}
            </MenuPopup>
          </Menu>
          {!desktop ? (
            <Button size="icon-sm" variant="ghost" aria-label={gt`Close`} onClick={closeAgenda}>
              <XIcon />
            </Button>
          ) : null}
        </div>
      </header>
      {store.query !== null && opened === null ? (
        <div className="border-b p-2">
          <Input
            type="search"
            autoFocus
            aria-label={gt`Search`}
            value={store.query}
            onChange={(event) =>
              useAgenda.setState({ query: event.currentTarget.value, loaded: {} })
            }
          />
        </div>
      ) : null}
      {data.unavailable.map(({ environmentId, host }) => (
        <p
          key={environmentId}
          className="border-b px-3 py-1.5 text-xs text-muted-foreground"
        >{gt`Unavailable: ${{ host }}`}</p>
      ))}
      <div className="relative flex min-h-0 flex-1 flex-col">
        {opened ? (
          <AgendaItemView
            key={opened.key}
            row={
              opened.kind === "request" &&
              started[opened.key]?.phase === "started" &&
              opened.thread.state === "none"
                ? {
                    ...opened,
                    thread: {
                      state: "unknown",
                      threadId: started[opened.key]!.threadId!,
                      name: started[opened.key]!.name!,
                      startable: false,
                    },
                  }
                : opened
            }
            raw={raw.get(opened.key)!}
            actions={itemActions(opened)}
            answer={answerFor(opened)}
            environmentId={opened.environmentId}
            threadRef={
              opened.threadId
                ? scopeThreadRef(opened.environmentId, ThreadId.make(opened.threadId))
                : null
            }
            starting={started[opened.key]?.phase === "pending"}
            startFailure={started[opened.key]?.failure}
            onRetryMock={() => undefined}
          />
        ) : (
          <>
            <AgendaListView
              list={list}
              currentKey={null}
              projects={projectNames}
              actions={rowActions}
              empty={data.known}
              onMore={loadMoreAgenda}
            />
            {list.review.count > 0 && !callActive ? (
              <ReviewPill
                count={list.review.count}
                onClick={() => openAgendaItem(list.review.keys[0] ?? null)}
              />
            ) : null}
          </>
        )}
      </div>
      {call.phase !== "idle" ? (
        opened || call.phase === "failed" ? (
          <CallRow
            call={call}
            levels={[0, 0, 0, 0, 0, 0, 0, 0]}
            onType={() =>
              setAgendaCall({ ...(call as Extract<typeof call, { phase: "live" }>), typing: true })
            }
            onPause={() =>
              setAgendaCall({
                ...(call as Extract<typeof call, { phase: "live" }>),
                paused: !(call as Extract<typeof call, { phase: "live" }>).paused,
              })
            }
            onEnd={() => setAgendaCall({ phase: "idle" })}
            onFix={() => void navigate({ to: "/zen" })}
            onPickVoice={() => void navigate({ to: "/zen" })}
          />
        ) : (
          <MiniBar
            call={call}
            onReturn={() => void navigate({ to: "/zen" })}
            onToggle={() => setAgendaCall({ ...call, paused: !call.paused })}
          />
        )
      ) : null}
      {suggestions && activeKey ? (
        <CandidateReview
          key={activeKey}
          feeds={feeds}
          projectTitles={
            new Map(projects.map((p) => [JSON.stringify([p.environmentId, p.id]), p.title]))
          }
          available={data.hosts}
          title={gt`Suggestions`}
          back={() => setSuggestions(false)}
        />
      ) : null}
    </aside>
  );
}
