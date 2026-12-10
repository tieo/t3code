import type {
  EnvironmentId,
  SessionEditorCopy,
  SessionEditorError,
  SessionEditorRow,
  ThreadId,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useGT } from "gt-react";
import {
  ArchiveRestoreIcon,
  CheckIcon,
  PencilIcon,
  PencilLineIcon,
  PlusIcon,
  Trash2Icon,
  Undo2Icon,
  WrenchIcon,
  XIcon,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { cn } from "~/lib/utils";
import {
  sessionEditorApply,
  sessionEditorPutBack,
  sessionEditorRead,
  sessionEditorReadEntry,
} from "../../state/sessionEditor";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  changeCount,
  goingUuids,
  NO_CHANGES,
  toOperations,
  type PendingChanges,
} from "./sessionEditorChanges";

interface SessionEditorProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

interface Loaded {
  readonly revision: string;
  /** Newest first, as the server pages them. */
  readonly rows: ReadonlyArray<SessionEditorRow>;
  readonly nextBefore: number | null;
  readonly copies: ReadonlyArray<SessionEditorCopy>;
}

export function SessionEditorButton({ environmentId, threadId }: SessionEditorProps) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  return (
    <>
      <SharedTooltipTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={gt`Edit`}
            onClick={() => setOpen(true)}
          />
        }
        label={gt`Edit`}
      >
        <PencilLineIcon aria-hidden />
      </SharedTooltipTrigger>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogPopup className="h-[min(90dvh,56rem)] max-w-3xl" bottomStickOnMobile={false}>
          <SessionEditorBody environmentId={environmentId} threadId={threadId} open={open} />
        </DialogPopup>
      </Dialog>
    </>
  );
}

