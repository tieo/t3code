import type {
  EnvironmentId,
  MemoryFileEntry,
  MemoryFileText,
  MemoryGroup,
  ThreadId,
} from "@t3tools/contracts";
import {
  ArrowLeft,
  FilePlus,
  FileText,
  PenLine,
  Pencil,
  ScrollText,
  Trash2,
  Undo2,
} from "lucide-react";
import { useEffect, useEffectEvent, useState } from "react";
import { useGT } from "gt-react";

import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  memoryDelete,
  memoryList,
  memoryRead,
  memoryRestore,
  memorySave,
} from "../../state/sessionEditor";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";

type Listing =
  | { readonly _tag: "loading" }
  | { readonly _tag: "unknown" }
  | { readonly _tag: "failed" }
  | { readonly _tag: "known"; readonly groups: ReadonlyArray<MemoryGroup> };

type Open =
  | { readonly mode: "view"; readonly file: MemoryFileText }
  | { readonly mode: "edit"; readonly file: MemoryFileText; readonly draft: string }
  | {
      readonly mode: "new";
      readonly scope: "project" | "global";
      readonly name: string;
      readonly draft: string;
    }
  | {
      readonly mode: "conflict";
      readonly file: MemoryFileText;
      readonly draft: string;
      readonly current: MemoryFileText | null;
    };

const formatSize = (bytes: number) =>
  bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
const formatTime = (iso: string | null) =>
  iso === null
    ? ""
    : new Date(iso).toLocaleString([], {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });

/** Memory files the thread's agent reads, grouped by scope; mounts in the editor's side panel. */
export function MemoryTab(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const { environmentId, threadId } = props;
  const gt = useGT();
  const list = useAtomCommand(memoryList, { reportFailure: false });
  const read = useAtomCommand(memoryRead, { reportFailure: false });
  const save = useAtomCommand(memorySave, { reportFailure: false });
  const remove = useAtomCommand(memoryDelete, { reportFailure: false });
  const restore = useAtomCommand(memoryRestore, { reportFailure: false });
  const [listing, setListing] = useState<Listing>({ _tag: "loading" });
  const [open, setOpen] = useState<Open | null>(null);
  const [undo, setUndo] = useState<{
    fileId: string;
    copyId: string;
    revision: string | null;
    label: string;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const writable = useAtomValue(memorySave.permissionAtom(environmentId));
  const [error, setError] = useState<string | null>(null);
  const fail = (result: Parameters<typeof squashAtomCommandFailure>[0]) => {
    const cause = squashAtomCommandFailure(result);
    setError(cause instanceof Error ? cause.message : gt`Something went wrong.`);
  };
  const problem = error ? (
    <div role="alert" className="p-2 text-xs break-words text-destructive">
      {error}
    </div>
  ) : null;

  const reload = async () => {
    const result = await list({ environmentId, input: { threadId } });
    if (result._tag === "Success") setListing(result.value);
    else setListing({ _tag: "failed" });
  };

  const syncList = useEffectEvent(reload);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the server answer for this thread
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- the effect starts the load that fills the list
    void syncList();
  }, []);

  const openFile = async (entry: MemoryFileEntry) => {
    if (busy) return;
    setError(null);
    setBusy(true);
    const result = await read({ environmentId, input: { threadId, fileId: entry.id } });
    setBusy(false);
    if (result._tag === "Success") setOpen({ mode: "view", file: result.value });
    else fail(result);
  };

  const doSave = async (file: MemoryFileText, draft: string) => {
    setError(null);
    setBusy(true);
    const result = await save({
      environmentId,
      input: { threadId, fileId: file.id, text: draft, revision: file.revision },
    });
    setBusy(false);
    if (result._tag === "Success") {
      setOpen({ mode: "view", file: result.value.file });
      if (result.value.copy !== null)
        setUndo({
          fileId: file.id,
          copyId: result.value.copy.id,
          revision: result.value.file.revision,
          label: gt`Saved`,
        });
      void reload();
    } else {
      const conflict = squashAtomCommandFailure(result) as {
        _tag?: string;
        current?: MemoryFileText | null;
      };
      if (conflict._tag === "MemoryFileConflictError")
        setOpen({ mode: "conflict", file, draft, current: conflict.current ?? null });
      else fail(result);
    }
  };

  const doCreate = async (scope: "project" | "global", name: string, draft: string) => {
    setError(null);
    setBusy(true);
    const fileName = name.endsWith(".md") ? name : `${name}.md`;
    const result = await save({
      environmentId,
      input: { threadId, fileId: `${scope}/${fileName}`, text: draft, revision: null },
    });
    setBusy(false);
    if (result._tag === "Success") {
      setOpen({ mode: "view", file: result.value.file });
      void reload();
    } else fail(result);
  };

  const doDelete = async (file: MemoryFileText) => {
    setError(null);
    setBusy(true);
    const result = await remove({
      environmentId,
      input: { threadId, fileId: file.id, revision: file.revision },
    });
    setBusy(false);
    if (result._tag === "Success") {
      setUndo({
        fileId: file.id,
        copyId: result.value.copy.id,
        revision: null,
        label: gt`Deleted`,
      });
      setOpen(null);
      void reload();
    } else fail(result);
  };

  const doUndo = async () => {
    if (undo === null || busy) return;
    setError(null);
    setBusy(true);
    const result = await restore({
      environmentId,
      input: { threadId, fileId: undo.fileId, copyId: undo.copyId, revision: undo.revision },
    });
    setBusy(false);
    if (result._tag === "Success") {
      setUndo(null);
      setOpen((current) => (current === null ? null : { mode: "view", file: result.value.file }));
      void reload();
    } else fail(result);
  };

  if (listing._tag === "loading") {
    return (
      <div className="flex h-full items-center justify-center">
        <Spinner />
      </div>
    );
  }
  if (listing._tag === "unknown") {
    return <div className="p-4 text-sm text-muted-foreground">{gt`No memory files known`}</div>;
  }
  if (listing._tag === "failed") {
    return (
      <div className="flex flex-col items-start gap-2 p-4 text-sm">
        <span className="text-muted-foreground">{gt`Memory could not be read`}</span>
        <Button size="xs" variant="outline" onClick={() => void reload()}>{gt`Retry`}</Button>
      </div>
    );
  }

  if (open !== null) {
    const title =
      open.mode === "new" ? open.name || gt`New file` : open.file.id.split("/").slice(1).join("/");
    const editable = open.mode === "edit" || open.mode === "new" || open.mode === "conflict";
    const draft = open.mode === "view" ? "" : open.draft;
    const setDraft = (text: string) =>
      setOpen((current) =>
        current === null || current.mode === "view" ? current : { ...current, draft: text },
      );
    return (
      <div className="flex h-full min-h-0 flex-col">
        {problem}
        {busy ? <Spinner /> : null}
        <div className="flex items-center gap-1 border-b px-2 py-1.5">
          <Button
            size="xs"
            variant="ghost"
            disabled={busy}
            onClick={() => {
              setError(null);
              setOpen(null);
            }}
          >
            <ArrowLeft />
            {gt`Memory`}
          </Button>
          <span className="min-w-0 flex-1 truncate text-sm font-medium">{title}</span>
          {open.mode === "view" ? (
            writable && !open.file.readOnly ? (
              <>
                {!open.file.id.startsWith("rules/") && !open.file.id.endsWith("/MEMORY.md") ? (
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label={gt`Delete`}
                    disabled={busy}
                    onClick={() => void doDelete(open.file)}
                  >
                    <Trash2 />
                  </Button>
                ) : null}
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => setOpen({ mode: "edit", file: open.file, draft: open.file.text })}
                >
                  <Pencil />
                  {gt`Edit`}
                </Button>
              </>
            ) : null
          ) : (
            <>
              <Button
                size="xs"
                variant="ghost"
                disabled={busy}
                onClick={() =>
                  setOpen(open.mode === "new" ? null : { mode: "view", file: open.file })
                }
              >{gt`Cancel`}</Button>
              <Button
                size="xs"
                disabled={busy || (open.mode === "new" && open.name.trim() === "")}
                onClick={() =>
                  void (open.mode === "new"
                    ? doCreate(open.scope, open.name.trim(), open.draft)
                    : doSave(
                        open.mode === "conflict" ? (open.current ?? open.file) : open.file,
                        open.draft,
                      ))
                }
              >
                {gt`Save`}
              </Button>
            </>
          )}
        </div>
        {open.mode === "new" ? (
          <input
            className="border-b bg-transparent px-3 py-1.5 font-mono text-xs outline-none"
            value={open.name}
            placeholder="name.md"
            aria-label={gt`File name`}
            onChange={(event) => setOpen({ ...open, name: event.target.value })}
          />
        ) : (
          <div className="truncate border-b px-3 py-1 font-mono text-2xs text-muted-foreground">
            {open.file.path}
          </div>
        )}
        {undo !== null && open.mode === "view" && undo.fileId === open.file.id ? (
          <UndoBar label={undo.label} onUndo={() => void doUndo()} />
        ) : null}
        {open.mode === "conflict" ? (
          <div className="grid min-h-0 flex-1 grid-cols-1 gap-px overflow-auto bg-border">
            <pre className="whitespace-pre-wrap bg-background p-3 font-mono text-xs">
              {open.current?.text ?? ""}
            </pre>
            <textarea
              className="min-h-40 bg-background p-3 font-mono text-xs outline-none"
              value={draft}
              disabled={busy}
              aria-label={gt`Edit`}
              onChange={(event) => setDraft(event.target.value)}
            />
          </div>
        ) : editable ? (
          <textarea
            className="min-h-0 flex-1 resize-none bg-background p-3 font-mono text-xs outline-none"
            value={draft}
            disabled={busy}
            aria-label={gt`Edit`}
            onChange={(event) => setDraft(event.target.value)}
          />
        ) : (
          <pre className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap p-3 font-mono text-xs">
            {open.file.text}
          </pre>
        )}
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      {problem}
      {busy ? <Spinner /> : null}
      {undo !== null ? <UndoBar label={undo.label} onUndo={() => void doUndo()} /> : null}
      <div className="min-h-0 flex-1 overflow-y-auto" data-testid="memory-list">
        {listing.groups
          .filter((group) => group.folder !== null || group.files.length > 0)
          .map((group) => (
            <section key={group.scope}>
              <h3 className="sticky top-0 flex items-center gap-1.5 border-b bg-background px-3 py-1.5 text-xs font-medium text-muted-foreground">
                {group.scope === "rules" ? (
                  <ScrollText className="size-3.5" />
                ) : (
                  <FileText className="size-3.5" />
                )}
                {group.scope === "project"
                  ? gt`This project`
                  : group.scope === "global"
                    ? gt`Every project`
                    : gt`Rules`}
                <span className="ml-auto tabular-nums">
                  {group.files.length}
                  {group.truncated ? "+" : ""}
                </span>
                {writable && group.scope !== "rules" && group.folder ? (
                  <Button
                    variant="ghost"
                    size="xs"
                    disabled={busy}
                    onClick={() => {
                      if (group.scope !== "rules")
                        setOpen({ mode: "new", scope: group.scope, name: "", draft: "" });
                    }}
                  >
                    <FilePlus />
                    {gt`Add`}
                  </Button>
                ) : null}
              </h3>
              {group.files.map((file) => (
                <button
                  key={file.id}
                  type="button"
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm hover:bg-accent"
                  onClick={() => void openFile(file)}
                >
                  <span className="min-w-0 flex-1 truncate">{file.location ?? file.name}</span>
                  {file.writtenByThread ? (
                    <PenLine className="size-3.5 shrink-0 text-muted-foreground" />
                  ) : null}
                  <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                    {formatSize(file.bytes)}
                  </span>
                  <span className="hidden shrink-0 text-xs tabular-nums text-muted-foreground sm:inline">
                    {formatTime(file.modifiedAt)}
                  </span>
                </button>
              ))}
            </section>
          ))}
      </div>
    </div>
  );
}

function UndoBar(props: { readonly label: string; readonly onUndo: () => void }) {
  const gt = useGT();
  return (
    <div className="flex items-center gap-2 border-b bg-muted/50 px-3 py-1 text-xs">
      <span>{props.label}</span>
      <Button size="xs" variant="ghost" className="ml-auto" onClick={props.onUndo}>
        <Undo2 />
        {gt`Undo`}
      </Button>
    </div>
  );
}
