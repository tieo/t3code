import { useGT } from "gt-react";
import {
  BotIcon,
  CheckIcon,
  EyeOffIcon,
  HistoryIcon,
  PencilIcon,
  PlusIcon,
  RewindIcon,
  SquareCheckBigIcon,
  SquareIcon,
  Trash2Icon,
  Undo2Icon,
  UserIcon,
  WrenchIcon,
  XIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";
import { createStore, useStore } from "zustand";

import { cn } from "~/lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import type { PendingInsert } from "@t3tools/client-runtime/state/sessionEditorChanges";
import type { SessionEditorRow as Row } from "@t3tools/contracts/sessionEditor";

// The field survives virtualization and thread navigation. Only its text control subscribes while typing.
export const createFieldDraft = (text: string, role: "user" | "assistant") =>
  createStore(() => ({ text, role }));

export interface EditorRowProps {
  readonly row: Row;
  readonly children?: ReactNode;
  readonly locked?: boolean;
  readonly focused: boolean;
  readonly picked: boolean;
  readonly going: boolean;
  readonly groupSize?: number;
  readonly notRead: boolean;
  readonly editedText: string | undefined;
  readonly inserts: ReadonlyArray<PendingInsert>;
  /** The open text field of this row, or of an insert after it. */
  readonly field: {
    readonly kind: "edit" | "insert";
    readonly draft: ReturnType<typeof createFieldDraft>;
    readonly loading: boolean;
  } | null;
  readonly onFocusRow: () => void;
  readonly onPick: (shift: boolean) => void;
  readonly onEdit: () => void;
  readonly onDelete: () => void;
  readonly onInsert: () => void;
  readonly onGoBackHere: () => void;
  readonly onUndo: () => void;
  readonly onEditInsert: (insert: PendingInsert) => void;
  readonly onUndoInsert: (key: string) => void;
  readonly onFieldCommit: (role: "user" | "assistant", text: string) => void;
  readonly onFieldCancel: () => void;
}

const isTool = (row: Row) => row.kind === "tool_call" || row.kind === "tool_result";

export function EditorRow(props: EditorRowProps) {
  const { row, going, notRead, editedText, picked } = props;
  const gt = useGT();
  const [showOriginal, setShowOriginal] = useState(false);
  const changed = editedText !== undefined || going;
  const group = (props.groupSize ?? 1) > 1;
  const tool = group || isTool(row) || row.kind === "reasoning" || row.editable === false;
  const own = row.kind === "user";
  const shownText = editedText ?? row.text;

  return (
    <div className="min-w-0" data-testid="editor-row-wrap">
      <div
        role="group"
        aria-label={shownText.slice(0, 100) || row.kind}
        data-selected={picked || undefined}
        tabIndex={props.focused ? 0 : -1}
        data-row-uuid={row.uuid}
        data-kind={row.kind}
        data-going={going || undefined}
        data-group-size={props.groupSize}
        data-changed={editedText !== undefined || undefined}
        onFocus={props.onFocusRow}
        onClick={(event) => {
          if (event.shiftKey) props.onPick(true);
        }}
        className={cn(
          "group/row relative mx-auto flex w-full max-w-(--chat-content-max-width) flex-col gap-1 rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          props.children ? "items-stretch" : own ? "items-end" : "items-start",
          notRead && "opacity-55",
          picked && "ring-2 ring-primary/60",
        )}
      >
        {props.field?.kind === "edit" ? (
          <TextField
            key={props.field.loading ? "loading" : "ready"}
            draft={props.field.draft}
            loading={props.field.loading}
            locked={!!props.locked}
            onCommit={(_role, text) => props.onFieldCommit(own ? "user" : "assistant", text)}
            onCancel={props.onFieldCancel}
          />
        ) : props.children && (!changed || group) ? (
          <>
            {props.children}
            {going ? (
              <Badge variant="error" size="sm" className="self-start">{gt`Going`}</Badge>
            ) : null}
            {notRead ? <span className="text-xs text-muted-foreground">{gt`Not read`}</span> : null}
          </>
        ) : (
          <div
            className={cn(
              "relative max-w-full self-start text-sm",
              own && "self-end max-w-[85%] rounded-2xl bg-secondary px-3.5 py-2",
              row.kind === "compaction" &&
                "w-full rounded-xl border border-dashed bg-card px-3.5 py-2",
              tool &&
                "flex w-full items-center gap-2 rounded-lg px-2 py-1 text-xs text-muted-foreground",
              changed && !going && "ring-1 ring-info/60",
              going && "ring-1 ring-destructive/50",
            )}
          >
            {row.kind === "compaction" ? (
              <div className="mb-1 text-xs font-medium text-muted-foreground">{gt`Summary`}</div>
            ) : null}
            {tool ? <WrenchIcon className="size-3.5 shrink-0" aria-hidden /> : null}
            {tool ? (
              <span className="shrink-0 font-medium">
                {row.toolName ?? (row.kind === "tool_result" ? gt`Result` : gt`Tool`)}
              </span>
            ) : null}
            <p
              className={cn(
                "break-words whitespace-pre-wrap",
                tool && "min-w-0 flex-1 truncate font-mono",
                going && "line-through",
              )}
            >
              {shownText}
              {editedText === undefined && row.textTruncated ? "…" : ""}
            </p>
            {changed || notRead ? (
              <div className="mt-1 flex flex-wrap items-center gap-1.5">
                {editedText !== undefined ? (
                  <Badge variant="info" size="sm">{gt`Changed`}</Badge>
                ) : null}
                {going ? <Badge variant="error" size="sm">{gt`Going`}</Badge> : null}
                {notRead ? (
                  <Badge variant="outline" size="sm">
                    <EyeOffIcon aria-hidden />
                    {gt`Not read`}
                  </Badge>
                ) : null}
              </div>
            ) : null}
            {editedText !== undefined && showOriginal ? (
              <p className="mt-1.5 border-t pt-1.5 text-xs whitespace-pre-wrap text-muted-foreground">
                {row.text}
                {row.textTruncated ? "…" : ""}
              </p>
            ) : null}
          </div>
        )}
        {props.field || props.locked ? null : (
          <div
            className={cn(
              "flex flex-wrap gap-0.5 text-muted-foreground opacity-65 transition-opacity group-hover/row:opacity-100 group-focus-within/row:opacity-100 [@media(hover:none)]:opacity-100",
              own ? "self-end" : "self-start",
            )}
          >
            {changed ? (
              <Action label={gt`Undo`} onClick={props.onUndo}>
                <Undo2Icon aria-hidden />
              </Action>
            ) : null}
            {editedText !== undefined ? (
              <Action
                label={gt`Original`}
                pressed={showOriginal}
                onClick={() => setShowOriginal((v) => !v)}
              >
                <HistoryIcon aria-hidden />
              </Action>
            ) : null}
            {group || (tool && row.editable !== true) || going ? null : (
              <Action label={gt`Edit`} onClick={props.onEdit}>
                <PencilIcon aria-hidden />
              </Action>
            )}
            {!props.inserts.length ? (
              <Action label={gt`Delete`} onClick={props.onDelete}>
                <Trash2Icon aria-hidden />
              </Action>
            ) : null}
            {!group && !going && row.kind !== "reasoning" && (!row.portable || row.messageId) ? (
              <Action label={gt`Insert`} onClick={props.onInsert}>
                <PlusIcon aria-hidden />
              </Action>
            ) : null}
            <Action label={gt`Go back to here`} onClick={props.onGoBackHere}>
              <RewindIcon aria-hidden />
            </Action>
            <Action label={gt`Pick`} pressed={picked} onClick={() => props.onPick(false)}>
              {picked ? <SquareCheckBigIcon aria-hidden /> : <SquareIcon aria-hidden />}
            </Action>
          </div>
        )}
      </div>
      {props.inserts.map((insert) => (
        <div
          key={insert.key}
          className={cn(
            "mx-auto mt-2 flex w-full max-w-(--chat-content-max-width)",
            insert.role === "user" ? "justify-end" : "justify-start",
          )}
        >
          <div className="flex min-w-0 max-w-[95%] items-start gap-2 rounded-2xl bg-secondary px-3.5 py-2 text-sm ring-1 ring-info/60">
            <Badge variant="info" size="sm">{gt`New`}</Badge>
            <p className="min-w-0 wrap-anywhere whitespace-pre-wrap">{insert.text}</p>
            {!props.locked && !props.field ? (
              <>
                <Action label={gt`Edit`} onClick={() => props.onEditInsert(insert)}>
                  <PencilIcon aria-hidden />
                </Action>
                <Action label={gt`Undo`} onClick={() => props.onUndoInsert(insert.key)}>
                  <Undo2Icon aria-hidden />
                </Action>
              </>
            ) : null}
          </div>
        </div>
      ))}
      {props.field?.kind === "insert" ? (
        <div className="mx-auto mt-2 w-full max-w-(--chat-content-max-width)">
          <TextField
            draft={props.field.draft}
            loading={false}
            locked={!!props.locked}
            withRole
            onCommit={props.onFieldCommit}
            onCancel={props.onFieldCancel}
          />
        </div>
      ) : null}
    </div>
  );
}

function Action({
  label,
  pressed,
  onClick,
  children,
}: {
  readonly label: string;
  readonly pressed?: boolean;
  readonly onClick: () => void;
  readonly children: React.ReactNode;
}) {
  return (
    <SharedTooltipTrigger
      render={
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={label}
          {...(pressed === undefined ? {} : { "aria-pressed": pressed })}
          onClick={(event) => {
            event.stopPropagation();
            onClick();
          }}
        />
      }
      label={label}
    >
      {children}
    </SharedTooltipTrigger>
  );
}

export function TextField({
  draft,
  loading,
  locked,
  withRole,
  onCommit,
  onCancel,
}: {
  readonly draft: ReturnType<typeof createFieldDraft>;
  readonly loading: boolean;
  readonly locked: boolean;
  readonly withRole?: boolean;
  readonly onCommit: (role: "user" | "assistant", text: string) => void;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  const { text, role } = useStore(draft);
  return (
    <div
      className="flex w-full flex-col gap-2 rounded-xl border bg-card p-2"
      data-testid="editor-field"
    >
      <textarea
        autoFocus
        aria-label={withRole ? gt`Insert` : gt`Edit`}
        disabled={loading || locked}
        className="field-sizing-content max-h-[35dvh] min-h-24 w-full resize-y rounded-md bg-transparent p-1 text-sm outline-none"
        value={text}
        onChange={(event) => draft.setState({ text: event.target.value })}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Escape") {
            event.stopPropagation();
            onCancel();
          } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            event.stopPropagation();
            if (!withRole || text.trim()) onCommit(role, text);
          }
        }}
      />
      <div className="flex flex-wrap items-center justify-end gap-2">
        {withRole ? (
          <div className="mr-auto flex gap-1">
            <Button
              variant={role === "user" ? "secondary" : "ghost"}
              size="icon-xs"
              aria-label={gt`User`}
              aria-pressed={role === "user"}
              onClick={() => draft.setState({ role: "user" })}
            >
              <UserIcon aria-hidden />
            </Button>
            <Button
              variant={role === "assistant" ? "secondary" : "ghost"}
              size="icon-xs"
              aria-label={gt`Agent`}
              aria-pressed={role === "assistant"}
              onClick={() => draft.setState({ role: "assistant" })}
            >
              <BotIcon aria-hidden />
            </Button>
          </div>
        ) : null}
        <Button variant="ghost" size="compact" disabled={locked} onClick={onCancel}>
          <XIcon aria-hidden />
          {gt`Cancel`}
        </Button>
        <Button
          size="compact"
          disabled={locked || loading || (withRole && !text.trim())}
          onClick={() => onCommit(role, text)}
        >
          <CheckIcon aria-hidden />
          {withRole ? gt`Insert` : gt`Save`}
        </Button>
      </div>
    </div>
  );
}
