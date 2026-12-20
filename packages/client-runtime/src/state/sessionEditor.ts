import { msg, type M } from "gt-i18n";
import {
  WS_METHODS,
  EnvironmentId,
  ThreadId,
  type ScopedThreadRef,
  type SessionEditorRow,
  type SessionEditorReadResult,
  type MemoryFileEntry,
  type MemoryListInput,
  type SessionFileChange,
  type MemoryFileText,
  type ThreadMessageEntry,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describeChange, describePutBack } from "./sessionEditorHistory.ts";
import { Atom, type AtomRegistry } from "effect/reactivity";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "./runtime.ts";

export function createSessionEditorCommands<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    sessionEditorRead: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:session-editor:read",
      tag: WS_METHODS.sessionEditorRead,
    }),
    sessionEditorReadEntry: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:session-editor:read-entry",
      tag: WS_METHODS.sessionEditorReadEntry,
    }),
    sessionEditorApply: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:session-editor:apply",
      tag: WS_METHODS.sessionEditorApply,
    }),
    sessionEditorPutBack: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:session-editor:put-back",
      tag: WS_METHODS.sessionEditorPutBack,
    }),
    sessionEditorArmApply: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:session-editor:arm-apply",
      tag: WS_METHODS.sessionEditorArmApply,
    }),
    sessionEditorDisarmApply: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:session-editor:disarm-apply",
      tag: WS_METHODS.sessionEditorDisarmApply,
    }),
    sessionEditorGetPendingApply: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:session-editor:get-pending-apply",
      tag: WS_METHODS.sessionEditorGetPendingApply,
    }),
    memoryList: createEnvironmentRpcCommand(runtime, {
      label: "session-editor:memory:list",
      tag: WS_METHODS.sessionEditorMemoryList,
    }),
    memoryRead: createEnvironmentRpcCommand(runtime, {
      label: "session-editor:memory:read",
      tag: WS_METHODS.sessionEditorMemoryRead,
    }),
    memorySave: createEnvironmentRpcCommand(runtime, {
      label: "session-editor:memory:save",
      tag: WS_METHODS.sessionEditorMemorySave,
    }),
    memoryDelete: createEnvironmentRpcCommand(runtime, {
      label: "session-editor:memory:delete",
      tag: WS_METHODS.sessionEditorMemoryDelete,
    }),
    memoryRestore: createEnvironmentRpcCommand(runtime, {
      label: "session-editor:memory:restore",
      tag: WS_METHODS.sessionEditorMemoryRestore,
    }),
    messagesList: createEnvironmentRpcCommand(runtime, {
      label: "session-editor:messages:list",
      tag: WS_METHODS.sessionEditorMessagesList,
    }),
  };
}

import { scopedThreadKey } from "../environment/scoped.ts";
import {
  editorReducer,
  oldestFirst,
  uuidsAfter,
  NO_EDITOR_CHANGES,
  type EditorChanges,
  type EditorAction,
} from "./sessionEditorModel.ts";
import {
  changeCount,
  guardedOperations,
  recoverBatch,
  toOperations,
} from "./sessionEditorChanges.ts";

type Field = {
  readonly uuid: string;
  readonly insertKey?: string;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly original: string;
  readonly insert: boolean;
};
interface NativeEditor {
  readonly openAction?: "edit" | "rewind";
  readonly pageOffset?: number;
  readonly cancelRead?: (() => void) | null;
  readonly confirm?: string | null;
  readonly unknownMemory?: boolean;
  readonly token: object;
  readonly messageId: string;
  readonly page?: SessionEditorReadResult;
  readonly row?: SessionEditorRow;
  readonly targets: ReadonlyMap<string, SessionEditorRow>;
  readonly changes: EditorChanges;
  readonly field: Field | null;
  readonly busy: boolean;
  readonly error: string | null;
  readonly running: boolean;
  readonly pending: string | null;
  readonly panel: "history" | "changes" | "messages" | "memory" | "activity" | null;
  readonly writes?: readonly SessionFileChange[];
  readonly beforeWrite?: MemoryListInput["before"] | null;
  readonly memories: readonly MemoryFileEntry[];
  readonly scopes?: readonly ("project" | "global")[];
  readonly newFile?: { scope: "project" | "global"; name: string; editing: boolean } | null;
  readonly file: MemoryFileText | null;
  readonly draft: string;
  readonly messages: readonly ThreadMessageEntry[];
  readonly cursor: string | null;
  readonly ownArm?: string;
  readonly copy: { fileId: string; copyId: string; revision: string | null } | null;
}