function SessionEditorBody({
  environmentId,
  threadId,
  open,
}: SessionEditorProps & { readonly open: boolean }) {
  const gt = useGT();
  const read = useAtomCommand(sessionEditorRead, { reportFailure: false });
  const readEntry = useAtomCommand(sessionEditorReadEntry, { reportFailure: false });
  const apply = useAtomCommand(sessionEditorApply, { reportFailure: false });
  const putBack = useAtomCommand(sessionEditorPutBack, { reportFailure: false });

  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [changes, setChanges] = useState<PendingChanges>(NO_CHANGES);
  const [editing, setEditing] = useState<{ uuid: string; text: string } | null>(null);
  const [inserting, setInserting] = useState<{ afterUuid: string; text: string } | null>(null);
  const [working, setWorking] = useState(false);

  const describeFailure = useCallback(
    (result: Parameters<typeof squashAtomCommandFailure>[0]) => {
      const failure = squashAtomCommandFailure(result) as Partial<SessionEditorError>;
      return typeof failure.detail === "string" ? failure.detail : gt`Something went wrong.`;
    },
    [gt],
  );

  const load = useCallback(
    async (before?: number) => {
      const result = await read({
        environmentId,
        input: before === undefined ? { threadId } : { threadId, before },
      });
      if (result._tag !== "Success") {
        setError(describeFailure(result));
        return;
      }
      setError(null);
      setLoaded((current) => ({
        revision:
          before === undefined
            ? result.value.revision
            : (current?.revision ?? result.value.revision),
        rows:
          before === undefined
            ? result.value.rows
            : [...(current?.rows ?? []), ...result.value.rows],
        nextBefore: result.value.nextBefore,
        copies: result.value.copies,
      }));
    },
    [read, environmentId, threadId, describeFailure],
  );

  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(() => {
    // Opening the editor reads the file from the host: an external system.
    if (open) void loadRef.current();
    else {
      setLoaded(null);
      setChanges(NO_CHANGES);
      setEditing(null);
      setInserting(null);
      setError(null);
    }
  }, [open]);

  const rows = loaded?.rows ?? [];
  const going = goingUuids(rows, changes);
  const count = changeCount(changes);

  const startEdit = async (row: SessionEditorRow) => {
    const pending = changes.edits.get(row.uuid);
    if (pending !== undefined) return setEditing({ uuid: row.uuid, text: pending });
    if (!row.textTruncated) return setEditing({ uuid: row.uuid, text: row.text });
    const full = await readEntry({ environmentId, input: { threadId, uuid: row.uuid } });
    if (full._tag === "Success") setEditing({ uuid: row.uuid, text: full.value.text });
    else setError(describeFailure(full));
  };

  const commitEdit = () => {
    if (editing === null) return;
    const row = rows.find((candidate) => candidate.uuid === editing.uuid);
    const next = new Map(changes.edits);
    // A text equal to the original is no change.
    if (row && !row.textTruncated && row.text === editing.text) next.delete(editing.uuid);
    else next.set(editing.uuid, editing.text);
    setChanges({ ...changes, edits: next });
    setEditing(null);
  };

  const toggleDelete = (uuid: string) => {
    const next = new Set(changes.deletes);
    if (next.has(uuid)) next.delete(uuid);
    else next.add(uuid);
    setChanges({ ...changes, deletes: next });
  };

  const undoRow = (row: SessionEditorRow) => {
    const edits = new Map(changes.edits);
    edits.delete(row.uuid);
    const deletes = new Set(changes.deletes);
    deletes.delete(row.uuid);
    if (row.pairUuid) deletes.delete(row.pairUuid);
    setChanges({ ...changes, edits, deletes });
  };

  const commitInsert = () => {
    if (inserting === null || inserting.text.trim().length === 0) return setInserting(null);
    setChanges({
      ...changes,
      inserts: [
        ...changes.inserts,
        {
          key: `insert-${changes.inserts.length}-${Date.now()}`,
          afterUuid: inserting.afterUuid,
          role: "user",
          text: inserting.text,
        },
      ],
    });
    setInserting(null);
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
    setChanges(NO_CHANGES);
    setLoaded(null);
    await load();
  };

  const restoreLastCopy = async () => {
    const copy = loaded?.copies[0];
    if (copy === undefined) return;
    setWorking(true);
    const result = await putBack({ environmentId, input: { threadId, copyId: copy.id } });
    setWorking(false);
    if (result._tag !== "Success") return setError(describeFailure(result));
    setChanges(NO_CHANGES);
    setLoaded(null);
    await load();
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="session-editor">
      <div className="border-b px-4 py-3">
        <DialogTitle>{gt`Edit`}</DialogTitle>
      </div>
      <div className="flex min-h-0 flex-1 flex-col-reverse gap-3 overflow-y-auto px-4 py-4">
        {rows.map((row) => {
          const isGoing = going.has(row.uuid);
          const editedText = changes.edits.get(row.uuid);
          const insertsAfter = changes.inserts.filter((insert) => insert.afterUuid === row.uuid);
          return (
            <div key={row.uuid} className="flex flex-col gap-3">
              {inserting?.afterUuid === row.uuid ? (
                <TextEditor
                  value={inserting.text}
                  onChange={(text) => setInserting({ afterUuid: row.uuid, text })}
                  onCommit={commitInsert}
                  onCancel={() => setInserting(null)}
                />
              ) : null}
              {insertsAfter.toReversed().map((insert) => (
                <Bubble key={insert.key} kind={insert.role} marked>
                  <Badge variant="info" size="sm">{gt`Edit`}</Badge>
                  <p className="whitespace-pre-wrap">{insert.text}</p>
                  <button
                    type="button"
                    aria-label={gt`Undo`}
                    className="text-muted-foreground hover:text-foreground"
                    onClick={() =>
                      setChanges({
                        ...changes,
                        inserts: changes.inserts.filter(
                          (candidate) => candidate.key !== insert.key,
                        ),
                      })
                    }
                  >
                    <Undo2Icon className="size-3.5" aria-hidden />
                  </button>
                </Bubble>
              ))}
              {editing?.uuid === row.uuid ? (
                <TextEditor
                  value={editing.text}
                  onChange={(text) => setEditing({ uuid: row.uuid, text })}
                  onCommit={commitEdit}
                  onCancel={() => setEditing(null)}
                />
              ) : (
                <Bubble
                  kind={row.kind}
                  marked={editedText !== undefined || isGoing}
                  going={isGoing}
                >
                  {row.kind === "tool_call" || row.kind === "tool_result" ? (
                    <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                      <WrenchIcon className="size-3.5" aria-hidden />
                      <span>
                        {row.toolName ?? (row.kind === "tool_result" ? "result" : "tool")}
                      </span>
                    </div>
                  ) : null}
                  <p className={cn("whitespace-pre-wrap break-words", isGoing && "line-through")}>
                    {editedText ?? row.text}
                    {editedText === undefined && row.textTruncated ? "…" : ""}
                  </p>
                  <RowActions
                    row={row}
                    changed={editedText !== undefined || isGoing}
                    onEdit={() => void startEdit(row)}
                    onDelete={() => toggleDelete(row.uuid)}
                    onInsert={() => setInserting({ afterUuid: row.uuid, text: "" })}
                    onUndo={() => undoRow(row)}
                  />
                </Bubble>
              )}
            </div>
          );
        })}
        {loaded?.nextBefore != null ? (
          <Button
            variant="ghost"
            size="compact"
            className="self-center"
            onClick={() => void load(loaded.nextBefore!)}
          >
            <PlusIcon aria-hidden />
          </Button>
        ) : null}
      </div>
      {error ? (
        <div
          role="alert"
          className="border-t bg-destructive/8 px-4 py-2 text-sm text-destructive-foreground"
        >
          {error}
        </div>
      ) : null}
      <div className="flex items-center gap-2 border-t px-4 py-3">
        {count > 0 ? (
          <>
            <Badge variant="info">{gt`${{ count }} changes`}</Badge>
            <Button variant="ghost" size="compact" onClick={() => setChanges(NO_CHANGES)}>
              <Undo2Icon aria-hidden />
              {gt`Undo`}
            </Button>
            <div className="flex-1" />
            <Button disabled={working} onClick={() => void applyChanges()}>
              <CheckIcon aria-hidden />
              {gt`Apply`}
            </Button>
          </>
        ) : loaded?.copies[0] ? (
          <>
            <div className="flex-1" />
            <SharedTooltipTrigger
              render={
                <Button
                  variant="outline"
                  size="compact"
                  disabled={working}
                  onClick={() => void restoreLastCopy()}
                />
              }
              label={`${loaded.copies[0].createdAt} · ${Math.round(loaded.copies[0].sizeBytes / 1024)} KB`}
            >
              <ArchiveRestoreIcon aria-hidden />
              {gt`Put back`}
            </SharedTooltipTrigger>
          </>
        ) : null}
      </div>
    </div>
  );
}

