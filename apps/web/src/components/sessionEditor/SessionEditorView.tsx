import type {
  EnvironmentId,
  SessionEditorCopy,
  SessionEditorError,
  SessionEditorRow,
  ThreadId,
  ThreadMessageEntry,
  SessionEditorPendingApply,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { LegendList, type LegendListRef } from "@legendapp/list/react";
import { useGT } from "gt-react";
import {
  ArchiveRestoreIcon,
  BookOpenIcon,
  MessagesSquareIcon,
  SearchIcon,
  Trash2Icon,
  Undo2Icon,
  XIcon,
} from "lucide-react";
import { useNavigate } from "@tanstack/react-router";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { openThreadFindOnQuery } from "../chat/threadFindStore";
import { useSessionEditorMode } from "../../state/sessionEditorMode";
import {
  EnvironmentId as EnvironmentIdSchema,
  ThreadId as ThreadIdSchema,
} from "@t3tools/contracts";
import {
  createContext,
  use,
  type ReactNode,
  useLayoutEffect,
  useEffect,
  useEffectEvent,
  useReducer,
  useRef,
  useState,
} from "react";

import {
  sessionEditorApply,
  sessionEditorArmApply,
  sessionEditorDisarmApply,
  sessionEditorGetPendingApply,
  sessionEditorPutBack,
  sessionEditorRead,
  sessionEditorReadEntry,
} from "../../state/sessionEditor";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Spinner } from "../ui/spinner";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { buildThreadRouteParams } from "../../threadRoutes";
import { MemoryTab } from "./MemoryTab";
import { MessagesTab } from "./MessagesTab";
import { PendingApplyBar } from "./PendingApplyBar";
import type { ApplyMode, PendingApplyRefusal } from "./pendingApplyBar.logic";
import { EditorRow } from "./SessionEditorRow";
import {
  changeCount,
  goingUuids,
  guardedOperations,
  recoverBatch,
} from "@t3tools/client-runtime/state/sessionEditorChanges";
import {
  editorReducer,
  matchesFilter,
  NO_EDITOR_CHANGES,
  oldestFirst,
  unreadUuids,
  uuidsAfter,
  uuidsBetween,
  type KindFilter,
} from "@t3tools/client-runtime/state/sessionEditorModel";

type Waiting = Omit<SessionEditorPendingApply, "armedAt">;

interface Loaded {
  readonly revision: string;
  /** Newest first, as the server pages them. */
  readonly rows: ReadonlyArray<SessionEditorRow>;
  readonly nextBefore: number | null;
  readonly copies: ReadonlyArray<SessionEditorCopy>;
  readonly unparseableLines: number;
}

type Field = {
  readonly kind: "edit" | "insert";
  readonly uuid: string;
  readonly text: string;
  readonly loading: boolean;
  readonly role: "user" | "assistant";
  readonly original: string | null;
};

// Following a thread link unmounts ChatView. Only dirty sessions keep their working set.
const drafts = new Map<
  string,
  {
    state: typeof NO_EDITOR_CHANGES;
    field: Field | null;
    loaded: Loaded;
    route: "in_place" | "fallback" | null;
    panel: "memory" | "messages" | "changes" | "history" | null;
    waiting: Waiting | null;
    ownArm: string | null;
  }
>();

const FILTERS: ReadonlyArray<KindFilter> = ["all", "messages", "tools", "errors"];

const SessionRows = createContext<((id: string, children: ReactNode) => ReactNode) | null>(null);
export function SessionMessage({
  messageId,
  children,
}: {
  messageId: string;
  children: ReactNode;
}) {
  const render = use(SessionRows);
  return render ? render(messageId, children) : children;
}