function canSwitchMessage(current: NativeEditor) {
  const { field } = current;
  return (
    !current.busy &&
    !current.file &&
    !current.newFile &&
    (!field ||
      (!field.insert &&
        field.text === (current.changes.current.edits.get(field.uuid) ?? field.original)))
  );
}

export function sessionEditorForMessage(current: NativeEditor | null, messageId: string) {
  if (!current || current.messageId === messageId) return current;
  return canSwitchMessage(current) ? null : false;
}

export function createNativeSessionEditor<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  registry: AtomRegistry.AtomRegistry,
) {
  const commands = createSessionEditorCommands(runtime);
  const state = Atom.family((_key: string) => Atom.make<NativeEditor | null>(null));
  // A virtualized feed can unmount every message while a draft is open.
  const drafts = new Map<string, () => void>();
  const forThread = (ref: ScopedThreadRef) => {
    const { threadId, environmentId } = ref;
    const key = scopedThreadKey(ref);
    const atom = state(key);
    const read = () => registry.get(atom);
    const update = (patch: Partial<NativeEditor>) => {
      const current = read();
      if (!current) return;
      const next = { ...current, ...patch };
      const dirty =
        next.field ||
        next.file ||
        next.newFile ||
        next.pending ||
        changeCount(next.changes.current);
      if (dirty && !drafts.has(key)) drafts.set(key, registry.mount(atom));
      registry.set(atom, next);
      if (!dirty) {
        drafts.get(key)?.();
        drafts.delete(key);
      }
    };
    const error = (cause: unknown) =>
      update({ busy: false, error: cause instanceof Error ? cause.message : String(cause) });
    const run = async <A>(
      action: (signal?: AbortSignal) => Promise<AtomCommandResult<A, unknown>>,
      success: (
        value: A,
        signal: AbortSignal | undefined,
        cancelRead: (() => void) | null,
      ) => void | Promise<void>,
      cancellable = false,
    ) => {
      const current = read();
      if (!current || current.busy) return;
      const controller = cancellable ? new AbortController() : null;
      const cancelRead = controller
        ? () => {
            if (read()?.cancelRead !== cancelRead) return;
            controller.abort();
            if (!current.pending && !current.panel && !changeCount(current.changes.current))
              close();
            else update({ busy: false, cancelRead: null, token: {} });
          }
        : null;
      update({ busy: true, error: null, cancelRead });
      const result = await action(controller?.signal);
      if (controller?.signal.aborted || current.token !== read()?.token) return;
      if (result._tag !== "Success") {
        update({ cancelRead: null });
        return error(squashAtomCommandFailure(result));
      }
      update({ busy: false, cancelRead: null });
      await success(result.value, controller?.signal, cancelRead);
    };
    const target = { environmentId, input: { threadId } };
    const status = (selected?: SessionEditorRow) =>
      run(
        (signal) =>
          runAtomCommand(
            registry,
            commands.sessionEditorGetPendingApply,
            {
              environmentId,
              input: { threadId, includeChanges: !read()?.pending },
            },
            { signal },
          ),
        async ({ pending, turnRunning, lastAppliedArmId }, signal, cancelRead) => {
          if (lastAppliedArmId && lastAppliedArmId === read()?.ownArm && !pending) return close();
          const current = read();
          if (!current) return;
          let recovered;
          let failure = pending?.reason ?? null;
          if (current.page && pending?.operations && !changeCount(current.changes.current)) {
            const targets = new Map(current.targets);
            for (const row of current.page.rows) targets.set(row.uuid, row);
            update({ busy: true, cancelRead });
            recovered = await recoverBatch(
              pending.operations,
              targets,
              current.page,
              async (before) => {
                const next = await runAtomCommand(
                  registry,
                  commands.sessionEditorRead,
                  {
                    environmentId,
                    input: { threadId, before },
                  },
                  { signal },
                );
                if (next._tag === "Success") return next.value;
                failure = String(squashAtomCommandFailure(next));
                return null;
              },
            );
            if (read()?.token !== current.token) return;
          }
          update({
            busy: false,
            cancelRead: null,
            ...(selected ? { row: selected } : {}),
            ...(recovered?.restored
              ? {
                  targets: recovered.targets,
                  changes: editorReducer(current.changes, {
                    type: "restore",
                    changes: recovered.restored,
                  }),
                }
              : {}),
            pending: pending?.armId ?? null,
            running: turnRunning,
            error: failure,
          });
          if (!pending && selected) {
            if (current.openAction === "rewind") rewind();
            else edit(selected);
          }
        },
        true,
      );
    const edit = (row: SessionEditorRow) => {
      if (row.editable === false || !row.messageId || read()?.changes.current.deletes.has(row.uuid))
        return;
      const show = (text: string) =>
        update({
          field: {
            uuid: row.uuid,
            original: text,
            text: read()?.changes.current.edits.get(row.uuid) ?? text,
            insert: false,
            role: row.kind === "assistant" ? "assistant" : "user",
          },
        });
      if (!row.textTruncated) return show(row.text);
      void run(
        (signal) =>
          runAtomCommand(
            registry,
            commands.sessionEditorReadEntry,
            {
              environmentId,
              input: { threadId, uuid: row.uuid },
            },
            { signal },
          ),
        (value) => show(value.text),
        true,
      );
    };
    const open = (messageId: string, m: M, openAction: "edit" | "rewind" = "edit") => {
      const current = read();
      if (current && !canSwitchMessage(current)) return;
      if (current?.pending) {
        const row = current.page?.rows.find((candidate) => candidate.messageId === messageId);
        if (row) {
          update({ messageId, row, targets: new Map(current.targets).set(row.uuid, row) });
          return;
        }
      }
      const initial: NativeEditor = {
        openAction,
        token: {},
        targets: current?.targets ?? new Map(),
        messageId,
        changes: current?.changes ?? NO_EDITOR_CHANGES,
        field: null,
        busy: false,
        error: null,
        running: current?.running ?? false,
        pending: current?.pending ?? null,
        ...(current?.ownArm ? { ownArm: current.ownArm } : {}),
        panel: null,
        memories: [],
        file: null,
        draft: "",
        messages: [],
        cursor: null,
        copy: current?.copy ?? null,
        ...(current?.page && changeCount(current.changes.current) ? { page: current.page } : {}),
      };
      registry.set(atom, initial);
      const newer: SessionEditorRow[] = [];
      const load = (before?: number, revision?: string) =>
        run(
          (signal) =>
            runAtomCommand(
              registry,
              commands.sessionEditorRead,
              {
                environmentId,
                input: { threadId, ...(before === undefined ? {} : { before }) },
              },
              { signal },
            ),
          (page) => {
            if (
              (revision && revision !== page.revision) ||
              (before !== undefined && page.nextBefore !== null && page.nextBefore >= before)
            )
              return error(m(msg("Changed meanwhile")));
            if (
              current?.page &&
              !current.pending &&
              changeCount(current.changes.current) &&
              current.page.revision !== page.revision
            ) {
              registry.set(atom, {
                ...current,
                error: m(msg("Changed meanwhile")),
              });
              return;
            }
            const row = page.rows.find((candidate) => candidate.messageId === messageId);
            if (!row && page.nextBefore !== null) {
              newer.push(...page.rows);
              void load(page.nextBefore, page.revision);
              return;
            }
            if (!row) return error(m(msg("No results")));
            update({
              page: newer.length ? { ...page, rows: [...newer, ...page.rows] } : page,
              targets: new Map(initial.targets).set(row.uuid, row),
            });
            void status(row);
          },
          true,
        );
      void load();
    };
    const change = (action: EditorAction) => {
      const current = read();
      if (current && !current.pending && !current.busy) {
        const changes = editorReducer(current.changes, action);
        update({
          changes,
          field: null,
          ...(current.panel === "changes" && !changeCount(changes.current)
            ? { panel: null, pageOffset: 0 }
            : {}),
        });
      }
    };
    const close = () => {
      registry.set(atom, null);
      drafts.get(key)?.();
      drafts.delete(key);
    };
    const apply = (mode: "now" | "after_turn", edit?: Extract<EditorAction, { type: "edit" }>) => {
      const current = read();
      if (!current?.page || (current.field && !edit) || current.pending || current.busy) return;
      const changes = edit ? editorReducer(current.changes, edit) : current.changes;
      if (!changeCount(changes.current)) return;
      const operations = guardedOperations(changes.current, current.targets);
      const input = { threadId, revision: current.page.revision, operations };
      if (!current.running)
        return run(
          () =>
            runAtomCommand(
              registry,
              commands.sessionEditorApply,
              { environmentId, input },
              { reportFailure: false },
            ),
          close,
        );
      return run(
        () =>
          runAtomCommand(
            registry,
            commands.sessionEditorArmApply,
            {
              environmentId,
              input: { ...input, mode, expectedArmId: null },
            },
            { reportFailure: false },
          ),
        (result) => {
          if (result.fired) close();
          else
            update({
              field: null,
              changes,
              pending: result.armId,
              ownArm: result.armId,
              error: result.refusedReason,
            });
        },
      );
    };
    const save = () => {
      const current = read();
      if (!current?.field || current.busy || current.pending) return;
      const { field } = current;
      if (field.insert && !field.text.trim()) return;
      const action: EditorAction = field.insertKey
        ? { type: "reviseInsert", key: field.insertKey, role: field.role, text: field.text }
        : field.insert
          ? { type: "insert", afterUuid: field.uuid, role: field.role, text: field.text }
          : { type: "edit", uuid: field.uuid, text: field.text, original: field.original };
      if (
        action.type === "edit" &&
        action.text !== action.original &&
        !changeCount(current.changes.current)
      )
        return apply("after_turn", action);
      change(action);
    };
    const cancel = () => {
      const armId = read()?.pending;
      if (!armId) return;
      return run(
        () =>
          runAtomCommand(registry, commands.sessionEditorDisarmApply, {
            environmentId,
            input: { threadId, armId },
          }),
        (result) => {
          if (result.disarmed) update({ pending: null, error: null });
          else void status();
        },
      );
    };
    const rewind = () => {
      const current = read();
      if (!current?.row || !current.page || current.busy || current.field || current.pending)
        return;
      const targets = new Map(current.targets);
      const anchor = current.row.uuid;
      const uuids = uuidsAfter(oldestFirst(current.page.rows), anchor);
      if (
        !uuids.length &&
        !current.changes.current.inserts.some((insert) => insert.afterUuid === anchor)
      )
        return;
      const going = new Set(uuids);
      for (const row of current.page.rows) if (going.has(row.uuid)) targets.set(row.uuid, row);
      update({ targets });
      change({ type: "rewind", anchor, uuids });
    };
    const moreWrites = () => {
      const current = read();
      const before = current?.beforeWrite;
      if (!current || !before) return;
      return run(
        (signal) =>
          runAtomCommand(
            registry,
            commands.memoryList,
            { environmentId, input: { threadId, before } },
            { signal },
          ),
        (result) =>
          update({
            writes: [...(current.writes ?? []), ...(result.writes ?? [])],
            beforeWrite: result.before ?? null,
          }),
        true,
      );
    };
    const listMemory = () =>
      run(
        (signal) => runAtomCommand(registry, commands.memoryList, target, { signal }),
        (result) =>
          update({
            panel: "memory",
            file: null,
            newFile: null,
            scopes:
              result._tag === "known"
                ? result.groups.flatMap((group) =>
                    group.folder && group.scope !== "rules" ? [group.scope] : [],
                  )
                : [],
            unknownMemory: result._tag === "unknown",
            writes: result.writes ?? [],
            beforeWrite: result.before ?? null,
            memories: result._tag === "known" ? result.groups.flatMap((group) => group.files) : [],
          }),
        true,
      );
    const createMemory = () => {
      const current = read();
      if (!current?.newFile) return;
      const { scope, name } = current.newFile;
      const fileId = scope + "/" + (name.endsWith(".md") ? name : name + ".md");
      return run(
        () =>
          runAtomCommand(registry, commands.memorySave, {
            environmentId,
            input: { threadId, fileId, text: current.draft, revision: null },
          }),
        () => void listMemory(),
      );
    };
    const readMemory = (fileId: string) =>
      run(
        (signal) =>
          runAtomCommand(
            registry,
            commands.memoryRead,
            {
              environmentId,
              input: { threadId, fileId },
            },
            { signal },
          ),
        (file) => update({ file, draft: file.text }),
        true,
      );
    const saveMemory = (remove = false) => {
      const current = read();
      if (!current?.file) return;
      const { id: fileId, revision } = current.file;
      const saved = (copy: { id: string } | null, revision: string | null) => {
        update({ copy: copy ? { fileId, copyId: copy.id, revision } : null });
        void listMemory();
      };
      if (remove)
        return run(
          () =>
            runAtomCommand(registry, commands.memoryDelete, {
              environmentId,
              input: { threadId, fileId, revision },
            }),
          (result) => saved(result.copy, null),
        );
      return run(
        () =>
          runAtomCommand(registry, commands.memorySave, {
            environmentId,
            input: { threadId, fileId, revision, text: current.draft },
          }),
        (result) => saved(result.copy, result.file.revision),
      );
    };
    const restoreMemory = () => {
      const copy = read()?.copy;
      if (copy)
        return run(
          () =>
            runAtomCommand(registry, commands.memoryRestore, {
              environmentId,
              input: { threadId, ...copy },
            }),
          () => {
            update({ copy: null });
            void listMemory();
          },
        );
    };
    const listMessages = (next = false) => {
      const cursor = next ? read()?.cursor : null;
      return run(
        (signal) =>
          runAtomCommand(
            registry,
            commands.messagesList,
            {
              environmentId,
              input: { threadId, ...(cursor ? { cursor } : {}) },
            },
            { signal },
          ),
        (result) =>
          update({
            panel: "messages",
            messages: [...(cursor ? (read()?.messages ?? []) : []), ...result.messages],
            cursor: result.nextCursor,
          }),
        true,
      );
    };
    const restore = (copyId: string) => {
      const revision = read()?.page?.revision;
      if (revision)
        return run(
          () =>
            runAtomCommand(
              registry,
              commands.sessionEditorPutBack,
              {
                environmentId,
                input: { threadId, revision, copyId },
              },
              { reportFailure: false },
            ),
          close,
        );
    };
    return {
      atom,
      threadId,
      open,
      update,
      edit,
      change,
      save,
      apply,
      cancel,
      status,
      close,
      listMemory,
      moreWrites,
      rewind,
      readMemory,
      createMemory,
      saveMemory,
      otherThread: (message: ThreadMessageEntry) => ({
        environmentId: message.linkedEnvironmentId
          ? EnvironmentId.make(message.linkedEnvironmentId)
          : environmentId,
        threadId: ThreadId.make(message.otherThreadId),
      }),
      restoreMemory,
      listMessages,
      restore,
    };
  };
  return {
    forThread,
    memoryPermission: commands.memorySave.permissionAtom,
    permission: commands.sessionEditorApply.permissionAtom,
  };
}

