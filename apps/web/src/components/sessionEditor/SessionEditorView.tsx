import type {
  EnvironmentId,
  SessionEditorCopy,
  SessionEditorError,
  SessionEditorRow,
  ThreadId,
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
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ThreadId as ThreadIdSchema } from "@t3tools/contracts";
import { useEffect, useEffectEvent, useReducer, useRef, useState } from "react";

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
import { changeCount, goingUuids, toOperations } from "./sessionEditorChanges";
import {
  editorReducer,
  matchesFilter,
  NO_EDITOR_CHANGES,
  oldestFirst,
  unreadUuids,
  uuidsAfter,
  uuidsBetween,
  type KindFilter,
} from "./sessionEditorModel";

interface Loaded {
  readonly revision: string;
  /** Newest first, as the server pages them. */
  readonly rows: ReadonlyArray<SessionEditorRow>;
  readonly nextBefore: number | null;
  readonly copies: ReadonlyArray<SessionEditorCopy>;
}

type Field = {
  readonly kind: "edit" | "insert";
  readonly uuid: string;
  readonly text: string;
  readonly loading: boolean;
};

const FILTERS: ReadonlyArray<KindFilter> = ["all", "messages", "tools", "errors"];

export function SessionEditorView(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const { environmentId, threadId } = props;
  const gt = useGT();
  const read = useAtomCommand(sessionEditorRead, { reportFailure: false });
  const readEntry = useAtomCommand(sessionEditorReadEntry, { reportFailure: false });
  const apply = useAtomCommand(sessionEditorApply, { reportFailure: false });
  const putBack = useAtomCommand(sessionEditorPutBack, { reportFailure: false });
  const arm = useAtomCommand(sessionEditorArmApply, { reportFailure: false });
  const disarm = useAtomCommand(sessionEditorDisarmApply, { reportFailure: false });
  const getPending = useAtomCommand(sessionEditorGetPendingApply, { reportFailure: false });
  const navigate = useNavigate();

  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [error, setError] = useState<{ reason: string; detail: string } | null>(null);
  const [state, dispatch] = useReducer(editorReducer, NO_EDITOR_CHANGES);
  const [field, setField] = useState<Field | null>(null);
  const [working, setWorking] = useState(false);
  const [route, setRoute] = useState<"in_place" | "fallback">("in_place");
  const [turnRunning, setTurnRunning] = useState(false);
  const [armed, setArmed] = useState<ApplyMode | null>(null);
  const [armRefusal, setArmRefusal] = useState<PendingApplyRefusal | null>(null);
  const [panel, setPanel] = useState<"memory" | "messages" | null>(null);
  const [filter, setFilter] = useState<KindFilter>("all");
  const [query, setQuery] = useState("");
  const [focusedUuid, setFocusedUuid] = useState<string | null>(null);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const anchorRef = useRef<string | null>(null);
  // Set at once by arrow keys so a fast second key reads the row the first one moved to.
  const focusedRef = useRef<string | null>(null);
  const listRef = useRef<LegendListRef | null>(null);
  const loadingMore = useRef(false);
  const changes = state.current;

  const describeFailure = (result: Parameters<typeof squashAtomCommandFailure>[0]) => {
    const failure = squashAtomCommandFailure(result) as Partial<SessionEditorError>;
    return {
      reason: typeof failure.reason === "string" ? failure.reason : "failed",
      detail: typeof failure.detail === "string" ? failure.detail : gt`Something went wrong.`,
    };
  };

  const load = async (before?: number) => {
    const result = await read({
      environmentId,
      input: before === undefined ? { threadId } : { threadId, before },
    });
    loadingMore.current = false;
    if (result._tag !== "Success") return setError(describeFailure(result));
    setError(null);
    setLoaded((current) => ({
      revision:
        before === undefined ? result.value.revision : (current?.revision ?? result.value.revision),
      rows:
        before === undefined ? result.value.rows : [...(current?.rows ?? []), ...result.value.rows],
      nextBefore: result.value.nextBefore,
      copies: result.value.copies,
    }));
  };

  // The transcript is read from the host once when the editing mode starts: an external system.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads once per mount; leaving the mode unmounts the view
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- the read settles asynchronously
    void load();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- once per mount
  }, []);

  const all = oldestFirst(loaded?.rows ?? []);
  const rows = all.filter((row) => matchesFilter(row, filter, query));
  const going = goingUuids(all, changes);
  const unread = unreadUuids(all);
  const count = changeCount(changes);
  const rowByUuid = new Map(all.map((row) => [row.uuid, row] as const));

  const focusRow = (uuid: string) => {
    focusedRef.current = uuid;
    setFocusedUuid(uuid);
    const index = rows.findIndex((row) => row.uuid === uuid);
    if (index >= 0) void listRef.current?.scrollToIndex({ index, animated: false });
    requestAnimationFrame(() =>
      document.querySelector<HTMLElement>(`[data-row-uuid="${CSS.escape(uuid)}"]`)?.focus(),
    );
  };

  const startEdit = async (row: SessionEditorRow) => {
    const pending = changes.edits.get(row.uuid);
    if (pending !== undefined)
      return setField({ kind: "edit", uuid: row.uuid, text: pending, loading: false });
    if (!row.textTruncated)
      return setField({ kind: "edit", uuid: row.uuid, text: row.text, loading: false });
    // A long message opens its full text only now.
    setField({ kind: "edit", uuid: row.uuid, text: row.text, loading: true });
    const full = await readEntry({ environmentId, input: { threadId, uuid: row.uuid } });
    if (full._tag === "Success")
      setField({ kind: "edit", uuid: row.uuid, text: full.value.text, loading: false });
    else {
      setField(null);
      setError(describeFailure(full));
    }
  };

  const commitField = (role: "user" | "assistant", text: string) => {
    if (field === null) return;
    if (field.kind === "edit") {
      const row = rowByUuid.get(field.uuid);
      dispatch({
        type: "edit",
        uuid: field.uuid,
        text,
        original: row && !row.textTruncated ? row.text : null,
      });
    } else if (text.trim().length > 0) {
      dispatch({ type: "insert", afterUuid: field.uuid, role, text });
    }
    setField(null);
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

  const deleteRows = (uuids: ReadonlyArray<string>) => dispatch({ type: "delete", uuids });

  const afterApply = async () => {
    dispatch({ type: "clear" });
    setPicked(new Set());
    setLoaded(null);
    await load();
  };

  const onPoll = useEffectEvent(async () => {
    const result = await getPending({ environmentId, input: { threadId } });
    if (result._tag !== "Success") return;
    setRoute(result.value.route);
    setTurnRunning(result.value.turnRunning);
    const pending = result.value.pending;
    if (pending === null) {
      // The server wrote the armed changes: show the new conversation.
      if (armed !== null) {
        setArmed(null);
        await afterApply();
      }
      return;
    }
    if (pending.state === "armed") setArmed(pending.mode);
    if (pending.state === "refused") {
      setArmed(null);
      setArmRefusal({ kind: "failed" });
    }
  });

  // The server decides when an armed apply fires, so the view asks the host: an external system.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the host for the turn and the armed apply
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- the read settles asynchronously
    void onPoll();
    const timer = setInterval(() => void onPoll(), 2000);
    return () => clearInterval(timer);
  }, []);

  const armChanges = async (mode: ApplyMode) => {
    if (loaded === null || count === 0) return;
    setArmRefusal(null);
    const result = await arm({
      environmentId,
      input: { threadId, mode, revision: loaded.revision, operations: toOperations(changes) },
    });
    if (result._tag !== "Success") return setError(describeFailure(result));
    if (result.value.refusedReason !== null) return setArmRefusal({ kind: "failed" });
    if (result.value.fired) return await afterApply();
    setArmed(mode);
  };

  const cancelArmed = async () => {
    await disarm({ environmentId, input: { threadId } });
    setArmed(null);
  };

  const showInLog = (message: { readonly firstWords: string }) => {
    const target = all.find((row) => row.text.startsWith(message.firstWords));
    setPanel(null);
    if (target !== undefined) focusRow(target.uuid);
  };

  const openThread = (message: { readonly otherThreadId: string }) => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(
        scopeThreadRef(environmentId, ThreadIdSchema.make(message.otherThreadId)),
      ),
    });
  };

  const applyChanges = async () => {
    if (loaded === null || count === 0) return;
    setWorking(true);
    const result = await apply({
      environmentId,
      input: { threadId, revision: loaded.revision, operations: toOperations(changes) },
    });
    setWorking(false);
    if (result._tag !== "Success") return setError(describeFailure(result));
    await afterApply();
  };

  const restoreLastCopy = async () => {
    const copy = loaded?.copies[0];
    if (copy === undefined) return;
    setWorking(true);
    const result = await putBack({ environmentId, input: { threadId, copyId: copy.id } });
    setWorking(false);
    if (result._tag !== "Success") return setError(describeFailure(result));
    await afterApply();
  };

  const onKeyDown = (event: React.KeyboardEvent) => {
    const target = event.target as HTMLElement;
    if (target.closest("textarea, input")) return;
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
    if (loaded?.nextBefore == null || loadingMore.current) return;
    loadingMore.current = true;
    void load(loaded.nextBefore);
  };

  return (
    <div
      className="relative flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background"
      data-testid="session-editor"
      onKeyDown={onKeyDown}
    >
      <div className="flex flex-wrap items-center gap-2 border-b px-4 py-2">
        <InputGroup className="min-w-40 flex-1">
          <InputGroupAddon>
            <SearchIcon aria-hidden />
          </InputGroupAddon>
          <InputGroupInput
            size="sm"
            type="search"
            aria-label={gt`Search`}
            placeholder={gt`Search`}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </InputGroup>
        <div className="flex gap-1" role="group" aria-label={gt`Show`}>
          {FILTERS.map((kind) => (
            <Button
              key={kind}
              size="compact"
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
          <Button
            size="icon-xs"
            variant={panel === "memory" ? "secondary" : "ghost"}
            aria-pressed={panel === "memory"}
            aria-label={gt`Memory`}
            onClick={() => setPanel(panel === "memory" ? null : "memory")}
          >
            <BookOpenIcon aria-hidden />
          </Button>
          <Button
            size="icon-xs"
            variant={panel === "messages" ? "secondary" : "ghost"}
            aria-pressed={panel === "messages"}
            aria-label={gt`Messages`}
            onClick={() => setPanel(panel === "messages" ? null : "messages")}
          >
            <MessagesSquareIcon aria-hidden />
          </Button>
        </div>
      </div>

      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          role="listbox"
          aria-multiselectable
          className="relative flex min-h-0 flex-1 flex-col overflow-hidden"
        >
          {loaded === null && error === null ? (
            <div className="absolute inset-0 flex items-center justify-center">
              <Spinner />
            </div>
          ) : (
            <LegendList<SessionEditorRow>
              ref={listRef}
              className="h-full min-h-0 overflow-x-hidden overscroll-y-contain [overflow-anchor:none]"
              showsHorizontalScrollIndicator={false}
              data={rows}
              extraData={`${state.version}:${picked.size}:${focusedUuid}:${field?.kind}:${field?.uuid}:${field?.loading}`}
              keyExtractor={(row) => row.uuid}
              estimatedItemSize={72}
              initialScrollAtEnd
              maintainVisibleContentPosition
              recycleItems={false}
              onStartReached={loadEarlier}
              renderItem={({ item: row, index }) => (
                <EditorRow
                  row={row}
                  index={index}
                  focused={
                    focusedUuid === row.uuid || (focusedUuid === null && index === rows.length - 1)
                  }
                  picked={picked.has(row.uuid)}
                  going={going.has(row.uuid)}
                  notRead={unread.has(row.uuid)}
                  editedText={changes.edits.get(row.uuid)}
                  inserts={changes.inserts.filter((insert) => insert.afterUuid === row.uuid)}
                  field={
                    field !== null && field.uuid === row.uuid
                      ? { kind: field.kind, text: field.text, loading: field.loading }
                      : null
                  }
                  onFocusRow={() => {
                    focusedRef.current = row.uuid;
                    setFocusedUuid(row.uuid);
                  }}
                  onPick={(shift) => pick(row.uuid, shift)}
                  onEdit={() => void startEdit(row)}
                  onDelete={() => deleteRows([row.uuid])}
                  onInsert={() =>
                    setField({ kind: "insert", uuid: row.uuid, text: "", loading: false })
                  }
                  onGoBackHere={() => deleteRows(uuidsAfter(all, row.uuid))}
                  onUndo={() =>
                    dispatch({ type: "undoRow", uuid: row.uuid, pairUuid: row.pairUuid })
                  }
                  onUndoInsert={(key) => dispatch({ type: "undoInsert", key })}
                  onFieldCommit={commitField}
                  onFieldCancel={() => setField(null)}
                />
              )}
            />
          )}
        </div>

        {panel !== null ? (
          <div
            className="absolute inset-y-0 right-0 z-10 flex w-[min(24rem,100%)] flex-col border-l bg-background shadow-lg/10"
            data-testid="editor-side-panel"
          >
            {panel === "memory" ? (
              <MemoryTab environmentId={environmentId} threadId={threadId} />
            ) : (
              <MessagesTab
                environmentId={environmentId}
                threadId={threadId}
                onShowInLog={showInLog}
                onOpenThread={openThread}
              />
            )}
          </div>
        ) : null}
      </div>

      {error ? (
        <div
          role="alert"
          className="border-t bg-destructive/8 px-4 py-2 text-sm text-destructive-foreground"
        >
          {error.detail}
        </div>
      ) : null}

      {picked.size > 0 ? (
        <div className="flex items-center gap-2 border-t px-4 py-2" data-testid="picked-bar">
          <span className="text-sm tabular-nums">{gt`${{ count: picked.size }} picked`}</span>
          <div className="flex-1" />
          <Button variant="ghost" size="compact" onClick={() => setPicked(new Set())}>
            <XIcon aria-hidden />
            {gt`Cancel`}
          </Button>
          <Button
            variant="destructive-outline"
            size="compact"
            onClick={() => {
              deleteRows([...picked]);
              setPicked(new Set());
            }}
          >
            <Trash2Icon aria-hidden />
            {gt`Delete`}
          </Button>
        </div>
      ) : null}

      {count > 0 || refusal !== null || working ? (
        <div className="flex items-center gap-2 border-t px-4 py-2.5" data-testid="changes-bar">
          <div className="flex-1">
            <PendingApplyBar
              pendingCount={count}
              turnRunning={turnRunning}
              armed={armed}
              applying={working}
              refusal={refusal}
              route={route}
              onApply={() => void applyChanges()}
              onArm={(mode) => void armChanges(mode)}
              onCancel={() => void cancelArmed()}
            />
          </div>
          <Button
            variant="ghost"
            size="compact"
            disabled={count === 0}
            onClick={() => dispatch({ type: "undoAll" })}
          >
            <Undo2Icon aria-hidden />
            {gt`Undo all`}
          </Button>
        </div>
      ) : loaded?.copies[0] ? (
        <div className="flex items-center justify-end border-t px-4 py-2.5">
          <SharedTooltipTrigger
            render={
              <Button
                variant="outline"
                size="compact"
                disabled={working}
                onClick={() => void restoreLastCopy()}
              />
            }
            label={gt`${{ time: loaded.copies[0].createdAt }} · ${{ size: Math.round(loaded.copies[0].sizeBytes / 1024) }} KB`}
          >
            <ArchiveRestoreIcon aria-hidden />
            {gt`Put back`}
          </SharedTooltipTrigger>
        </div>
      ) : null}
    </div>
  );
}
