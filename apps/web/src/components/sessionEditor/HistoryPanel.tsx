import {
  describeChange,
  describePutBack,
  textDifference,
} from "@t3tools/client-runtime/state/sessionEditorHistory";
import { ArchiveRestoreIcon, PencilLineIcon, PlusIcon, Trash2Icon, Undo2Icon } from "lucide-react";
import { useGT, useMessages } from "gt-react";

import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import type { SessionEditorCopy, SessionEditorCopyChange } from "@t3tools/contracts/sessionEditor";

const formatTime = (iso: string) =>
  new Date(iso).toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

const ICONS = {
  edited: <PencilLineIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-info" />,
  deleted: <Trash2Icon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-destructive" />,
  inserted: <PlusIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-success" />,
  putBack: <Undo2Icon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />,
} as const;

function ChangeText({ change }: { readonly change: SessionEditorCopyChange }) {
  if (change._tag === "putBack") return null;
  const box = "mt-1 rounded-md border bg-muted/30 px-2 py-1 whitespace-pre-wrap wrap-anywhere";
  if (change._tag === "deleted")
    return <div className={`${box} text-destructive line-through`}>{change.before}</div>;
  if (change._tag === "inserted")
    return <div className={`${box} text-success`}>{change.after}</div>;
  const { prefix, removed, added, suffix } = textDifference(change.before, change.after);
  return (
    <div className={box}>
      {prefix}
      {removed ? <del className="bg-destructive/15 text-destructive">{removed}</del> : null}
      {added ? <ins className="bg-success/15 text-success no-underline">{added}</ins> : null}
      {suffix}
    </div>
  );
}

export function HistoryPanel(props: {
  readonly copies: ReadonlyArray<SessionEditorCopy>;
  readonly disabled: boolean;
  readonly onPutBack: (copy: SessionEditorCopy) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <div className="min-h-0 overflow-y-auto" data-testid="history-panel">
      <div className="border-t px-3 py-2 text-xs text-muted-foreground">{gt`History`}</div>
      {props.copies.map((copy, index) => {
        const { title, undoes } = describePutBack(props.copies, index, formatTime, m);
        return (
          <div
            key={copy.id}
            className="flex items-start justify-between gap-3 border-t px-3 py-2 text-xs"
            data-testid="history-row"
          >
            <div className="min-w-0 flex-1">
              <time dateTime={copy.createdAt}>{formatTime(copy.createdAt)}</time>
              {copy.changes ? (
                <ul className="mt-1 flex flex-col gap-1.5">
                  {copy.changes.map((change, position) => (
                    // oxlint-disable-next-line react/no-array-index-key -- a kept change list never reorders
                    <li key={position} className="flex items-start gap-2">
                      {ICONS[change._tag]}
                      <div className="min-w-0 flex-1">
                        <span>{describeChange(change, formatTime, m)}</span>
                        <ChangeText change={change} />
                      </div>
                    </li>
                  ))}
                </ul>
              ) : (
                <div className="text-muted-foreground">{Math.ceil(copy.sizeBytes / 1024)} KB</div>
              )}
            </div>
            <SharedTooltipTrigger
              label={
                <div className="flex flex-col gap-1">
                  <span>{title}</span>
                  {undoes?.length ? (
                    <ul className="list-disc ps-4">
                      {undoes.map((line, position) => (
                        // oxlint-disable-next-line react/no-array-index-key -- lines derive from the fixed copy order
                        <li key={position}>{line}</li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              }
              render={
                <Button
                  variant="outline"
                  size="xs"
                  disabled={props.disabled}
                  onClick={() => props.onPutBack(copy)}
                />
              }
            >
              <ArchiveRestoreIcon />
              {gt`Put back`}
            </SharedTooltipTrigger>
          </div>
        );
      })}
    </div>
  );
}