type NativeController = ReturnType<ReturnType<typeof createNativeSessionEditor>["forThread"]>;
interface Action {
  id: string;
  label: string;
  onPress: () => void;
  tone: "primary" | "secondary" | "danger" | "text";
}
export function sessionEditorControls(
  editor: NativeController,
  state: NativeEditor,
  m: M,
  writable: boolean,
  openThread: (ref: ScopedThreadRef, title: string | null) => void,
) {
  const { row, field, file, panel, changes, page } = state;
  const actions: Action[] = [];
  const menu: Action[] = [];
  const more = (id: string, label: string, onPress: () => void, tone: Action["tone"] = "text") =>
    menu.push({
      id,
      label,
      onPress: () => {
        if (field) editor.update({ field: null });
        onPress();
      },
      tone,
    });
  const add = (label: string, onPress: () => void, tone: Action["tone"] = "text", id = label) =>
    actions.push({ id, label, onPress, tone });
  const confirm = (label: string, id: string, perform: () => void) => {
    if (state.confirm === id) {
      add(
        m(msg("Confirm")),
        () => {
          editor.update({ confirm: null });
          perform();
        },
        "danger",
      );
      add(m(msg("Cancel")), () => editor.update({ confirm: null }));
    } else add(label, () => editor.update({ confirm: id }), "text", id);
  };
  const count = changeCount(changes.current);
  const lines: string[] = [];
  let input: { value: string; onChange: (text: string) => void } | null = null;
  if (state.busy) {
    if (state.cancelRead)
      add(m(msg("Cancel")), () => {
        state.cancelRead?.();
        if (state.pending) void editor.cancel();
      });
    return { actions, lines, input, menu };
  }
  if (state.error) lines.push(state.error);
  if (state.confirm === "discard") {
    confirm(m(msg("Discard changes")), "discard", editor.close);
  } else if (!row && !state.pending && !panel) {
    add(m(msg("Retry")), () => editor.open(state.messageId, m, state.openAction), "primary");
    if (count) {
      add(m(msg("Changes")) + " (" + count + ")", () => editor.update({ panel: "changes" }));
      add(m(msg("Discard changes")), () => editor.update({ confirm: "discard" }), "danger");
    } else add(m(msg("Close")), editor.close);
  } else if (state.pending) {
    lines.push(m(msg("Pending changes")));
    add(m(msg("Refresh")), () => void editor.status());
    add(m(msg("Cancel")), editor.cancel);
  } else if (field) {
    input = { value: field.text, onChange: (text) => editor.update({ field: { ...field, text } }) };
    if (
      field.insert
        ? field.text.trim()
        : field.text !== (changes.current.edits.get(field.uuid) ?? field.original)
    )
      add(m(msg("Save change")), editor.save, "primary");
    add(m(msg("Cancel")), () => {
      if (!panel && !count) editor.close();
      else editor.update({ field: null });
    });
  } else if (state.newFile) {
    const create = state.newFile;
    lines.push(create.editing ? create.name : m(msg("File name")));
    if (create.editing) {
      input = { value: state.draft, onChange: (draft) => editor.update({ draft }) };
      add(m(msg("Save")), editor.createMemory, "primary");
    } else {
      input = {
        value: create.name,
        onChange: (name) => editor.update({ newFile: { ...create, name } }),
      };
      if (create.name.trim())
        add(
          m(msg("Next")),
          () => editor.update({ newFile: { ...create, editing: true } }),
          "primary",
        );
    }
    add(m(msg("Cancel")), () => editor.update({ newFile: null }));
  } else if (file) {
    lines.push(file.path);
    if (!writable || file.readOnly) lines.push(file.text);
    else {
      input = { value: state.draft, onChange: (draft) => editor.update({ draft }) };
      if (state.draft !== file.text) add(m(msg("Save")), () => editor.saveMemory(), "primary");
      if (
        state.draft === file.text &&
        !file.id.startsWith("rules/") &&
        !file.id.endsWith("/MEMORY.md")
      )
        confirm(m(msg("Delete")), file.id, () => editor.saveMemory(true));
    }
    add(m(msg("Cancel")), () => editor.update({ file: null, confirm: null }));
  } else if (panel) {
    add(
      m(msg("Back")),
      () =>
        editor.update({
          panel: panel === "activity" ? "memory" : null,
          confirm: null,
          pageOffset: 0,
        }),
      "secondary",
    );
    if (panel === "activity") {
      for (const write of state.writes ?? []) {
        const label = [
          DateTime.toDateUtc(DateTime.makeUnsafe(write.at)).toLocaleString(),
          write.provider,
          write.path,
        ]
          .filter(Boolean)
          .join(" · ");
        const id = write.fileId;
        add(
          label,
          () =>
            id && state.memories.some((file) => file.id === id)
              ? editor.readMemory(id)
              : editor.update({ confirm: state.confirm === label ? null : label }),
          "text",
          "write:" + write.itemId + ":" + write.index,
        );
        if (state.confirm === label) lines.push(label);
      }
      if (state.beforeWrite) add(m(msg("Load more")), editor.moreWrites);
    } else if (panel === "memory") {
      if (state.writes?.length)
        add(m(msg("Activity")), () => editor.update({ panel: "activity", pageOffset: 0 }));

      if (writable)
        for (const scope of state.scopes ?? [])
          add(
            m(msg("Add")) +
              " · " +
              (scope === "project" ? m(msg("This project")) : m(msg("Every project"))),
            () => editor.update({ newFile: { name: "", scope, editing: false }, draft: "" }),
          );
      if (writable && state.copy) add(m(msg("Undo")), editor.restoreMemory);
      if (!state.memories.length)
        lines.push(state.unknownMemory ? m(msg("Memory unavailable")) : m(msg("No files")));
      for (const entry of state.memories)
        add(entry.location ?? entry.id, () => editor.readMemory(entry.id), "text", entry.id);
    } else if (panel === "messages") {
      if (!state.messages.length) lines.push(m(msg("No messages")));
      for (const message of state.messages) {
        const title = message.otherThreadTitle ?? message.otherThreadId;
        const direction = message.direction === "sent" ? m(msg("To")) : m(msg("From"));
        const label = direction + " " + title + " · " + message.firstWords;
        const local =
          message.direction === "received" && message.hostThreadId === editor.threadId
            ? page?.rows.find((candidate) => candidate.messageId === message.messageId)
            : undefined;
        if (local && local.editable !== false && !changes.current.deletes.has(local.uuid)) {
          add(
            m(msg("Edit")) + " · " + message.firstWords,
            () => {
              editor.update({ targets: new Map(state.targets).set(local.uuid, local) });
              editor.edit(local);
            },
            "secondary",
            "edit:" + message.messageId,
          );
        }
        if (message.otherThreadId)
          add(
            label,
            () => openThread(editor.otherThread(message), message.otherThreadTitle),
            "text",
            message.messageId,
          );
        else lines.push(label);
      }
      if (state.cursor) add(m(msg("Load more")), () => editor.listMessages(true));
    } else if (panel === "history") {
      if (!page?.copies.length) lines.push(m(msg("No saved copies")));
      const formatTime = (iso: string) =>
        DateTime.toDateUtc(DateTime.makeUnsafe(iso)).toLocaleString();
      const copies = page?.copies ?? [];
      copies.forEach((copy, index) => {
        if (state.confirm === copy.id) {
          const { title, undoes } = describePutBack(copies, index, formatTime, m);
          lines.push(title, ...(undoes ?? []));
        }
        confirm(
          [
            m(msg("Restore")),
            formatTime(copy.createdAt),
            ...(copy.changes ?? []).map((change) => describeChange(change, formatTime, m)),
          ].join(" · "),
          copy.id,
          () => editor.restore(copy.id),
        );
      });
    } else {
      for (const [uuid, text] of changes.current.edits) {
        const target = state.targets.get(uuid);
        if (!target || changes.current.deletes.has(uuid)) continue;
        add(
          m(msg("Edit")) + " · " + text.slice(0, 160),
          () => editor.edit(target),
          "secondary",
          uuid,
        );
      }
      for (const insert of changes.current.inserts) {
        add(
          m(msg("Edit")) + " · " + insert.text.slice(0, 160),
          () =>
            editor.update({
              field: {
                uuid: insert.afterUuid,
                insert: true,
                insertKey: insert.key,
                role: insert.role,
                text: insert.text,
                original: insert.text,
              },
            }),
          "secondary",
          insert.key,
        );
      }
      for (const uuid of changes.current.deletes)
        add(
          m(msg("Keep")) + " · " + (state.targets.get(uuid)?.text.slice(0, 160) ?? ""),
          () => editor.change({ type: "delete", uuids: [uuid] }),
          "text",
          uuid,
        );
      add(m(msg("Undo all")), () => editor.change({ type: "undoAll" }));
    }
  } else {
    if (row) {
      const deleted = changes.current.deletes.has(row.uuid);
      if (deleted) lines.push(m(msg("Marked for deletion")));
      else {
        const draft = changes.current.edits.get(row.uuid);
        if (draft !== undefined) lines.push(draft.length > 200 ? draft.slice(0, 200) + "…" : draft);
        if (row.editable !== false && !count)
          add(m(msg("Edit")), () => editor.edit(row), "secondary");
      }
    }
    if (changes.past.length && !state.running)
      add(m(msg("Undo")), () => editor.change({ type: "undo" }));
    if (count) {
      if (
        page?.route === "fallback" ||
        toOperations(changes.current).some(
          (operation) =>
            state.targets.get(operation._tag === "insert" ? operation.afterUuid : operation.uuid)
              ?.portable,
        )
      )
        lines.push(m(msg("New chat")));
      add(m(msg("Changes")) + " (" + count + ")", () => editor.update({ panel: "changes" }));
      if (state.running) {
        add(m(msg("After this turn")), () => editor.apply("after_turn"), "primary");
        add(m(msg("Stop and apply")), () => editor.apply("now"), "danger");
      } else add(m(msg("Apply")), () => editor.apply("now"), "primary");
    }

    if (!count && state.openAction === "rewind" && !state.error) lines.push(m(msg("No changes")));
    if (!count) add(m(msg("Close")), editor.close);
  }
  if (row && !panel && !state.pending && !state.confirm && canSwitchMessage(state)) {
    if (!changes.current.deletes.has(row.uuid)) {
      if (!field && row.editable !== false && count)
        more("edit", m(msg("Edit")), () => editor.edit(row));
      const insert = (role: "user" | "assistant") =>
        editor.update({
          field: { uuid: row.uuid, role, insert: true, text: "", original: "" },
        });
      if (page && (page.rows[0]?.uuid !== row.uuid || changes.current.inserts.length))
        more("rewind", m(msg("Go back to here")), editor.rewind, "danger");
      more("insert-user", m(msg("Insert user message")), () => insert("user"));
      more("insert-agent", m(msg("Insert reply")), () => insert("assistant"));
      if (!changes.current.inserts.some((insert) => insert.afterUuid === row.uuid))
        more(
          "delete",
          m(msg("Delete")),
          () => editor.change({ type: "delete", uuids: [row.uuid] }),
          "danger",
        );
    }
    more("memory", m(msg("Memory")), editor.listMemory);
    more("messages", m(msg("Messages")), () => editor.listMessages());
    if (!count && page?.copies.length && !state.running)
      more("history", m(msg("History")), () => editor.update({ panel: "history" }));
    if (changes.past.length && state.running)
      more("undo", m(msg("Undo")), () => editor.change({ type: "undo" }));
    if (count)
      more(
        "discard",
        m(msg("Discard changes")),
        () => editor.update({ confirm: "discard" }),
        "danger",
      );
  }
  if (panel && !field && !file && !state.newFile && actions.length > 6) {
    const size = 4;
    const offset = Math.min(state.pageOffset ?? 0, Math.floor((actions.length - 2) / size) * size);
    const hasNext = actions.length > 1 + offset + size;
    actions.splice(1 + offset + size);
    actions.splice(1, offset);
    if (offset)
      add(m(msg("Previous")), () => editor.update({ pageOffset: offset - size, confirm: null }));
    if (hasNext)
      add(m(msg("Next")), () => editor.update({ pageOffset: offset + size, confirm: null }));
  }
  return { actions, lines, input, menu };
}