export function SessionEditorView(props: {
  readonly children: ReactNode;
  readonly enabled: boolean;
  readonly running?: boolean;
  readonly composerInset?: number;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const { environmentId, threadId, enabled } = props;
  const gt = useGT();
  const read = useAtomCommand(sessionEditorRead, { reportFailure: false });
  const readEntry = useAtomCommand(sessionEditorReadEntry, { reportFailure: false });
  const apply = useAtomCommand(sessionEditorApply, { reportFailure: false });
  const putBack = useAtomCommand(sessionEditorPutBack, { reportFailure: false });
  const arm = useAtomCommand(sessionEditorArmApply, { reportFailure: false });
  const disarm = useAtomCommand(sessionEditorDisarmApply, { reportFailure: false });
  const getPending = useAtomCommand(sessionEditorGetPendingApply, { reportFailure: false });
  const navigate = useNavigate();

  const key = scopedThreadKey(scopeThreadRef(environmentId, threadId));
  const [saved] = useState(() => drafts.get(key));
  const [loaded, setLoaded] = useState<Loaded | null>(saved?.loaded ?? null);
  const [error, setError] = useState<{ reason: string; detail: string } | null>(null);
  const [state, dispatch] = useReducer(editorReducer, saved?.state ?? NO_EDITOR_CHANGES);
  const [field, setField] = useState<Field | null>(saved?.field ?? null);
  const [working, setWorking] = useState(false);
  const [route, setRoute] = useState<"in_place" | "fallback" | null>(saved?.route ?? null);
  const request = useRef(0);
  const pendingRequest = useRef(0);
  const ownArm = useRef<string | null>(saved?.ownArm ?? null);
  const fieldRequest = useRef(0);
  const editorRoot = useRef<HTMLDivElement>(null);
  const [waiting, setWaiting] = useState<Waiting | null>(saved?.waiting ?? null);
  const [panel, setPanel] = useState<"memory" | "messages" | "changes" | "history" | null>(
    saved?.panel ?? null,
  );
  const [memoryOpened, setMemoryOpened] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [turnRunning, setTurnRunning] = useState(false);
  const armed = waiting?.state === "armed" ? waiting.mode : null;
  const [armRefusal, setArmRefusal] = useState<PendingApplyRefusal | null>(null);

  const [filter, setFilter] = useState<KindFilter>("all");
  const [query, setQuery] = useState("");
  const [focusedUuid, setFocusedUuid] = useState<string | null>(null);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const anchorRef = useRef<string | null>(null);
  // Set at once by arrow keys so a fast second key reads the row the first one moved to.
  const focusedRef = useRef<string | null>(null);
  const listRef = useRef<LegendListRef | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const changes = state.current;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep the draft across thread navigation and release its snapshot when clean
  useLayoutEffect(() => {
    if (loaded && (changeCount(changes) > 0 || (field && !field.loading))) {
      drafts.set(key, {
        loaded,
        state,
        field: field?.loading ? null : field,
        route,
        panel: panel === "history" ? panel : null,
        waiting,
        ownArm: ownArm.current,
      });
    } else drafts.delete(key);
  }, [key, loaded, changes, state, field, route, panel, waiting]);

  const describeFailure = (result: Parameters<typeof squashAtomCommandFailure>[0]) => {
    const failure = squashAtomCommandFailure(result) as Partial<SessionEditorError>;
    return {
      reason: typeof failure.reason === "string" ? failure.reason : "failed",
      detail: typeof failure.detail === "string" ? failure.detail : gt`Something went wrong.`,
    };
  };

  const load = async (before?: number, applied = false) => {
    const mine = ++request.current;
    const result = await read({
      environmentId,
      input: before === undefined ? { threadId } : { threadId, before },
    });
    if (mine !== request.current) return;
    setLoadingMore(false);
    if (result._tag !== "Success") return setError(describeFailure(result));
    if (before !== undefined && loaded?.revision !== result.value.revision)
      return setError({ reason: "conflict", detail: gt`Changed meanwhile` });
    let incoming = result.value;
    if (!applied && loaded && before === undefined && (changeCount(changes) || field)) {
      if (incoming.revision === loaded.revision) {
        incoming = { ...incoming, rows: loaded.rows, nextBefore: loaded.nextBefore };
      } else {
        const prior = new Map(loaded.rows.map((row) => [row.uuid, row]));
        const ids = new Set([
          ...changes.edits.keys(),
          ...changes.deletes,
          ...changes.inserts.map((item) => item.afterUuid),
          ...(field ? [field.uuid] : []),
        ]);
        const verified = (rows: readonly SessionEditorRow[]) => {
          for (const row of rows)
            if (row.fingerprint && prior.get(row.uuid)?.fingerprint === row.fingerprint)
              ids.delete(row.uuid);
        };
        verified(incoming.rows);
        while (ids.size && incoming.nextBefore !== null) {
          const next = await read({
            environmentId,
            input: { threadId, before: incoming.nextBefore },
          });
          if (mine !== request.current) return;
          if (next._tag !== "Success") return setError(describeFailure(next));
          if (
            next.value.revision !== incoming.revision ||
            (next.value.nextBefore ?? -1) >= incoming.nextBefore
          )
            break;
          verified(next.value.rows);
          incoming = { ...next.value, rows: [...incoming.rows, ...next.value.rows] };
        }
        if (ids.size) return setError({ reason: "conflict", detail: gt`Changed meanwhile` });
      }
    }
    if (incoming.route) setRoute(incoming.route);
    setError(null);
    setLoaded((current) => ({
      revision: before === undefined ? incoming.revision : (current?.revision ?? incoming.revision),
      rows: before === undefined ? incoming.rows : [...(current?.rows ?? []), ...incoming.rows],
      nextBefore: incoming.nextBefore,
      copies: incoming.copies,
      unparseableLines: incoming.unparseableLines,
    }));
  };

  const refresh = useEffectEvent((running?: boolean) => {
    if (running && loaded) return;
    if (!field && changeCount(changes) === 0 && !working) void load();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- synchronize the host snapshot on opening, reconnect and turn completion
  useEffect(() => {
    if (!enabled) return;
    const onOnline = () => refresh();
    // oxlint-disable-next-line react/set-state-in-effect -- refresh starts the read, state changes after the host responds
    refresh(props.running);
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, [enabled, props.running]);

  const all = oldestFirst(loaded?.rows ?? []);
  const rows = all.filter((row) => matchesFilter(row, filter, query));
  const going = goingUuids(all, changes);
  const unread = unreadUuids(all);
  const count = changeCount(changes);
  const rowByUuid = new Map(all.map((row) => [row.uuid, row] as const));

  const byMessage = new Map(
    all.flatMap((row) => (row.messageId ? [[row.messageId, row] as const] : [])),
  );
  const locked = working || waiting?.state === "armed" || waiting?.state === "firing";
  const details = rows.filter((row) => !row.messageId);
  const focusRow = (uuid: string) => {
    const row = rowByUuid.get(uuid);
    const element = editorRoot.current?.querySelector<HTMLElement>(
      `[data-row-uuid="${CSS.escape(uuid)}"]`,
    );
    if (!row) return;
    if (element) {
      element.focus();
      element.scrollIntoView({ block: "nearest" });
    } else if (row.messageId) {
      openThreadFindOnQuery(scopedThreadKey(scopeThreadRef(environmentId, threadId)), {
        query: row.text.slice(0, 64),
        start: { entryId: row.messageId, occurrence: 0 },
      });
    } else {
      setPanel("history");
      const index = details.findIndex((item) => item.uuid === uuid);
      if (index >= 0) void listRef.current?.scrollToIndex({ index, animated: false });
    }
    focusedRef.current = uuid;
    setFocusedUuid(uuid);
  };

  const startEdit = async (row: SessionEditorRow) => {
    if (
      locked ||
      field ||
      going.has(row.uuid) ||
      row.editable === false ||
      row.kind === "reasoning" ||
      row.kind.startsWith("tool")
    )
      return;
    const mine = ++fieldRequest.current;
    const draft = changes.edits.get(row.uuid);
    const value = {
      kind: "edit" as const,
      uuid: row.uuid,
      role: row.kind === "user" ? ("user" as const) : ("assistant" as const),
    };
    setField({ ...value, text: draft ?? row.text, original: row.text, loading: row.textTruncated });
    if (!row.textTruncated) return;
    const full = await readEntry({ environmentId, input: { threadId, uuid: row.uuid } });
    if (mine !== fieldRequest.current) return;
    if (full._tag === "Success")
      setField({
        ...value,
        text: draft ?? full.value.text,
        original: full.value.text,
        loading: false,
      });
    else {
      setField(null);
      setError(describeFailure(full));
    }
  };
  const cancelField = () => {
    fieldRequest.current++;
    setField(null);
    if (field) focusRow(field.uuid);
  };
  const commitField = (role: "user" | "assistant", text: string) => {
    if (!field || field.loading || locked) return;
    if (field.kind === "edit") {
      dispatch({
        type: "edit",
        uuid: field.uuid,
        text,
        original: field.original,
      });
    } else if (text.trim().length > 0) {
      dispatch({ type: "insert", afterUuid: field.uuid, role, text });
    }
    cancelField();
  };

  const pick = (uuid: string, shift: boolean) => {
    const anchor = anchorRef.current;
    setPicked((current) => {
      const next = new Set(current);
      if (shift && anchor !== null) for (const id of uuidsBetween(rows, anchor, uuid)) next.add(id);
      else if (next.has(uuid)) next.delete(uuid);
      else next.add(uuid);
      return next;
    });
    anchorRef.current = uuid;
  };

  const deleteRows = (uuids: ReadonlyArray<string>) => {
    if (!locked && !field) dispatch({ type: "delete", uuids });
  };

  const afterApply = async () => {
    drafts.delete(key);
    pendingRequest.current++;
    ownArm.current = null;
    setWaiting(null);
    setArmRefusal(null);
    dispatch({ type: "clear" });
    setPicked(new Set());
    setLoaded(null);
    await load(undefined, true);
  };

  const checkPending = useEffectEvent(async () => {
    const mine = ++pendingRequest.current;
    const result = await getPending({
      environmentId,
      input: { threadId, includeChanges: !count && !waiting?.operations },
    });
    if (mine !== pendingRequest.current) return;
    if (result._tag !== "Success") return setError(describeFailure(result));
    const { pending, turnRunning, route } = result.value;
    setTurnRunning(turnRunning);
    setRoute(route);
    setWaiting(pending && waiting?.armId === pending.armId ? { ...waiting, ...pending } : pending);
    if (pending?.state !== "refused") setArmRefusal(null);
    if (pending?.state === "refused") {
      setArmRefusal({ kind: "failed" });
      setError({ reason: "failed", detail: pending.reason ?? gt`Not applied` });
    } else if (waiting && !pending) {
      // Another device can cancel the same arm. Keep drafts until the host confirms the write.
      if (result.value.lastAppliedArmId === waiting.armId && ownArm.current === waiting.armId)
        await afterApply();
      else if (count === 0) await load();
      else setError({ reason: "conflict", detail: gt`Changed meanwhile` });
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- only watch the host while an apply is outstanding
  useEffect(() => {
    if (!enabled) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      await checkPending();
      if (!stopped && (armed || waiting?.state === "firing")) timer = setTimeout(refresh, 2000);
    };
    void refresh();
    return () => {
      stopped = true;
      pendingRequest.current++;
      clearTimeout(timer);
    };
  }, [enabled, armed, waiting?.state]);

  const operations = guardedOperations(changes, rowByUuid);
  const missingTarget = operations.some(
    (op) => !rowByUuid.has(op._tag === "insert" ? op.afterUuid : op.uuid),
  );
  const portable =
    route === "fallback" ||
    operations.some(
      (operation) =>
        rowByUuid.get(operation._tag === "insert" ? operation.afterUuid : operation.uuid)?.portable,
    );
  const armChanges = async (mode: ApplyMode) => {
    if (!loaded || !count || locked || field || missingTarget) return;
    pendingRequest.current++;
    setWorking(true);
    setArmRefusal(null);
    const result = await arm({
      environmentId,
      input: {
        threadId,
        mode,
        revision: loaded.revision,
        operations,
        expectedArmId: waiting?.armId ?? null,
      },
    });
    setWorking(false);
    if (result._tag !== "Success") return setError(describeFailure(result));
    const { armId, fired, refusedReason } = result.value;
    if (refusedReason !== null) {
      setArmRefusal({ kind: "failed" });
      setWaiting({
        armId,
        mode,
        state: "refused",
        reason: refusedReason,
        operationCount: count,
      });
      return setError({ reason: "failed", detail: refusedReason });
    }
    if (fired) return afterApply();
    ownArm.current = armId;
    setWaiting({
      armId,
      mode,
      state: "armed",
      reason: null,
      operationCount: count,
    });
  };
  const cancelArmed = async () => {
    if (!waiting || working) return;
    pendingRequest.current++;
    setWorking(true);
    const result = await disarm({ environmentId, input: { threadId, armId: waiting.armId } });
    if (result._tag !== "Success" || !result.value.disarmed) {
      setWorking(false);
      return setError(
        result._tag !== "Success"
          ? describeFailure(result)
          : { reason: "conflict", detail: gt`Changed meanwhile` },
      );
    }
    let failure: { reason: string; detail: string } | null = null;
    if (!count && waiting.operations && loaded) {
      const { restored, older, nextBefore } = await recoverBatch(
        waiting.operations,
        rowByUuid,
        loaded,
        async (before) => {
          const next = await read({ environmentId, input: { threadId, before } });
          if (next._tag === "Success") return next.value;
          failure = describeFailure(next);
          return null;
        },
      );
      if (older.length) setLoaded({ ...loaded, rows: [...loaded.rows, ...older], nextBefore });
      if (restored) dispatch({ type: "restore", changes: restored });
      else if (failure === null) failure = { reason: "conflict", detail: gt`Changed meanwhile` };
    }
    setWorking(false);
    ownArm.current = null;
    setWaiting(null);
    setArmRefusal(null);
    setError(failure);
  };
  const openThread = (message: ThreadMessageEntry, atMessage = false) => {
    if (!message.otherThreadId) return;
    const target = scopeThreadRef(
      message.linkedEnvironmentId
        ? EnvironmentIdSchema.make(message.linkedEnvironmentId)
        : environmentId,
      ThreadIdSchema.make(message.otherThreadId),
    );
    if (atMessage)
      openThreadFindOnQuery(scopedThreadKey(target), {
        query: message.firstWords.slice(0, 64),
        start: { entryId: message.messageId, occurrence: 0 },
      });
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(target) });
  };
  const showInLog = (message: ThreadMessageEntry) => {
    setPanel(null);
    if (message.direction === "sent") return openThread(message, true);
    const row = byMessage.get(message.messageId);
    if (row) return focusRow(row.uuid);
    openThreadFindOnQuery(scopedThreadKey(scopeThreadRef(environmentId, threadId)), {
      query: message.firstWords.slice(0, 64),
      start: { entryId: message.messageId, occurrence: 0 },
    });
  };
  const applyChanges = async () => {
    if (!loaded || !count || locked || field || missingTarget) return;
    if (waiting?.state === "refused") return armChanges("now");
    pendingRequest.current++;
    setWorking(true);
    const result = await apply({
      environmentId,
      input: { threadId, revision: loaded.revision, operations },
    });
    setWorking(false);
    if (result._tag !== "Success") return setError(describeFailure(result));
    await afterApply();
  };
  const restoreCopy = async (copy: SessionEditorCopy) => {
    if (locked || field || count || !loaded) return;
    setWorking(true);
    const result = await putBack({
      environmentId,
      input: { threadId, copyId: copy.id, revision: loaded.revision },
    });
    setWorking(false);
    if (result._tag !== "Success") return setError(describeFailure(result));
    await afterApply();
  };
  const onKeyDown = (event: React.KeyboardEvent) => {
    const target = event.target as HTMLElement;
    if (
      !enabled ||
      locked ||
      field ||
      event.nativeEvent.isComposing ||
      target.closest("textarea, input, button, a, [contenteditable=true]")
    )
      return;
    const focusedNow = focusedRef.current ?? focusedUuid;
    const index = rows.findIndex((row) => row.uuid === focusedNow);
    const current = index < 0 ? undefined : rows[index];
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const next =
        rows[Math.min(rows.length - 1, Math.max(0, index + (event.key === "ArrowDown" ? 1 : -1)))];
      if (!next) return;
      if (event.shiftKey) pick(next.uuid, true);
      focusRow(next.uuid);
    } else if (event.key === "Enter" && current) {
      event.preventDefault();
      if (current.kind !== "tool_call" && current.kind !== "tool_result") void startEdit(current);
    } else if ((event.key === "Delete" || event.key === "Backspace") && current) {
      event.preventDefault();
      deleteRows(picked.size > 0 ? [...picked] : [current.uuid]);
      setPicked(new Set());
    } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
      event.preventDefault();
      dispatch({ type: "undo" });
    } else if (event.key === "Escape") setPicked(new Set());
  };

  const refusal: PendingApplyRefusal | null =
    armRefusal ??
    (error === null || error.reason === "unsupported-provider" || error.reason === "no-transcript"
      ? null
      : error.reason === "conflict"
        ? { kind: "conflict" }
        : error.reason === "running"
          ? { kind: "turn_started" }
          : { kind: "failed" });

  const loadEarlier = () => {
    if (loaded?.nextBefore == null || loadingMore || working) return;
    setLoadingMore(true);
    void load(loaded.nextBefore);
  };

  const renderEntry = (row: SessionEditorRow, children?: ReactNode) => (
    <EditorRow
      row={row}
      locked={locked || (field !== null && field.uuid !== row.uuid)}
      focused={focusedUuid === row.uuid || (focusedUuid === null && row === all.at(-1))}
      picked={picked.has(row.uuid)}
      going={going.has(row.uuid)}
      notRead={unread.has(row.uuid)}
      editedText={changes.edits.get(row.uuid)}
      inserts={changes.inserts.filter((insert) => insert.afterUuid === row.uuid)}
      field={field?.uuid === row.uuid ? field : null}
      onDraft={(text, role) => setField((current) => current && { ...current, text, role })}
      onFocusRow={() => {
        focusedRef.current = row.uuid;
        setFocusedUuid(row.uuid);
      }}
      onPick={(shift) => pick(row.uuid, shift)}
      onEdit={() => void startEdit(row)}
      onDelete={() => deleteRows([row.uuid])}
      onInsert={() =>
        setField({
          kind: "insert",
          uuid: row.uuid,
          text: "",
          loading: false,
          role: "user",
          original: null,
        })
      }
      onGoBackHere={() => deleteRows(uuidsAfter(all, row.uuid))}
      onUndo={() => dispatch({ type: "undoRow", uuid: row.uuid, pairUuid: row.pairUuid })}
      onUndoInsert={(key) => dispatch({ type: "undoInsert", key })}
      onFieldCommit={commitField}
      onFieldCancel={cancelField}
    >
      {children}
    </EditorRow>
  );
  const renderMessage = (id: string, children: ReactNode) => {
    const row = byMessage.get(id);
    if (row) return renderEntry(row, children);
    if (loaded?.nextBefore == null) return children;
    return (
      <>
        {children}
        <Button size="xs" variant="ghost" disabled={loadingMore || working} onClick={loadEarlier}>
          {loadingMore ? <Spinner /> : null}
          {gt`Load earlier`}
        </Button>
      </>
    );
  };
  const errorRows = all.filter(
    (row) => matchesFilter(row, "errors", "") || row.toolName === "Error",
  );
  const tabs = [
    { id: "changes", label: gt`Changes`, icon: Undo2Icon },
    { id: "memory", label: gt`Memory`, icon: BookOpenIcon },
    { id: "messages", label: gt`Messages`, icon: MessagesSquareIcon },
    { id: "history", label: gt`History`, icon: ArchiveRestoreIcon },
  ] as const;
  const togglePanel = (id: typeof panel) => {
    if (id === "memory") setMemoryOpened(true);
    setPanel(panel === id ? null : id);
  };
  const searched = filter !== "all" || query.trim() !== "";
  const history = searched ? rows : details;
  return (
    <div
      ref={editorRoot}
      className="@container/editor relative flex min-h-0 min-w-0 flex-1 flex-col"
      data-testid={enabled ? "session-editor" : undefined}
      onKeyDown={enabled ? onKeyDown : undefined}
    >
      {enabled ? (
        <>
          <div className="flex shrink-0 flex-wrap items-center gap-1 border-b bg-background px-2 py-1.5">
            {tabs.map(({ id, label, icon: Icon }) => (
              <SharedTooltipTrigger
                key={id}
                label={label}
                render={
                  <Button
                    size="compact"
                    variant={panel === id ? "secondary" : "ghost"}
                    aria-label={label}
                    aria-pressed={panel === id}
                    onClick={() => togglePanel(id)}
                  />
                }
              >
                <Icon aria-hidden />
                <span className="hidden @lg/editor:inline">{label}</span>
                {id === "changes" && (count || waiting?.operationCount || 0) > 0 ? (
                  <span className="tabular-nums">{count || waiting?.operationCount}</span>
                ) : null}
              </SharedTooltipTrigger>
            ))}
            {!loaded && !error ? <Spinner /> : null}
            <div className="flex-1" />
            <Button
              size="icon-xs"
              variant={searchOpen ? "secondary" : "ghost"}
              aria-pressed={searchOpen}
              aria-label={gt`Search`}
              onClick={() => {
                setSearchOpen(!searchOpen);
                setPanel(searchOpen ? null : "history");
              }}
            >
              <SearchIcon />
            </Button>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Close`}
              onClick={() => useSessionEditorMode.getState().exit()}
            >
              <XIcon />
            </Button>
          </div>
          {error ? (
            <div
              role="alert"
              className="flex items-center justify-between gap-2 border-b bg-destructive/5 px-3 py-1.5 text-xs"
            >
              <span className="min-w-0 break-words">{error.detail}</span>
              <Button
                variant="outline"
                size="xs"
                disabled={locked}
                onClick={() => void load()}
              >{gt`Retry`}</Button>
            </div>
          ) : null}
          {picked.size > 0 ? (
            <div className="flex items-center gap-2 border-b px-3 py-1 text-xs">
              <span className="flex-1 tabular-nums">{gt`${{ count: picked.size }} picked`}</span>
              <Button
                size="compact"
                variant="ghost"
                onClick={() => setPicked(new Set())}
              >{gt`Cancel`}</Button>
              <Button
                size="compact"
                variant="destructive-outline"
                disabled={locked || !!field}
                onClick={() => {
                  deleteRows([...picked]);
                  setPicked(new Set());
                }}
              >
                <Trash2Icon />
                {gt`Delete`}
              </Button>
            </div>
          ) : null}
          {(count > 0 || waiting || working) && route ? (
            <div className="border-b" data-testid="changes-bar">
              <PendingApplyBar
                pendingCount={count || waiting?.operationCount || 0}
                canCancelRefusal={waiting?.state === "refused"}
                turnRunning={props.running ?? turnRunning}
                armed={armed}
                applying={working || waiting?.state === "firing"}
                refusal={refusal}
                route={portable ? "fallback" : "in_place"}
                disabled={!!field || !count || missingTarget}
                onApply={() => void applyChanges()}
                onArm={(mode) => void armChanges(mode)}
                onCancel={() => void cancelArmed()}
              />
            </div>
          ) : null}
        </>
      ) : null}
      <div className="relative flex min-h-0 min-w-0 flex-1">
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          <SessionRows value={enabled ? renderMessage : null}>{props.children}</SessionRows>
        </div>
        {panel || memoryOpened ? (
          <aside
            hidden={!enabled || !panel}
            data-testid="editor-side-panel"
            style={{ marginBottom: props.composerInset }}
            className={
              enabled && panel
                ? "absolute inset-0 z-10 flex min-h-0 min-w-0 flex-col overflow-hidden border-l bg-background @3xl/editor:static @3xl/editor:w-[min(40%,25rem)]"
                : "hidden"
            }
          >
            <div className="flex items-center justify-between border-b px-3 py-1.5 text-sm font-medium">
              {tabs.find((tab) => tab.id === panel)?.label}
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={gt`Close panel`}
                onClick={() => setPanel(null)}
              >
                <XIcon />
              </Button>
            </div>
            {memoryOpened ? (
              <div hidden={panel !== "memory"} className="min-h-0 flex-1">
                <MemoryTab environmentId={environmentId} threadId={threadId} />
              </div>
            ) : null}
            {panel === "messages" ? (
              <MessagesTab
                environmentId={environmentId}
                threadId={threadId}
                onShowInLog={showInLog}
                onOpenThread={(message) => openThread(message, message.direction === "sent")}
              />
            ) : null}
            {panel === "changes" ? (
              <div className="min-h-0 flex-1 overflow-y-auto">
                <div className="flex items-center justify-between gap-1 px-3 py-2 text-xs text-muted-foreground">
                  <span>
                    {gt`Pending`} · {count || waiting?.operationCount || 0}
                  </span>
                  <Button
                    variant="ghost"
                    size="xs"
                    disabled={!count || locked || !!field}
                    onClick={() => dispatch({ type: "undoAll" })}
                  >
                    <Undo2Icon />
                    {gt`Undo all`}
                  </Button>
                </div>
                {(count ? operations : (waiting?.operations ?? [])).map((operation, i) => {
                  const id = operation._tag === "insert" ? operation.afterUuid : operation.uuid;
                  const row = rowByUuid.get(id);
                  const insert =
                    operation._tag === "insert"
                      ? changes.inserts[i - (count - changes.inserts.length)]
                      : undefined;
                  return (
                    <div
                      key={insert?.key ?? operation._tag + ":" + id + ":" + i}
                      className="flex items-start gap-2 border-t px-3 py-2 text-xs"
                    >
                      <button
                        type="button"
                        className="min-w-0 flex-1 text-left"
                        onClick={() => {
                          if (row?.messageId) setPanel(null);
                          focusRow(id);
                        }}
                      >
                        <span className="font-medium">
                          {operation._tag === "insert"
                            ? gt`Insert`
                            : operation._tag === "edit"
                              ? gt`Edit`
                              : gt`Delete`}
                        </span>
                        {unread.has(id) ? (
                          <span className="ml-2 text-muted-foreground">{gt`Not read`}</span>
                        ) : null}
                        {operation._tag !== "insert" ? (
                          <span className="mt-1 line-clamp-3 break-words whitespace-pre-wrap text-muted-foreground line-through">
                            {row?.text}
                          </span>
                        ) : null}
                        {operation._tag !== "delete" ? (
                          <span className="mt-1 line-clamp-3 break-words whitespace-pre-wrap">
                            {operation.text}
                          </span>
                        ) : null}
                      </button>
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        aria-label={gt`Undo`}
                        disabled={!count || locked || !!field}
                        onClick={() =>
                          dispatch(
                            insert
                              ? { type: "undoInsert", key: insert.key }
                              : { type: "undoRow", uuid: id, pairUuid: row?.pairUuid ?? null },
                          )
                        }
                      >
                        <Undo2Icon />
                      </Button>
                    </div>
                  );
                })}
                {errorRows.length ? (
                  <div className="border-t p-2">
                    <Button
                      variant="ghost"
                      size="xs"
                      disabled={locked || !!field}
                      onClick={() => deleteRows(errorRows.map((row) => row.uuid))}
                    >
                      <Trash2Icon />
                      {gt`Errors`} · {errorRows.length}
                    </Button>
                  </div>
                ) : null}
                <div className="border-t px-3 py-2 text-xs text-muted-foreground">
                  {gt`History`} ·{" "}
                  {Math.ceil(
                    (loaded?.copies ?? []).reduce((sum, copy) => sum + copy.sizeBytes, 0) / 1024,
                  )}{" "}
                  KB
                </div>
                {loaded?.copies.map((copy) => (
                  <div
                    key={copy.id}
                    className="flex items-center justify-between gap-2 border-t px-3 py-2 text-xs"
                  >
                    <div>
                      {new Date(copy.createdAt).toLocaleString()}
                      <div className="text-muted-foreground">
                        {Math.ceil(copy.sizeBytes / 1024)} KB
                      </div>
                    </div>
                    <Button
                      variant="outline"
                      size="xs"
                      disabled={locked || !!field || !!count}
                      onClick={() => void restoreCopy(copy)}
                    >
                      <ArchiveRestoreIcon />
                      {gt`Put back`}
                    </Button>
                  </div>
                ))}
              </div>
            ) : null}
            {panel === "history" ? (
              <>
                <div className="flex flex-col gap-1 border-b p-2">
                  <InputGroup>
                    <InputGroupAddon>
                      <SearchIcon />
                    </InputGroupAddon>
                    <InputGroupInput
                      autoFocus={searchOpen}
                      size="sm"
                      type="search"
                      aria-label={gt`Search`}
                      placeholder={gt`Search`}
                      value={query}
                      onChange={(event) => setQuery(event.target.value)}
                    />
                  </InputGroup>
                  <div className="flex flex-wrap gap-1">
                    {FILTERS.map((kind) => (
                      <Button
                        key={kind}
                        size="xs"
                        variant={filter === kind ? "secondary" : "ghost"}
                        aria-pressed={filter === kind}
                        onClick={() => setFilter(kind)}
                      >
                        {kind === "all"
                          ? gt`All`
                          : kind === "messages"
                            ? gt`Messages`
                            : kind === "tools"
                              ? gt`Tools`
                              : gt`Errors`}
                      </Button>
                    ))}
                  </div>
                  {loaded?.unparseableLines ? (
                    <span
                      role="alert"
                      className="text-xs"
                    >{gt`${{ count: loaded.unparseableLines }} unreadable lines`}</span>
                  ) : null}
                  {loaded?.nextBefore != null ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={loadingMore || working}
                      onClick={loadEarlier}
                    >{gt`Load earlier`}</Button>
                  ) : null}
                </div>
                <div className="relative min-h-0 flex-1">
                  {history.length ? (
                    <LegendList<SessionEditorRow>
                      ref={listRef}
                      className="h-full overflow-x-hidden"
                      data={history}
                      keyExtractor={(row) => row.uuid}
                      estimatedItemSize={72}
                      initialScrollAtEnd
                      maintainVisibleContentPosition
                      recycleItems={false}
                      onStartReached={loadEarlier}
                      renderItem={({ item }) =>
                        item.messageId ? (
                          <button
                            type="button"
                            className="line-clamp-3 w-full border-b px-3 py-2 text-left text-xs break-words hover:bg-accent"
                            onClick={() => {
                              setPanel(null);
                              focusRow(item.uuid);
                            }}
                          >
                            {item.text}
                          </button>
                        ) : (
                          <div className="border-b p-2">{renderEntry(item)}</div>
                        )
                      }
                    />
                  ) : (
                    <div className="p-3 text-xs text-muted-foreground">{gt`No results`}</div>
                  )}
                </div>
              </>
            ) : null}
          </aside>
        ) : null}
      </div>
    </div>
  );
}
