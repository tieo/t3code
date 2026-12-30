import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  ArrowLeft,
  BookOpen,
  FileClock,
  FilePlus,
  FileText,
  PenLine,
  ScrollText,
  Trash2,
  Undo2,
} from "lucide-react";
import {
  type KeyboardEvent,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useGT } from "gt-react";

import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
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
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  MemoryFileEntry,
  MemoryFileText,
  MemoryListResult,
} from "@t3tools/contracts/sessionEditorTabs";

type Listing = { readonly _tag: "loading" } | { readonly _tag: "failed" } | MemoryListResult;

type Open =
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

const memoryDrafts = new Map<string, Open>();
const openText = (file: MemoryFileText): Open => ({ mode: "edit", file, draft: file.text });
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

export function MemoryTab(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly active: boolean;
  readonly onClose?: () => void;
}) {
  const { environmentId, threadId } = props;
  const gt = useGT();
  const list = useAtomCommand(memoryList, { reportFailure: false });
  const read = useAtomCommand(memoryRead, { reportFailure: false });
  const save = useAtomCommand(memorySave, { reportFailure: false });
  const remove = useAtomCommand(memoryDelete, { reportFailure: false });
  const restore = useAtomCommand(memoryRestore, { reportFailure: false });
  const [activity, setActivity] = useState(false);
  const [listing, setListing] = useState<Listing>({ _tag: "loading" });
  const key = scopedThreadKey(scopeThreadRef(environmentId, threadId));
  const [open, setOpen] = useState<Open | null>(() => memoryDrafts.get(key) ?? null);
  const dirty = open && (open.mode !== "edit" || open.file.text !== open.draft);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep the draft and its base revision when a thread link unmounts the editor
  useLayoutEffect(() => {
    if (open && dirty) memoryDrafts.set(key, open);
    else memoryDrafts.delete(key);
  }, [key, open, dirty]);
  const listRequest = useRef(0);
  const text = useRef<HTMLTextAreaElement>(null);
  // The file whose list entry takes focus when its editor closes.
  const returnFocus = useRef<string | null>(null);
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
    setError(thrownErrorMessage(cause) ?? gt`Something went wrong.`);
  };
  const problem = error ? (
    <div role="alert" className="p-2 text-xs break-words text-destructive">
      {error}
    </div>
  ) : null;

  const reload = async () => {
    const mine = ++listRequest.current;
    const result = await list({ environmentId, input: { threadId } });
    if (mine !== listRequest.current) return;
    if (result._tag === "Success") setListing(result.value);
    else setListing({ _tag: "failed" });
  };

  const more = async () => {
    if (busy || (listing._tag !== "known" && listing._tag !== "unknown") || !listing.before) return;
    const mine = ++listRequest.current;
    setError(null);
    setBusy(true);
    const result = await list({ environmentId, input: { threadId, before: listing.before } });
    setBusy(false);
    if (mine !== listRequest.current) return;
    if (result._tag !== "Success") return fail(result);
    setListing({
      ...listing,
      writes: [...(listing.writes ?? []), ...(result.value.writes ?? [])],
      before: result.value.before,
    });
  };
  const syncList = useEffectEvent(reload);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the server answer for this thread
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- the effect starts the load that fills the list
    if (props.active) void syncList();
  }, [props.active]);

  const openFile = async (entry: MemoryFileEntry) => {
    if (busy) return;
    setError(null);
    setBusy(true);
    const result = await read({ environmentId, input: { threadId, fileId: entry.id } });
    setBusy(false);
    if (result._tag === "Success") setOpen(openText(result.value));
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
      setOpen(openText(result.value.file));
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
      setOpen(openText(result.value.file));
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
      setOpen((current) => (current === null ? null : openText(result.value.file)));
      void reload();
    } else fail(result);
  };

  if (!open && listing._tag === "loading") {
    return (
      <div className="flex h-full items-center justify-center">
        <Spinner />
      </div>
    );
  }
  if (!open && listing._tag === "unknown" && !listing.writes?.length) {
    return <div className="p-4 text-sm text-muted-foreground">{gt`No memory files known`}</div>;
  }
  if (!open && listing._tag === "failed") {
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
    const editable = writable && (open.mode === "new" || !open.file.readOnly);
    const draft = open.draft;
    const setDraft = (value: string) => setOpen({ ...open, draft: value });
    const back = () => {
      setError(null);
      returnFocus.current = open.mode === "new" ? null : open.file.id;
      setOpen(null);
    };
    const cancel = () => {
      setError(null);
      const original =
        open.mode === "new" ? null : open.mode === "conflict" ? open.current : open.file;
      if (original) setOpen(openText(original));
      else back();
    };
    const canSave =
      editable &&
      !busy &&
      !!dirty &&
      !(open.mode === "new" && !open.name.trim()) &&
      !(open.mode === "conflict" && !open.current);
    const submit = () => {
      if (!canSave) return;
      void (open.mode === "new"
        ? doCreate(open.scope, open.name.trim(), draft)
        : doSave(open.mode === "conflict" ? (open.current ?? open.file) : open.file, draft));
    };
    // The message field's keys: Ctrl+Enter saves, Esc cancels a change or else goes back.
    const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
      if (event.nativeEvent.isComposing) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (busy) return;
        if (dirty) cancel();
        else back();
      } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        event.stopPropagation();
        submit();
      } else if (event.key === "Enter" && event.currentTarget instanceof HTMLInputElement) {
        event.preventDefault();
        text.current?.focus();
      }
    };
    return (
      <div className="flex h-full min-h-0 flex-col">
        {problem}
        {busy ? <Spinner /> : null}
        <div className="flex flex-wrap items-center gap-1 border-b px-2 py-1.5">
          {!dirty ? (
            <Button size="xs" variant="ghost" disabled={busy} onClick={back}>
              <ArrowLeft />
              {gt`Memory`}
            </Button>
          ) : null}
          <span className="min-w-0 flex-1 truncate text-sm font-medium">{title}</span>
          {editable &&
          open.mode === "edit" &&
          !dirty &&
          !open.file.id.startsWith("rules/") &&
          !open.file.id.endsWith("/MEMORY.md") ? (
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
          {dirty ? (
            <Button size="xs" variant="ghost" disabled={busy} onClick={cancel}>{gt`Cancel`}</Button>
          ) : null}
          {editable ? (
            <Button size="xs" disabled={!canSave} onClick={submit}>
              {gt`Save`}
            </Button>
          ) : (
            <span className="text-xs text-muted-foreground">{gt`Read only`}</span>
          )}
        </div>
        {open.mode === "new" ? (
          <input
            className="border-b bg-transparent px-3 py-1.5 font-mono text-xs outline-none"
            autoFocus
            disabled={busy || !editable}
            value={open.name}
            placeholder="name.md"
            aria-label={gt`File name`}
            onChange={(event) => setOpen({ ...open, name: event.target.value })}
            onKeyDown={onKeyDown}
          />
        ) : (
          <div className="truncate border-b px-3 py-1 font-mono text-2xs text-muted-foreground">
            {open.file.path}
          </div>
        )}
        {undo !== null &&
        writable &&
        !dirty &&
        open.mode === "edit" &&
        undo.fileId === open.file.id ? (
          <UndoBar label={undo.label} onUndo={() => void doUndo()} />
        ) : null}
        {open.mode === "conflict" ? (
          <div className="grid min-h-0 flex-1 grid-cols-1 gap-px overflow-auto bg-border">
            <span role="alert" className="bg-background px-3 text-xs">{gt`Changed meanwhile`}</span>
            <pre className="wrap-anywhere whitespace-pre-wrap bg-background p-3 font-mono text-xs">
              {open.current?.text ?? ""}
            </pre>
            <textarea
              ref={text}
              className="min-h-40 bg-background p-3 font-mono text-xs outline-none"
              value={draft}
              disabled={busy || !editable}
              aria-label={gt`Edit`}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={onKeyDown}
            />
          </div>
        ) : editable ? (
          <textarea
            ref={text}
            autoFocus={open.mode !== "new"}
            className="min-h-0 flex-1 resize-none bg-background p-3 font-mono text-xs outline-none"
            value={draft}
            disabled={busy}
            aria-label={gt`Edit`}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={onKeyDown}
          />
        ) : (
          <pre
            tabIndex={0}
            onKeyDown={onKeyDown}
            className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap p-3 font-mono text-xs"
          >
            {draft}
          </pre>
        )}
      </div>
    );
  }

  if (listing._tag !== "known" && listing._tag !== "unknown") return null;
  const groups = listing._tag === "known" ? listing.groups : [];
  const files = new Map(
    groups.flatMap((group) => group.files.map((file) => [file.id, file] as const)),
  );
  const showActivity = (activity || listing._tag === "unknown") && !!listing.writes?.length;
  return (
    <div
      className="flex h-full min-h-0 flex-col"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing || !props.onClose) return;
        event.preventDefault();
        event.stopPropagation();
        props.onClose();
      }}
    >
      {problem}
      {busy ? <Spinner /> : null}
      {undo !== null && writable ? (
        <UndoBar label={undo.label} onUndo={() => void doUndo()} />
      ) : null}
      {listing.writes?.length ? (
        <div className="flex items-center gap-1 border-b px-2 py-1">
          {listing._tag === "known" ? (
            <Button
              size="xs"
              variant={showActivity ? "ghost" : "secondary"}
              aria-pressed={!showActivity}
              onClick={() => setActivity(false)}
            >
              <BookOpen />
              {gt`Memory`}
            </Button>
          ) : null}
          <Button
            size="xs"
            variant={showActivity ? "secondary" : "ghost"}
            aria-pressed={showActivity}
            onClick={() => setActivity(true)}
          >
            <FileClock />
            {gt`Activity`}
          </Button>
        </div>
      ) : null}
      <div
        key={showActivity ? "activity" : "files"}
        className="min-h-0 flex-1 overflow-y-auto"
        data-testid="memory-list"
      >
        {showActivity ? (
          <>
            {listing.writes?.map((write) => {
              const entry = write.fileId ? files.get(write.fileId) : undefined;
              return (
                <div
                  key={JSON.stringify([write.itemId, write.index])}
                  className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b px-3 py-2 text-xs"
                  data-testid="file-activity"
                >
                  <div className="flex min-w-0 flex-[1_1_16rem] items-center gap-2">
                    {write.fileId && !write.fileId.startsWith("rules/") ? (
                      <BookOpen aria-label={gt`Memory`} className="size-3.5 shrink-0" />
                    ) : (
                      <FileText className="size-3.5 shrink-0" />
                    )}
                    <div className="min-w-0 font-mono wrap-anywhere">
                      {write.previousPath ? (
                        <del className="block text-muted-foreground">{write.previousPath}</del>
                      ) : null}
                      {entry ? (
                        <button
                          type="button"
                          className="text-left hover:underline"
                          disabled={busy}
                          onClick={() => void openFile(entry)}
                        >
                          {write.path}
                        </button>
                      ) : (
                        write.path
                      )}
                    </div>
                  </div>
                  {write.operation ? (
                    <span className="text-muted-foreground">{write.operation}</span>
                  ) : null}
                  <span className="text-muted-foreground">{write.provider ?? gt`Unknown`}</span>
                  <time className="ml-auto tabular-nums text-muted-foreground" dateTime={write.at}>
                    {new Date(write.at).toLocaleString()}
                  </time>
                </div>
              );
            })}
            {listing.before ? (
              <Button
                className="m-2"
                size="xs"
                variant="outline"
                disabled={busy}
                onClick={() => void more()}
              >
                {error ? gt`Retry` : gt`Load earlier`}
              </Button>
            ) : null}
          </>
        ) : (
          groups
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
                    ref={(node) => {
                      if (node && returnFocus.current === file.id) {
                        returnFocus.current = null;
                        node.focus();
                      }
                    }}
                    disabled={busy}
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
            ))
        )}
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
