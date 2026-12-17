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
  ArrowUpRightIcon,
  ArrowDownLeftIcon,
  BookOpenIcon,
  MessagesSquareIcon,
  PencilIcon,
  SearchIcon,
  Trash2Icon,
  Undo2Icon,
  XIcon,
} from "lucide-react";
import { useNavigate } from "@tanstack/react-router";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { MessagesTimelineRow } from "../chat/MessagesTimeline.logic";
import { openThreadFindOnQuery } from "../chat/threadFindStore";
import { sessionEditorModeKey, useSessionEditorMode } from "../../state/sessionEditorMode";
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
import { useStableCallback } from "../../hooks/useStableCallback";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Spinner } from "../ui/spinner";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { buildThreadRouteParams } from "../../threadRoutes";
import { FileEffects, type FileSelection } from "./FileEffects";
import { MemoryTab } from "./MemoryTab";
import { MessagesTab } from "./MessagesTab";
import { PendingApplyBar } from "./PendingApplyBar";
import type { ApplyMode, PendingApplyRefusal } from "./pendingApplyBar.logic";
import { createFieldDraft, EditorRow, TextField } from "./SessionEditorRow";
import {
  changeCount,
  goingUuids,
  guardedOperations,
  recoverBatch,
  type PendingInsert,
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

type Panel = "search" | "memory" | "messages" | "changes" | "history" | null;

type Field = {
  readonly detached: boolean;
  readonly insertKey?: string;
  readonly kind: "edit" | "insert";
  readonly uuid: string;
  readonly draft: ReturnType<typeof createFieldDraft>;
  readonly loading: boolean;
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
    panel: Panel;
    waiting: Waiting | null;
    ownArm: string | null;
  }
>();

const FILTERS: ReadonlyArray<KindFilter> = ["all", "messages", "tools", "errors"];

type TimelineSource = MessagesTimelineRow | { kind: "message"; message: { id: string } };
const SessionRows = createContext<((row: TimelineSource, children: ReactNode) => ReactNode) | null>(
  null,
);
export function SessionTimelineRow({
  row,
  children,
}: {
  row: TimelineSource;
  children: ReactNode;
}) {
  const render = use(SessionRows);
  return render ? render(row, children) : children;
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
  const submitting = useRef(false);
  const fileSelection = useRef<FileSelection>(null);
  const [route, setRoute] = useState<"in_place" | "fallback" | null>(saved?.route ?? null);
  const request = useRef<AbortController | null>(null);
  const pendingRequest = useRef(0);
  const ownArm = useRef<string | null>(saved?.ownArm ?? null);
  const fieldRequest = useRef(0);
  const editorRoot = useRef<HTMLDivElement>(null);
  const [waiting, setWaiting] = useState<Waiting | null>(saved?.waiting ?? null);
  const [panel, setPanel] = useState<Panel>(saved?.panel ?? null);
  const [memoryOpened, setMemoryOpened] = useState(saved?.panel === "memory");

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
  const focusedGroup = useRef<readonly string[]>([]);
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
        panel,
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

  // A refresh started before an edit must never replace that draft's revision or fingerprints.
  const stillEditing = useStableCallback(
    (original: Field | null, staged: typeof changes) => field === original && changes === staged,
  );
  const all = oldestFirst(loaded?.rows ?? []);
  const searching = panel === "search" || panel === "messages";
  const rows = panel === "search" ? all.filter((row) => matchesFilter(row, filter, query)) : all;
  const going = goingUuids(all, changes);
  const unread = unreadUuids(all);
  const count = changeCount(changes);
  const rowByUuid = new Map(all.map((row) => [row.uuid, row] as const));

  const byItem = new Map(
    all.flatMap((row, index) => (row.itemId ? [[row.itemId, index] as const] : [])),
  );
  const byMessage = new Map(
    all.flatMap((row) => (row.messageId ? [[row.messageId, row] as const] : [])),
  );
  const locked = working || waiting?.state === "armed" || waiting?.state === "firing";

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
      setPanel("search");
      const index = rows.findIndex((item) => item.uuid === uuid);
      if (index >= 0) void listRef.current?.scrollToIndex({ index, animated: false });
    }
    focusedRef.current = uuid;
    setFocusedUuid(uuid);
  };

  const startEdit = async (row: SessionEditorRow, detached?: boolean) => {
    if (
      locked ||
      field ||
      going.has(row.uuid) ||
      row.editable === false ||
      (row.editable !== true && (row.kind === "reasoning" || row.kind.startsWith("tool")))
    )
      return;
    const mine = ++fieldRequest.current;
    const draft = changes.edits.get(row.uuid);
    const value = {
      kind: "edit" as const,
      detached: detached ?? !row.messageId,
      uuid: row.uuid,
    };
    const role = row.kind === "user" ? "user" : "assistant";
    setField({
      ...value,
      draft: createFieldDraft(draft ?? row.text, role),
      original: row.text,
      loading: row.textTruncated,
    });
    if (!row.textTruncated) return;
    const full = await readEntry({ environmentId, input: { threadId, uuid: row.uuid } });
    if (mine !== fieldRequest.current) return;
    if (full._tag === "Success")
      setField({
        ...value,
        draft: createFieldDraft(draft ?? full.value.text, role),
        original: full.value.text,
        loading: false,
      });
    else {
      setField(null);
      setError(describeFailure(full));
    }
  };
  const load = async (before?: number, applied = false, lookup?: string) => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    const readPage = (cursor?: number) =>
      read(
        {
          environmentId,
          input: cursor === undefined ? { threadId } : { threadId, before: cursor },
        },
        { signal },
      );
    const result = await readPage(before);
    if (signal.aborted) return;
    setLoadingMore(false);
    if (!applied && before === undefined && !stillEditing(field, changes)) return;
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
        const pages = [incoming.rows];
        while (ids.size && incoming.nextBefore !== null) {
          const next = await readPage(incoming.nextBefore);
          if (signal.aborted || !stillEditing(field, changes)) return;
          if (next._tag !== "Success") return setError(describeFailure(next));
          if (
            next.value.revision !== incoming.revision ||
            (next.value.nextBefore ?? -1) >= incoming.nextBefore
          )
            break;
          verified(next.value.rows);
          pages.push(next.value.rows);
          incoming = next.value;
        }
        if (ids.size) return setError({ reason: "conflict", detail: gt`Changed meanwhile` });
        if (pages.length > 1) incoming = { ...incoming, rows: pages.flat() };
      }
    }
    const mode = useSessionEditorMode.getState();
    const requested =
      lookup ??
      (!applied &&
      before === undefined &&
      mode.activeKey === sessionEditorModeKey(environmentId, threadId)
        ? mode.editMessageId
        : null);
    let target: SessionEditorRow | undefined;
    if (requested && !field && !locked) {
      const pages = [incoming.rows];
      target = incoming.rows.find((row) => row.messageId === requested);
      while (!target && incoming.nextBefore !== null) {
        const next = await readPage(incoming.nextBefore);
        if (signal.aborted || !stillEditing(field, changes)) return;
        if (next._tag !== "Success") return setError(describeFailure(next));
        if (
          next.value.revision !== incoming.revision ||
          (next.value.nextBefore ?? -1) >= incoming.nextBefore
        )
          return setError({ reason: "conflict", detail: gt`Changed meanwhile` });
        pages.push(next.value.rows);
        incoming = next.value;
        target = incoming.rows.find((row) => row.messageId === requested);
      }
      if (pages.length > 1) incoming = { ...incoming, rows: pages.flat() };
      if (!lookup && useSessionEditorMode.getState() === mode)
        useSessionEditorMode.setState({ editMessageId: null });
      if (!target) return setError({ reason: "unknown-entry", detail: gt`No results` });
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
    if (target) void startEdit(target, true);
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

  const reviseInsert = (insert: PendingInsert) => {
    if (locked || field) return;
    setField({
      kind: "insert",
      uuid: insert.afterUuid,
      insertKey: insert.key,
      detached: true,
      draft: createFieldDraft(insert.text, insert.role),
      loading: false,
      original: insert.text,
    });
  };
  const cancelField = () => {
    fieldRequest.current++;
    setField(null);
    if (field && !field.detached) focusRow(field.uuid);
  };
  const pick = (uuid: string, shift: boolean, group?: readonly string[]) => {
    const members = group ?? [uuid];
    const anchor = anchorRef.current;
    setPicked((current) => {
      const next = new Set(current);
      if (shift && anchor !== null) {
        for (const id of uuidsBetween(all, anchor, uuid)) next.add(id);
        for (const id of members) next.add(id);
      } else {
        const remove = members.every((id) => next.has(id));
        for (const id of members) {
          if (remove) next.delete(id);
          else next.add(id);
        }
      }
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
    setPanel(null);
    if (field) cancelField();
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
  const armChanges = async (mode: ApplyMode, batch = operations) => {
    if (!loaded || !batch.length || locked || missingTarget) return;
    pendingRequest.current++;
    setWorking(true);
    setArmRefusal(null);
    const result = await arm({
      environmentId,
      input: {
        threadId,
        mode,
        revision: loaded.revision,
        operations: batch,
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
        operationCount: batch.length,
        operations: batch,
      });
      return setError({ reason: "failed", detail: refusedReason });
    }
    if (fired) return afterApply();
    if (field && batch[0]?._tag === "edit") {
      dispatch({ type: "edit", uuid: field.uuid, text: batch[0].text, original: field.original });
      cancelField();
    }
    ownArm.current = armId;
    setWaiting({
      armId,
      mode,
      state: "armed",
      reason: null,
      operationCount: batch.length,
      operations: batch,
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
  const applyChanges = async (batch = operations) => {
    if (!loaded || !batch.length || locked || missingTarget || submitting.current) return;
    const restoreFiles = fileSelection.current?.choices;
    if (restoreFiles?.length && (waiting || field || (props.running ?? turnRunning))) return;
    submitting.current = true;
    const submit = async () => {
      if (field && (props.running ?? turnRunning)) return await armChanges("after_turn", batch);
      if (waiting?.state === "refused") return await armChanges("now", batch);
      pendingRequest.current++;
      setWorking(true);
      setError(null);
      const result = await apply({
        environmentId,
        input: {
          threadId,
          revision: loaded.revision,
          operations: batch,
          ...(restoreFiles?.length ? { restoreFiles } : {}),
        },
      });
      if (result._tag !== "Success") return setError(describeFailure(result));
      await afterApply();
    };
    await submit().finally(() => {
      submitting.current = false;
      setWorking(false);
    });
  };
  const commitField = (role: "user" | "assistant", text: string) => {
    if (!field || field.loading || locked) return;
    if (field.kind === "edit") {
      const edit = {
        type: "edit" as const,
        uuid: field.uuid,
        text,
        original: field.original,
      };
      // An existing batch stays under review. A standalone Save owns just this field.
      if (!count && !waiting) {
        if (text === field.original) return cancelField();
        const batch = guardedOperations(editorReducer(state, edit).current, rowByUuid);
        void applyChanges(batch);
        return;
      }
      dispatch(edit);
    } else {
      if (!text.trim()) return;
      dispatch(
        field.insertKey
          ? { type: "reviseInsert", key: field.insertKey, role, text }
          : { type: "insert", afterUuid: field.uuid, role, text },
      );
    }
    cancelField();
  };

  const restoreCopy = async (copy: SessionEditorCopy) => {
    if (locked || field || count || waiting || !loaded || (props.running ?? turnRunning)) return;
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
      target.closest("textarea, input, button, a, summary, [role=checkbox], [contenteditable=true]")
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
      if (canEdit(current)) void startEdit(current);
    } else if ((event.key === "Delete" || event.key === "Backspace") && current) {
      event.preventDefault();
      deleteRows(
        picked.size > 0
          ? [...picked]
          : focusedGroup.current.includes(current.uuid)
            ? focusedGroup.current
            : [current.uuid],
      );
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

  const renderEntry = (row: SessionEditorRow, children?: ReactNode, group?: readonly string[]) => {
    const members = group ?? [row.uuid];
    return (
      <EditorRow
        row={row}
        locked={locked || (field !== null && (field.detached || field.uuid !== row.uuid))}
        focused={focusedUuid === row.uuid || (focusedUuid === null && row === all.at(-1))}
        picked={members.every((id) => picked.has(id))}
        going={members.every((id) => going.has(id))}
        groupSize={members.length}
        notRead={unread.has(row.uuid)}
        editedText={changes.edits.get(row.uuid)}
        inserts={changes.inserts.filter((insert) => insert.afterUuid === row.uuid)}
        field={field?.uuid === row.uuid && !field.detached ? field : null}
        onFocusRow={() => {
          focusedRef.current = row.uuid;
          focusedGroup.current = members;
          setFocusedUuid(row.uuid);
        }}
        onPick={(shift) => pick(row.uuid, shift, members)}
        onEdit={() => void startEdit(row)}
        onDelete={() => deleteRows(members)}
        onInsert={() =>
          setField({
            kind: "insert",
            detached: !row.messageId,
            uuid: row.uuid,
            draft: createFieldDraft("", "user"),
            loading: false,
            original: null,
          })
        }
        onGoBackHere={() =>
          dispatch({ type: "rewind", anchor: row.uuid, uuids: uuidsAfter(all, row.uuid) })
        }
        onUndo={() =>
          members.length > 1
            ? deleteRows(members)
            : dispatch({ type: "undoRow", uuid: row.uuid, pairUuid: row.pairUuid })
        }
        onEditInsert={reviseInsert}
        onUndoInsert={(key) => dispatch({ type: "undoInsert", key })}
        onFieldCommit={commitField}
        onFieldCancel={cancelField}
      >
        {children}
      </EditorRow>
    );
  };
  const renderTimelineRow = (source: TimelineSource, children: ReactNode) => {
    if (source.kind === "message") {
      if (
        "projectedItem" in source &&
        source.projectedItem &&
        source.projectedItem.visibility !== "local"
      )
        return children;
      const row = byMessage.get(source.message.id);
      if (row) return renderEntry(row, children);
    } else {
      const items =
        source.foldedItems ??
        (source.kind === "event"
          ? (source.subagents ?? [source.projectedItem])
          : source.kind === "work" && !source.isExpandedToolGroup
            ? source.groupedEntries.flatMap((entry) =>
                entry.projectedItem ? [entry.projectedItem] : [],
              )
            : []);
      if (
        items.some(
          (item) =>
            item.visibility !== "local" ||
            item.sourceThreadId !== threadId ||
            item.item.status === "pending" ||
            item.item.status === "running" ||
            item.item.status === "waiting",
        )
      )
        return children;
      const indices = new Set<number>();
      let missing = false;
      for (const item of items) {
        const index = byItem.get(item.sourceItemId);
        if (index === undefined) {
          missing = true;
          break;
        }
        indices.add(index);
        const end = item.item.deferredWork?.lastOrdinal;
        if (end === undefined) continue;
        for (let i = index + 1; i < all.length; i++) {
          const ordinal = all[i]!.itemOrdinal;
          if (ordinal === undefined) continue;
          if (ordinal > end) break;
          indices.add(i);
        }
      }
      if (!items.length) {
        if (
          source.kind !== "proposed-plan" &&
          source.kind !== "sent-message" &&
          source.kind !== "html-render" &&
          source.kind !== "context-compaction"
        )
          return children;
        const index = byItem.get(source.id);
        if (index === undefined) missing = true;
        else indices.add(index);
      }
      if (!missing && indices.size) {
        const members = [...indices].sort((a, b) => a - b).map((i) => all[i]!);
        return renderEntry(
          members.at(-1)!,
          children,
          members.map((row) => row.uuid),
        );
      }
    }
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

  const pendingCount = count || waiting?.operationCount || (working && field ? 1 : 0);
  const reviewing = panel === "changes" && pendingCount > 0;
  const hasCopies = !!loaded?.copies.length;
  const expanded =
    !!field?.detached ||
    searching ||
    panel === "memory" ||
    reviewing ||
    (panel === "history" && hasCopies);
  const canEdit = (row: SessionEditorRow) =>
    !locked &&
    !field &&
    !going.has(row.uuid) &&
    row.editable !== false &&
    (row.editable === true ||
      row.kind === "user" ||
      row.kind === "assistant" ||
      row.kind === "compaction");
  const compactResults = panel === "search" && rows.length < 4;
  const selectedIndex =
    panel === "search" && focusedUuid ? rows.findIndex((row) => row.uuid === focusedUuid) : -1;
  const renderResult = (item: SessionEditorRow) => (
    <SearchResult
      key={item.uuid}
      item={item}
      canEdit={canEdit(item)}
      editedText={changes.edits.get(item.uuid)}
      onEdit={() => void startEdit(item, true)}
      onFocus={() => {
        setPanel(null);
        focusRow(item.uuid);
      }}
    >
      {!item.messageId ? renderEntry(item) : null}
    </SearchResult>
  );
  return (
    <div
      ref={editorRoot}
      className="@container/editor relative flex min-h-0 min-w-0 flex-1 flex-col"
      data-testid={enabled ? "session-editor" : undefined}
      onKeyDown={enabled ? onKeyDown : undefined}
    >
      {enabled ? (
        <>
          <div className="flex shrink-0 items-center gap-1 border-b px-2 py-1.5">
            <div className="min-w-0 flex-1">
              <InputGroup>
                <InputGroupAddon>
                  <SearchIcon />
                </InputGroupAddon>
                <InputGroupInput
                  size="sm"
                  type="search"
                  aria-label={gt`Search`}
                  placeholder={gt`Search`}
                  disabled={field?.detached}
                  value={panel === "search" ? query : ""}
                  onFocus={() => setPanel("search")}
                  onClick={() => setPanel("search")}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      event.preventDefault();
                      event.stopPropagation();
                      setPanel(null);
                      event.currentTarget.blur();
                    }
                  }}
                  onChange={(event) => {
                    setQuery(event.target.value);
                    setPanel("search");
                  }}
                />
              </InputGroup>
            </div>
            {!loaded && !error ? <Spinner /> : null}
            {field && !field.detached ? (
              <Button
                size="xs"
                variant="secondary"
                onClick={() => setField({ ...field, detached: true })}
                disabled={field.loading}
              >
                <PencilIcon />
                {gt`Draft`}
              </Button>
            ) : null}
            <Button
              size="compact"
              variant={panel === "memory" ? "secondary" : "ghost"}
              aria-label={gt`Memory`}
              aria-expanded={panel === "memory"}
              disabled={field?.detached}
              onClick={() => {
                setMemoryOpened(true);
                setPanel(panel === "memory" ? null : "memory");
              }}
            >
              <BookOpenIcon />
              <span className="hidden @xs/editor:inline">{gt`Memory`}</span>
            </Button>
            {hasCopies ? (
              <SharedTooltipTrigger
                label={gt`History`}
                render={
                  <Button
                    size="icon-xs"
                    variant={panel === "history" ? "secondary" : "ghost"}
                    disabled={field?.detached}
                    aria-label={gt`History`}
                    aria-expanded={panel === "history"}
                    onClick={() => setPanel(panel === "history" ? null : "history")}
                  />
                }
              >
                <ArchiveRestoreIcon />
              </SharedTooltipTrigger>
            ) : null}
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={expanded && !field?.detached ? gt`Close panel` : gt`Close`}
              onClick={() => {
                if (expanded && !field?.detached) setPanel(null);
                else useSessionEditorMode.getState().exit();
              }}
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
                pendingCount={pendingCount}
                reviewing={reviewing}
                {...(pendingCount && !field
                  ? { onReview: () => setPanel(reviewing ? null : "changes") }
                  : {})}
                canCancelRefusal={waiting?.state === "refused"}
                turnRunning={props.running ?? turnRunning}
                armed={armed}
                applying={working || waiting?.state === "firing"}
                refusal={refusal}
                route={
                  portable || (field && rowByUuid.get(field.uuid)?.portable)
                    ? "fallback"
                    : "in_place"
                }
                disabled={!!field || !count || missingTarget}
                onApply={() => void applyChanges()}
                onArm={(mode) => void armChanges(mode)}
                onCancel={() => void cancelArmed()}
              />
            </div>
          ) : null}
        </>
      ) : null}
      {expanded || memoryOpened ? (
        <div
          hidden={!enabled || !expanded}
          data-testid="editor-tools"
          style={{ maxHeight: `min(42%, max(8rem, 100% - ${props.composerInset ?? 0}px - 9rem))` }}
          className="scrollbar-gutter-both flex min-h-0 shrink-0 flex-col overflow-y-auto border-b bg-background [&[hidden]]:hidden"
        >
          {memoryOpened ? (
            <div hidden={panel !== "memory" || !!field?.detached} className="h-72 min-h-0">
              <MemoryTab
                environmentId={environmentId}
                threadId={threadId}
                active={panel === "memory"}
                onClose={() => setPanel(null)}
              />
            </div>
          ) : null}
          {field?.detached ? (
            <div className="mx-auto w-full max-w-(--chat-content-max-width) p-2">
              <TextField
                key={field.loading ? "loading" : "ready"}
                draft={field.draft}
                withRole={field.kind === "insert"}
                loading={field.loading}
                locked={locked}
                onCommit={commitField}
                onCancel={cancelField}
              />
            </div>
          ) : reviewing ? (
            <div data-testid="editor-review" className="min-h-0 overflow-y-auto">
              <div className="flex items-center justify-between gap-1 px-3 py-1 text-xs text-muted-foreground">
                <span>{gt`Pending changes`}</span>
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
              {enabled && !waiting && !(props.running ?? turnRunning) && !field && count > 0 ? (
                <FileEffects
                  ref={fileSelection}
                  key={JSON.stringify([
                    key,
                    loaded?.revision,
                    operations.map((op) => (op._tag === "delete" ? op.uuid : null)),
                  ])}
                  environmentId={environmentId}
                  threadId={threadId}
                  disabled={locked}
                  rows={operations.flatMap((op) => {
                    const row = op._tag === "delete" ? rowByUuid.get(op.uuid) : undefined;
                    return row?.writes ? [row] : [];
                  })}
                />
              ) : null}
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
                      disabled={!row}
                      onClick={() => {
                        if (row?.messageId) setPanel(null);
                        else {
                          setQuery("");
                          setFilter("all");
                        }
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
                      {operation._tag !== "insert" && row?.delivery ? (
                        <span
                          className="ml-2 inline-flex max-w-full flex-wrap items-center gap-1 align-middle text-muted-foreground"
                          data-testid="review-delivery"
                        >
                          {row.delivery.direction === "sent" ? (
                            <>
                              <ArrowUpRightIcon className="size-3.5" />
                              {gt`Sent`}
                            </>
                          ) : (
                            <>
                              <ArrowDownLeftIcon className="size-3.5" />
                              {gt`Received`}
                            </>
                          )}
                          {row.delivery.title ? (
                            <span className="wrap-anywhere">{row.delivery.title}</span>
                          ) : null}
                          <time dateTime={row.delivery.at}>
                            {new Date(row.delivery.at).toLocaleString()}
                          </time>
                        </span>
                      ) : null}
                      {unread.has(id) ? (
                        <span className="ml-2 text-muted-foreground">{gt`Not read`}</span>
                      ) : null}
                      {operation._tag !== "insert" ? (
                        <span className="mt-1 line-clamp-3 break-words whitespace-pre-wrap text-muted-foreground line-through">
                          {row?.text}
                          {row?.textTruncated ? "…" : ""}
                        </span>
                      ) : null}
                      {operation._tag !== "delete" ? (
                        <span className="mt-1 line-clamp-3 break-words whitespace-pre-wrap">
                          {operation.text}
                        </span>
                      ) : null}
                    </button>
                    {operation._tag === "edit" && row && canEdit(row) ? (
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label={gt`Edit`}
                        onClick={() => void startEdit(row, true)}
                      >
                        <PencilIcon />
                      </Button>
                    ) : insert && !field && !locked ? (
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label={gt`Edit`}
                        onClick={() => reviseInsert(insert)}
                      >
                        <PencilIcon />
                      </Button>
                    ) : null}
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
            </div>
          ) : panel === "history" ? (
            <div className="min-h-0 overflow-y-auto">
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
                    disabled={
                      locked || !!field || !!count || !!waiting || (props.running ?? turnRunning)
                    }
                    onClick={() => void restoreCopy(copy)}
                  >
                    <ArchiveRestoreIcon />
                    {gt`Put back`}
                  </Button>
                </div>
              ))}
            </div>
          ) : searching ? (
            <div
              className={compactResults ? "flex min-h-0 flex-col" : "flex h-72 min-h-0 flex-col"}
            >
              <div className="flex flex-wrap items-center gap-1 border-b px-2 py-1">
                {FILTERS.map((kind) => (
                  <Button
                    key={kind}
                    size="xs"
                    variant={panel === "search" && filter === kind ? "secondary" : "ghost"}
                    aria-pressed={panel === "search" && filter === kind}
                    onClick={() => {
                      setPanel("search");
                      setFilter(kind);
                    }}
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
                <Button
                  size="xs"
                  variant={panel === "messages" ? "secondary" : "ghost"}
                  aria-pressed={panel === "messages"}
                  onClick={() => setPanel("messages")}
                >
                  <MessagesSquareIcon />
                  {gt`Threads`}
                </Button>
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
                  >
                    {loadingMore ? <Spinner /> : null}
                    {gt`Load earlier`}
                  </Button>
                ) : null}
                {panel === "search" && filter === "errors" && rows.length ? (
                  <Button
                    variant="ghost"
                    size="xs"
                    disabled={locked || !!field}
                    onClick={() => deleteRows(rows.map((row) => row.uuid))}
                  >
                    <Trash2Icon />
                    {gt`Errors`} · {rows.length}
                  </Button>
                ) : null}
              </div>
              {panel === "messages" ? (
                <MessagesTab
                  environmentId={environmentId}
                  threadId={threadId}
                  onShowInLog={showInLog}
                  editFor={(message) => {
                    if (locked || field) return undefined;
                    if (message.direction === "sent") {
                      if (
                        !message.otherThreadTitle ||
                        message.linkedEnvironmentId ||
                        message.hostThreadId !== message.otherThreadId
                      )
                        return undefined;
                      return () => {
                        useSessionEditorMode.setState({
                          activeKey: sessionEditorModeKey(environmentId, message.hostThreadId),
                          editMessageId: message.messageId,
                        });
                        openThread(message);
                      };
                    }
                    if (message.hostThreadId !== threadId) return undefined;
                    const row = byMessage.get(message.messageId);
                    if (!row) return () => void load(undefined, false, message.messageId);
                    return canEdit(row) ? () => void startEdit(row, true) : undefined;
                  }}
                  onOpenThread={(message) => openThread(message, message.direction === "sent")}
                />
              ) : (
                <div
                  className={compactResults ? "min-h-0 overflow-y-auto" : "relative min-h-0 flex-1"}
                >
                  {rows.length ? (
                    compactResults ? (
                      rows.map(renderResult)
                    ) : (
                      <LegendList<SessionEditorRow>
                        ref={listRef}
                        className="h-full overflow-x-hidden"
                        data={rows}
                        keyExtractor={(row) => row.uuid}
                        estimatedItemSize={72}
                        initialScrollAtEnd={selectedIndex < 0}
                        initialScrollIndex={Math.max(selectedIndex, 0)}
                        maintainVisibleContentPosition
                        recycleItems={false}
                        renderItem={({ item }) => renderResult(item)}
                      />
                    )
                  ) : loaded ? (
                    <div className="p-3 text-xs text-muted-foreground">{gt`No results`}</div>
                  ) : null}
                </div>
              )}
            </div>
          ) : null}
        </div>
      ) : null}
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        <SessionRows value={enabled ? renderTimelineRow : null}>{props.children}</SessionRows>
      </div>
    </div>
  );
}

function SearchResult({
  item,
  canEdit,
  editedText,
  onEdit,
  onFocus,
  children,
}: {
  item: SessionEditorRow;
  canEdit: boolean;
  editedText: string | undefined;
  onEdit: () => void;
  onFocus: () => void;
  children: ReactNode;
}) {
  const gt = useGT();
  if (!item.messageId) return <div className="border-b p-2">{children}</div>;
  return (
    <div className="flex items-center gap-2 border-b px-3 py-2">
      <button
        type="button"
        className="line-clamp-3 min-w-0 flex-1 text-left text-xs wrap-anywhere hover:underline"
        onClick={onFocus}
      >
        {editedText ?? item.text}
      </button>
      {canEdit ? (
        <Button variant="ghost" size="icon-xs" aria-label={gt`Edit`} onClick={onEdit}>
          <PencilIcon />
        </Button>
      ) : null}
    </div>
  );
}