function Bubble({
  kind,
  marked,
  going,
  children,
}: {
  readonly kind: SessionEditorRow["kind"];
  readonly marked?: boolean;
  readonly going?: boolean;
  readonly children: React.ReactNode;
}) {
  const own = kind === "user";
  return (
    <div className={cn("group/row flex", own ? "justify-end" : "justify-start")}>
      <div
        className={cn(
          "relative flex max-w-[85%] flex-col gap-1.5 rounded-xl border px-3 py-2 text-sm",
          own ? "bg-secondary" : "bg-card",
          kind === "tool_call" || kind === "tool_result" ? "text-muted-foreground" : "",
          marked && "ring-1 ring-info/50",
          going && "opacity-60",
        )}
      >
        {children}
      </div>
    </div>
  );
}

function RowActions({
  row,
  changed,
  onEdit,
  onDelete,
  onInsert,
  onUndo,
}: {
  readonly row: SessionEditorRow;
  readonly changed: boolean;
  readonly onEdit: () => void;
  readonly onDelete: () => void;
  readonly onInsert: () => void;
  readonly onUndo: () => void;
}) {
  const gt = useGT();
  const editable = row.kind !== "tool_call" && row.kind !== "tool_result";
  return (
    <div className="flex gap-1 opacity-0 transition-opacity focus-within:opacity-100 group-hover/row:opacity-100 [@media(hover:none)]:opacity-100">
      {changed ? (
        <Button variant="ghost" size="icon-micro" aria-label={gt`Undo`} onClick={onUndo}>
          <Undo2Icon aria-hidden />
        </Button>
      ) : null}
      {editable ? (
        <Button variant="ghost" size="icon-micro" aria-label={gt`Edit`} onClick={onEdit}>
          <PencilIcon aria-hidden />
        </Button>
      ) : null}
      <Button variant="ghost" size="icon-micro" aria-label={gt`Delete`} onClick={onDelete}>
        <Trash2Icon aria-hidden />
      </Button>
      <Button variant="ghost" size="icon-micro" aria-label={gt`Insert`} onClick={onInsert}>
        <PlusIcon aria-hidden />
      </Button>
    </div>
  );
}

function TextEditor({
  value,
  onChange,
  onCommit,
  onCancel,
}: {
  readonly value: string;
  readonly onChange: (text: string) => void;
  readonly onCommit: () => void;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  return (
    <div className="flex flex-col gap-2 rounded-xl border bg-background p-2">
      <textarea
        autoFocus
        className="min-h-24 w-full resize-y rounded-md bg-transparent p-1 text-sm outline-none"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.stopPropagation();
            onCancel();
          } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) onCommit();
        }}
      />
      <div className="flex justify-end gap-2">
        <Button variant="ghost" size="compact" onClick={onCancel}>
          <XIcon aria-hidden />
          {gt`Cancel`}
        </Button>
        <Button size="compact" onClick={onCommit}>
          <CheckIcon aria-hidden />
          {gt`Edit`}
        </Button>
      </div>
    </div>
  );
}
