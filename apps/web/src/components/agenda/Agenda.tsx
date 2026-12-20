import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  createAgendaAtom,
  agendaHosts,
  agendaCandidateScopes,
  agendaRowSource,
  agendaScopeStatus,
} from "@t3tools/client-runtime/state/agenda";
import { answerComposeMessage } from "@t3tools/client-runtime/state/agenda-answer-flow";
import {
  agendaInitialScope,
  agendaListV3,
  agendaThreadStates,
  type AgendaBlockedOn,
  type AgendaRowV3,
  type AgendaRowViewV3,
  type AgendaStageView,
  agendaAnswerMessage,
} from "@t3tools/client-runtime/state/agenda-v3";
import {
  AuthOrchestrationReadScope,
  type DecisionMock,
  MessageId,
  ThreadId,
  type AgendaQuote,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  EllipsisIcon,
  ListIcon,
  SearchIcon,
  WifiOffIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useProjects, useVisibleThreadShells } from "~/state/entities";
import { environmentSummaries } from "~/state/presentation";
import { serverEnvironment } from "~/state/server";
import { readEnvironmentScope, environmentSession } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { randomUUID } from "~/lib/utils";
import { observeResize } from "~/lib/observeResize";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { openThreadFindOnQuery } from "../chat/threadFindStore";
import { useOpenItemUrl } from "./useOpenItemUrl";
import { useAgendaNow } from "./useAgendaNow";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Menu, MenuTrigger, MenuPopup, MenuItem, MenuRadioGroup, MenuRadioItem } from "../ui/menu";
import { CandidateReview } from "./CandidateReview";
import { AgendaItemView, type DecisionAnswer, type ItemActions } from "./AgendaItemView";
import { AgendaAnswered } from "./AgendaAnswered";
import { AgendaScan } from "./AgendaScan";
import { AgendaListView } from "./AgendaList";
import {
  CallOrb,
  CallRow,
  MiniBar,
  ReviewPill,
  ScopeSegments,
  HostStatusStrip,
  isCallLive,
  useCallState,
} from "./AgendaChrome";
import { useAgendaCall } from "~/speech/useAgendaCall";
import type { RowActions } from "./AgendaRows";
import { useAnswerDismiss } from "./useAnswerDismiss";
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
  consumeAgendaCallToggle,
  laterAgendaItem,
  loadMoreAgenda,
  openAgendaItem,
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
  const now = Date.parse(useAgendaNow());
  const data = useAtomValue(agendaAtom);
  const shells = useVisibleThreadShells();
  const projects = useProjects();
  const environments = useAtomValue(environmentSummaries.environmentsAtom);
  const store = useAgenda();
  const flows = useAnswers((s) => s.flows);
  const images = useAnswerImages((s) => s.images);
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn);
  const startRequestThread = useAtomCommand(serverEnvironment.agendaStartRequestThread);
  const retryDecisionMock = useAtomCommand(serverEnvironment.agendaRetryDecisionMock);
  const readAnswerText = useAtomCommand(serverEnvironment.agendaAnswerText);
  const answerDismiss = useAnswerDismiss();
  const [retrying, setRetrying] = useState<string | null>(null);
  const [mocks, setMocks] = useState<
    Readonly<Record<string, Readonly<Record<string, DecisionMock>>>>
  >({});
  const callEnvironment =
    current?.environmentId ?? environments.find((env) => env.isEnabled)?.environmentId ?? null;
  const canScan = useAtomValue(serverEnvironment.agendaAssistantScanPermission(callEnvironment));
  const { driver, unavailable } = useAgendaCall({ environmentId: callEnvironment });
  const call = useCallState(driver);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- dispatches global conversation-mode shortcut requests to the mounted Agenda call driver
  useEffect(() => {
    if (!store.pendingCallToggle) return;
    consumeAgendaCallToggle();
    if (isCallLive(driver.getState())) {
      driver.end();
    } else if (callEnvironment !== null) {
      void driver.start();
    }
  }, [callEnvironment, driver, store.pendingCallToggle]);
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
  const [answeredOpen, setAnsweredOpen] = useState(false);
  const [scanning, setScanning] = useState(false);
  const search = useRef<HTMLButtonElement>(null);

  const scope = store.scope ?? agendaInitialScope(current);
  const list = agendaListV3({
    rows: data.rows.map((row) =>
      mocks[row.key] ? { ...row, decisionMocks: { ...row.decisionMocks, ...mocks[row.key] } } : row,
    ),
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
  const scopeStatus = agendaScopeStatus(data, list.scope, current?.environmentId, store.host);
  const { unavailableHost, known, loading } = scopeStatus;
  const raw = new Map<string, AgendaRowV3>(data.rows.map((row) => [row.key, row]));
  const flat = list.sections.flatMap((section) => section.rows);
  const queue = [
    ...flat.filter((row) => !store.later.includes(row.key)),
    ...store.later.flatMap((key) => flat.filter((row) => row.key === key)),
  ];
  const openedIndex =
    store.opened === null ? -1 : queue.findIndex((row) => row.key === store.opened);
  const opened = openedIndex < 0 ? null : queue[openedIndex]!;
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
    openAnswer: (row) =>
      row.message ? goQuote(row.environmentId, row.message, row.subject) : openAgendaItem(row.key),
    openThread: (row, threadId) => go(scopeThreadRef(row.environmentId, ThreadId.make(threadId))),
    openBlocked: goBlocked,
    openEta: (row, eta) => eta.quote && goQuote(row.environmentId, eta.quote, null),
  };

  const startThread = async (row: Extract<AgendaRowViewV3, { kind: "request" }>) => {
    if (started[row.key]?.phase === "pending") return;
    setStarted((s) => ({ ...s, [row.key]: { phase: "pending" } }));
    const result = await startRequestThread({
      environmentId: row.environmentId,
      input: { itemId: row.id as never },
    });
    if (result._tag !== "Success") {
      setStarted((s) => ({
        ...s,
        [row.key]: { phase: "failed", failure: gt`Could not start the thread` },
      }));
      return;
    }
    setStarted((s) => ({
      ...s,
      [row.key]: {
        phase: "started",
        threadId: result.value.threadId,
        name: row.subject.slice(0, 80),
      },
    }));
    go(scopeThreadRef(row.environmentId, result.value.threadId));
  };

  const retryMock = async (row: AgendaRowViewV3, questionId: string, optionId: string) => {
    setRetrying(optionId);
    const result = await retryDecisionMock({
      environmentId: row.environmentId,
      input: { itemId: row.id, questionId, optionId },
    });
    setRetrying(null);
    if (result._tag === "Success") {
      setMocks((all) => ({
        ...all,
        [row.key]: { ...all[row.key], [optionId]: result.value.mock },
      }));
    }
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
    loadAnswer: async (quote) => {
      const result = await readAnswerText({
        environmentId: row.environmentId,
        input: { threadId: quote.threadId, messageId: quote.messageId },
      });
      return result._tag === "Success" ? result.value : null;
    },
    sendFollowUp: (text) => {
      const source = raw.get(row.key);
      if (source) void sendMessage(source, text);
    },
  });

  const answerFor = (row: AgendaStageView): DecisionAnswer => {
    const rawRow = raw.get(row.key);
    const options = row.options.map((o) => o.id);
    const labels = new Map(row.options.map((o) => [o.id, o.label]));
    const kept = images[row.flowKey] ?? [];
    const post: AnswerPost = (effect) =>
      rawRow
        ? sendMessage(
            rawRow,
            agendaAnswerMessage(row, answerComposeMessage(labels, effect.pick, effect.note) ?? ""),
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
      flow: flows[row.flowKey] ?? answerFlowFor(row.flowKey, options),
      images: kept,
      now,
      onEvent: (event) => {
        if (event.type === "detach")
          setAnswerImages(row.flowKey, (all) => all.filter((i) => i.id !== event.id));
        dispatchAnswer(row.flowKey, options, event, post);
      },
      onFiles: (files) => {
        for (const file of files.filter((f) => f.type.startsWith("image/"))) {
          void readFile(file).then((dataUrl) => {
            const id = randomUUID();
            setAnswerImages(row.flowKey, (all) => [
              ...all,
              {
                id,
                name: file.name || "image",
                dataUrl,
                mimeType: file.type,
                sizeBytes: file.size,
              },
            ]);
            dispatchAnswer(row.flowKey, options, { type: "attach", id }, post);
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
    scope === "all"
      ? new Map(projects.map((p) => [JSON.stringify([p.environmentId, p.id]), p.title]))
      : null;
  const showOrbInHeader =
    opened === null && desktop === false ? true : opened === null && width >= 480;

  const panelRef = useRef<HTMLElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- move keyboard focus to the mounted sidebar
  useEffect(() => {
    const panel = panelRef.current;
    if (panel && !panel.contains(document.activeElement)) {
      panel.focus({ preventScroll: true });
    }
  }, []);

  return (
    <aside
      data-agenda-panel=""
      aria-label={gt`Agenda`}
      tabIndex={-1}
      ref={(element) => {
        panelRef.current = element;
        return element
          ? observeResize(element, ([entry]) => entry && setWidth(entry.contentRect.width))
          : undefined;
      }}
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
      className="fixed inset-0 z-[51] flex h-dvh min-w-0 flex-col border-l bg-background text-foreground outline-none md:relative md:z-auto md:w-(--agenda-width) md:shrink-0"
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
            {showOrbInHeader && !isCallLive(call) ? (
              <CallOrb driver={driver} disabled={callEnvironment === null} />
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
              <MenuItem disabled={callEnvironment === null} onClick={() => setAnsweredOpen(true)}>
                {gt`Answered`}
              </MenuItem>
              <MenuItem
                disabled={callEnvironment === null || !canScan || scanning}
                onClick={() => setScanning(true)}
              >{gt`Scan sessions`}</MenuItem>
              <MenuItem
                disabled={callEnvironment === null || isCallLive(call)}
                onClick={() => void driver.start()}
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
        <div role="search" className="border-b p-2">
          <Input
            type="search"
            autoFocus
            aria-label={gt`Search`}
            placeholder={gt`Search`}
            onKeyDown={(event) => {
              if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
              event.preventDefault();
              event.stopPropagation();
              useAgenda.setState({ query: null, loaded: {} });
              search.current?.focus({ preventScroll: true });
            }}
            value={store.query}
            onChange={(event) =>
              useAgenda.setState({ query: event.currentTarget.value, loaded: {} })
            }
          />
        </div>
      ) : null}
      {scanning && callEnvironment ? (
        <AgendaScan environmentId={callEnvironment} onClose={() => setScanning(false)} />
      ) : null}
      {loading ? (
        <HostStatusStrip
          hosts={scopeStatus.hosts}
          onOpen={() => void navigate({ to: "/settings/connections" })}
        />
      ) : unavailableHost ? (
        <button
          type="button"
          className="flex w-full items-center gap-2 border-b bg-muted/40 px-3 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground"
          onClick={() => void navigate({ to: "/settings/connections" })}
        >
          <WifiOffIcon className="size-3.5 shrink-0 text-warning-foreground" />
          <span className="min-w-0 flex-1 truncate">
            {gt`Unavailable: ${{ host: unavailableHost }}`}
          </span>
          <ChevronRightIcon className="size-3.5 shrink-0 opacity-60" />
        </button>
      ) : null}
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
            source={
              projectNames
                ? agendaRowSource(
                    opened.host,
                    opened.projectId
                      ? (projectNames.get(
                          JSON.stringify([opened.environmentId, opened.projectId]),
                        ) ?? null)
                      : null,
                  )
                : null
            }
            actions={itemActions(opened)}
            answerFor={answerFor}
            environmentId={opened.environmentId}
            threadRef={
              opened.threadId
                ? scopeThreadRef(opened.environmentId, ThreadId.make(opened.threadId))
                : null
            }
            starting={started[opened.key]?.phase === "pending"}
            startFailure={started[opened.key]?.failure}
            desktop={desktop}
            retrying={retrying}
            onSwipe={step}
            onRetryMock={(questionId, optionId) => void retryMock(opened, questionId, optionId)}
          />
        ) : (
          <>
            {list.review.count > 0 ? (
              <ReviewPill
                count={list.review.count}
                onClick={() => openAgendaItem(list.review.keys[0] ?? null)}
              />
            ) : null}
            <AgendaListView
              list={list}
              currentKey={null}
              projects={projectNames}
              actions={rowActions}
              empty={known}
              loading={loading}
              dismiss={answerDismiss}
              onMore={loadMoreAgenda}
            />
          </>
        )}
      </div>
      {isCallLive(call) ? (
        opened || call.phase === "failed" ? (
          <CallRow driver={driver} unavailable={unavailable} />
        ) : (
          <MiniBar
            driver={driver}
            onReturn={() => {
              const item = call.subject && queue.find((row) => row.id === call.subject!.itemId);
              if (item) openAgendaItem(item.key);
            }}
          />
        )
      ) : null}
      {answeredOpen && callEnvironment ? (
        <AgendaAnswered
          environmentId={callEnvironment}
          back={() => setAnsweredOpen(false)}
          openThread={(threadId) => {
            setAnsweredOpen(false);
            go(scopeThreadRef(callEnvironment, threadId));
          }}
        />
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
