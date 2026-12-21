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
  agendaListV3,
  agendaProjectOptions,
  agendaThreadStates,
  type AgendaBlockedOn,
  type AgendaRowV3,
  type AgendaRowViewV3,
  type AgendaStageView,
  agendaAnswerMessage,
} from "@t3tools/client-runtime/state/agenda-v3";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type DecisionMock,
  type EnvironmentId,
  MessageId,
  ThreadId,
  type AgendaQuote,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  ChevronDownIcon,
  ArrowLeftIcon,
  ChevronUpIcon,
  EllipsisIcon,
  FolderIcon,
  SearchIcon,
  WifiOffIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useProjects, useVisibleThreadShells } from "~/state/entities";
import { environmentSummaries } from "~/state/presentation";
import { serverEnvironment } from "~/state/server";
import { readEnvironmentScope, useEnvironmentScope, environmentSession } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { randomUUID } from "~/lib/utils";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { openThreadFindOnQuery } from "../chat/threadFindStore";
import { useOpenItemUrl } from "./useOpenItemUrl";
import { useAgendaNow } from "./useAgendaNow";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { toastManager } from "../ui/toast";
import { Menu, MenuTrigger, MenuPopup, MenuItem } from "../ui/menu";
import { CandidateReview } from "./CandidateReview";
import { AgendaItemView, type DecisionAnswer, type ItemActions } from "./AgendaItemView";
import { AgendaAnswered } from "./AgendaAnswered";
import { AgendaScan } from "./AgendaScan";
import { AgendaListView } from "./AgendaList";
import { CallOrb, CallRow, MiniBar, isCallLive, useCallState } from "./AgendaChrome";
import { WorkspaceAssistantPanel } from "./WorkspaceAssistantPanel";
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
  toggleAgendaLater,
  loadMoreAgenda,
  openAgendaItem,
  setAgendaFilter,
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
  const assistant = useAgenda((s) => s.assistant);
  if (assistant)
    return (
      <WorkspaceAssistantPanel
        initialHost={current?.environmentId ?? draft?.environmentId ?? null}
      />
    );
  return open ? <AgendaPanel current={current} draft={draft} /> : null;
}

const readFile = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });

function AgendaPanel({ current, draft }: AgendaProps) {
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
  const hosts = agendaHosts(environments);
  const host = hosts.find((h) => h.id === store.host)?.id ?? null;
  const projectOptions = agendaProjectOptions(
    projects,
    new Map(hosts.map((h) => [h.id, h.title])),
    host,
  );
  const project = projectOptions.find((p) => p.id === store.project);
  const currentShell = current
    ? shells.find(
        (shell) => shell.environmentId === current.environmentId && shell.id === current.threadId,
      )
    : null;
  const currentProjectRef = currentShell
    ? { environmentId: currentShell.environmentId, projectId: currentShell.projectId }
    : draft && typeof draft.projectId === "string"
      ? { environmentId: draft.environmentId, projectId: draft.projectId }
      : null;
  const currentProject = currentProjectRef
    ? projects.find(
        (entry) =>
          entry.environmentId === currentProjectRef.environmentId &&
          entry.id === currentProjectRef.projectId,
      )
    : null;
  const currentProjectKey = currentProjectRef
    ? JSON.stringify([currentProjectRef.environmentId, currentProjectRef.projectId])
    : null;
  const currentProjectSelected = currentProjectKey !== null && store.project === currentProjectKey;
  const filter = project?.environmentId ?? host;
  const selectedEnvironment =
    filter ??
    current?.environmentId ??
    (draft ? hosts.find((h) => h.id === draft.environmentId)?.id : hosts[0]?.id) ??
    null;
  const selectedProject = project?.projectId ?? null;
  const canScan = useAtomValue(
    serverEnvironment.agendaAssistantScanPermission(selectedEnvironment),
  );
  // A filter or route change must never redirect an active microphone.
  const [callTarget, setCallTarget] = useState({
    environmentId: selectedEnvironment,
    projectId: selectedProject,
  });
  const { driver, unavailable } = useAgendaCall(callTarget);
  const call = useCallState(driver);
  if (
    !isCallLive(call) &&
    (selectedEnvironment !== callTarget.environmentId || selectedProject !== callTarget.projectId)
  ) {
    setCallTarget({ environmentId: selectedEnvironment, projectId: selectedProject });
  }
  const canCall = useEnvironmentScope(callTarget.environmentId, AuthOrchestrationOperateScope);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- dispatches global conversation-mode shortcut requests to the mounted Agenda call driver
  useEffect(() => {
    if (!canCall && isCallLive(driver.getState())) driver.end();
    if (!store.pendingCallToggle) return;
    consumeAgendaCallToggle();
    if (isCallLive(driver.getState())) {
      driver.end();
    } else if (canCall) {
      void driver.start();
    }
  }, [canCall, driver, store.pendingCallToggle]);
  const desktop = useMediaQuery("md");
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
  const [answeredHost, setAnsweredHost] = useState<EnvironmentId | null>(null);
  const [scanHost, setScanHost] = useState<EnvironmentId | null>(null);
  const search = useRef<HTMLButtonElement>(null);
  const listPosition = useRef(0);

  const rows = data.rows
    .filter(
      (row) =>
        !project ||
        (row.environmentId === project.environmentId && row.projectId === project.projectId),
    )
    .map((row) =>
      mocks[row.key] ? { ...row, decisionMocks: { ...row.decisionMocks, ...mocks[row.key] } } : row,
    );
  const list = agendaListV3({
    rows,
    scope: "all",
    current,
    shells,
    now,
    host: filter,
    query: store.query,
    threadStates: agendaThreadStates(shells),
    loaded: store.loaded,
    reviewAll: { later: store.later, opened: store.opened },
  });
  const { unavailableHost, known, loading } = agendaScopeStatus(data, "all", null, filter);
  const raw = new Map<string, AgendaRowV3>(rows.map((row) => [row.key, row]));
  const { keys: queue, opened } = list.review;
  const openedIndex = opened ? queue.indexOf(opened.key) : -1;
  const openUrl = useOpenItemUrl(opened?.environmentId ?? null);
  const canOperate = useEnvironmentScope(
    opened?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const next = queue[openedIndex + 1] ?? null;
  const later =
    opened && (opened.kind === "decide" || opened.kind === "act")
      ? {
          deferred: store.later.includes(opened.key),
          toggle: () => toggleAgendaLater(opened.key, next),
        }
      : undefined;
  const done = useAtomCommand(serverEnvironment.agendaDone);
  const [pending, setPending] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const complete = async () => {
    if (!opened || opened.kind !== "act" || !canOperate || pending) return;
    const source = raw.get(opened.key)!;
    setPending(opened.key);
    setFailed(null);
    const environmentId = opened.environmentId;
    const id = source.decisionQuestions?.[0]?.id ?? source.id;
    const result = await done({ environmentId, input: { id, done: true } });
    setPending(null);
    if (result._tag !== "Success" || !result.value.updated) {
      setFailed(opened.key);
      return;
    }
    if (useAgenda.getState().opened === opened.key) openAgendaItem(next);
    const undo = async () => {
      const restored = await done({ environmentId, input: { id, done: false } });
      if (restored._tag !== "Success" || !restored.value.updated) {
        toastManager.add({ type: "error", title: gt`Could not restore the item` });
      }
    };
    const toast = toastManager.add({
      type: "success",
      title: gt`Done`,
      description: opened.subject,
      timeout: 5000,
      actionProps: {
        children: gt`Undo`,
        onClick: () => {
          toastManager.close(toast);
          void undo();
        },
      },
    });
  };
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
    later,
    startThread: () => row.kind === "request" && void startThread(row),
    loadAnswer: async (quote) => {
      const result = await readAnswerText({
        environmentId: row.environmentId,
        input: { threadId: quote.threadId, messageId: quote.messageId },
      });
      return result._tag === "Success" ? result.value : null;
    },
    sendFollowUp: canOperate ? (text) => sendMessage(raw.get(row.key)!, text) : null,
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
    const key = queue[openedIndex + direction];
    if (key) openAgendaItem(key);
  };
  const activeKey = JSON.stringify([host, project?.id]);
  const feeds = agendaCandidateScopes(hosts, project ?? "all", null, host);
  const projectNames = new Map(
    projects.map((p) => [JSON.stringify([p.environmentId, p.id]), p.title]),
  );
  const panelRef = useRef<HTMLElement>(null);
  const selectFilter = (environmentId: string | null, projectId: string | null) => {
    listPosition.current = 0;
    setAgendaFilter(environmentId, projectId);
    panelRef.current?.querySelector("[data-agenda-scroll]")?.scrollTo(0, 0);
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- move keyboard focus to the mounted sidebar
  useEffect(() => {
    const panel = panelRef.current;
    if (panel && (opened?.key || !panel.contains(document.activeElement))) {
      panel.focus({ preventScroll: true });
    }
  }, [opened?.key]);

  return (
    <aside
      data-agenda-panel=""
      aria-label={gt`Agenda`}
      tabIndex={-1}
      ref={panelRef}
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
        else if (event.key === "l") later?.toggle();
        else if (event.key === "/" && !opened) {
          event.preventDefault();
          useAgenda.setState({ query: "", loaded: {} });
        }
      }}
      className="fixed inset-0 z-[51] flex h-dvh min-w-0 flex-col border-l bg-background text-foreground outline-none md:relative md:z-auto md:w-(--agenda-width) md:shrink-0"
    >
      <header className="flex h-12 shrink-0 items-center gap-1 border-b px-2 wco:pr-(--workspace-native-controls-inset) [-webkit-app-region:no-drag]">
        {opened ? (
          <>
            <Button size="sm" variant="ghost" onClick={() => openAgendaItem(null)}>
              <ArrowLeftIcon />
              {gt`Back`}
            </Button>
            <span className="min-w-0 truncate px-1 text-xs tabular-nums text-muted-foreground">{gt`${{ n: openedIndex + 1 }} / ${{ total: queue.length }}`}</span>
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
              disabled={!next}
              onClick={() => step(1)}
            >
              <ChevronDownIcon />
            </Button>
          </>
        ) : (
          <>
            {!isCallLive(call) ? <CallOrb driver={driver} disabled={!canCall} /> : null}
            {!desktop && (
              <h2 className="min-w-0 truncate px-1 text-sm font-medium">{gt`Agenda`}</h2>
            )}
          </>
        )}
        <div className="ml-auto flex items-center gap-1">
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
          {!opened ? (
            <Button
              data-agenda-review=""
              size="sm"
              disabled={!queue.length}
              onClick={() => openAgendaItem(queue[0] ?? null)}
            >{gt`Review`}</Button>
          ) : null}
          <Menu>
            <MenuTrigger render={<Button size="icon-sm" variant="ghost" aria-label={gt`More`} />}>
              <EllipsisIcon />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem onClick={() => setSuggestions(true)}>{gt`Suggestions`}</MenuItem>
              <MenuItem
                disabled={selectedEnvironment === null}
                onClick={() => setAnsweredHost(selectedEnvironment)}
              >
                {gt`Answered`}
              </MenuItem>
              <MenuItem
                disabled={!selectedEnvironment || !canScan || scanHost !== null}
                onClick={() => setScanHost(selectedEnvironment)}
              >{gt`Scan sessions`}</MenuItem>
              <MenuItem
                disabled={!canCall || isCallLive(call)}
                onClick={() => void driver.start()}
              >{gt`Conversation mode`}</MenuItem>
              {unavailableHost ? (
                <MenuItem onClick={() => void navigate({ to: "/settings/connections" })}>
                  <WifiOffIcon />
                  {gt`Unavailable: ${{ host: unavailableHost }}`}
                </MenuItem>
              ) : null}
              {data.assistantBacklog > 0 ? (
                <MenuItem
                  disabled
                >{gt`${{ count: data.assistantBacklog }} messages not read yet`}</MenuItem>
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
        <div role="search" className="flex h-12 shrink-0 items-center border-b px-2">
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
      ) : !opened ? (
        <div className="flex h-12 shrink-0 items-center border-b px-2">
          <Button
            size="sm"
            variant={currentProjectSelected ? "default" : "outline"}
            disabled={currentProject === null}
            aria-pressed={currentProjectSelected}
            aria-label={gt`Current project`}
            onClick={() =>
              selectFilter(
                currentProjectSelected ? null : currentProjectRef!.environmentId,
                currentProjectSelected ? null : currentProjectKey,
              )
            }
          >
            <FolderIcon />
            <span className="truncate">
              {currentProject
                ? gt`Current project: ${{ project: currentProject.title }}`
                : gt`Current project`}
            </span>
          </Button>
        </div>
      ) : null}
      {scanHost ? <AgendaScan environmentId={scanHost} onClose={() => setScanHost(null)} /> : null}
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
            source={agendaRowSource(
              opened.host,
              opened.projectId
                ? (projectNames.get(JSON.stringify([opened.environmentId, opened.projectId])) ??
                    null)
                : null,
            )}
            actions={itemActions(opened)}
            done={
              opened.kind === "act" && canOperate
                ? {
                    pending: pending !== null,
                    failed: failed === opened.key,
                    onClick: () => void complete(),
                  }
                : undefined
            }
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
          <AgendaListView
            listPosition={listPosition}
            later={store.later}
            list={list}
            currentKey={null}
            projects={projectNames}
            actions={rowActions}
            empty={known}
            loading={loading}
            dismiss={answerDismiss}
            onMore={loadMoreAgenda}
          />
        )}
      </div>
      {isCallLive(call) ? (
        opened || call.phase === "failed" ? (
          <CallRow driver={driver} unavailable={unavailable} />
        ) : (
          <MiniBar
            driver={driver}
            onReturn={() => {
              const item =
                call.subject &&
                queue.find(
                  (key) =>
                    raw.get(key)?.id === call.subject!.itemId &&
                    raw.get(key)?.environmentId === callTarget.environmentId,
                );
              if (item) openAgendaItem(item);
            }}
          />
        )
      ) : null}
      {answeredHost ? (
        <AgendaAnswered
          environmentId={answeredHost}
          back={() => setAnsweredHost(null)}
          openThread={(threadId) => {
            setAnsweredHost(null);
            go(scopeThreadRef(answeredHost, threadId));
          }}
        />
      ) : null}
      {suggestions ? (
        <CandidateReview
          key={activeKey}
          feeds={feeds}
          projectTitles={projectNames}
          available={data.hosts}
          title={gt`Suggestions`}
          back={() => setSuggestions(false)}
        />
      ) : null}
    </aside>
  );
}
