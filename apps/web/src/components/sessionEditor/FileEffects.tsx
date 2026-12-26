import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react";
import { BookOpenIcon, ChevronRightIcon, FileTextIcon } from "lucide-react";
import { type Ref, useImperativeHandle, useState } from "react";
import { memoryList, memorySave, sessionEditorReadEntry } from "../../state/sessionEditor";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Spinner } from "../ui/spinner";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  SessionEditorApplyInput,
  SessionEditorRow,
  SessionFileReview,
} from "@t3tools/contracts/sessionEditor";

type Choices = NonNullable<SessionEditorApplyInput["restoreFiles"]>;
export type FileSelection = { readonly choices: Choices };

export function FileEffects({
  environmentId,
  threadId,
  rows,
  disabled,
  ref,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly rows: readonly SessionEditorRow[];
  readonly disabled: boolean;
  readonly ref: Ref<FileSelection>;
}) {
  const gt = useGT();

  const read = useAtomCommand(sessionEditorReadEntry, { reportFailure: false });
  const readable = useAtomValue(memoryList.permissionAtom(environmentId));
  const writable = useAtomValue(memorySave.permissionAtom(environmentId));
  const [choices, setChoices] = useState<Choices>([]);
  const [reviews, setReviews] = useState<
    ReadonlyMap<string, SessionFileReview | "loading" | "failed">
  >(new Map());
  useImperativeHandle(ref, () => ({ choices }), [choices]);
  const writes = rows
    .flatMap((row) => {
      const { writes, itemId } = row;
      if (!writes || !itemId) return [];
      return writes.paths.map((path, index) => ({
        itemId,
        path,
        index,
        at: writes.at,
        provider: writes.provider,
      }));
    })
    .sort((a, b) => b.at.localeCompare(a.at));
  if (!writes.length) return null;
  const inspect = async (itemId: string, index: number, key: string) => {
    setReviews((current) => new Map(current).set(key, "loading"));
    const result = await read({
      environmentId,
      input: { threadId, uuid: itemId, reviewFile: index },
    });
    const file = result._tag === "Success" ? result.value.file : undefined;
    setReviews((current) => new Map(current).set(key, file ?? "failed"));
  };
  return (
    <section className="border-t bg-muted/20 text-xs" data-testid="file-effects">
      <div className="flex items-center justify-between gap-2 px-3 py-2 font-medium">
        <span>{gt`Optional file changes`}</span>
        <span className="text-muted-foreground tabular-nums">
          {choices.length ? gt`${{ count: choices.length }} selected` : gt`Files unchanged`}
        </span>
      </div>
      {writes.map(({ itemId, path, index, at, provider }) => {
        const key = JSON.stringify([itemId, index]);
        const review = reviews.get(key);
        const ready = typeof review === "object" && review._tag === "ready" ? review : null;
        const selected = choices.some(
          (choice) => choice.itemId === itemId && choice.index === index,
        );
        return (
          <details
            key={key}
            className="group/file border-t"
            onToggle={(event) => {
              if (event.currentTarget.open && readable && !review) void inspect(itemId, index, key);
            }}
          >
            <summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2 hover:bg-muted">
              <ChevronRightIcon className="size-3.5 group-open/file:rotate-90" />
              {ready?.memory ? (
                <BookOpenIcon aria-label={gt`Memory`} className="size-3.5" />
              ) : (
                <FileTextIcon className="size-3.5" />
              )}
              <span className="min-w-0 flex-[1_1_10rem] font-mono wrap-anywhere">{path}</span>
              {selected ? <span className="font-medium text-primary">{gt`Restore`}</span> : null}
              <span className="text-muted-foreground">{provider ?? gt`Unknown`}</span>
              <time dateTime={at} className="text-muted-foreground tabular-nums">
                {new Date(at).toLocaleString()}
              </time>
            </summary>
            <div className="space-y-2 px-3 pb-2">
              {!readable ? (
                gt`Unavailable`
              ) : review === "failed" ? (
                <Button
                  variant="outline"
                  size="xs"
                  onClick={() => void inspect(itemId, index, key)}
                >{gt`Retry`}</Button>
              ) : !review || review === "loading" ? (
                <Spinner />
              ) : review._tag === "unavailable" ? (
                <span className="text-muted-foreground">
                  {review.reason === "changed"
                    ? gt`Changed meanwhile`
                    : review.reason === "outside"
                      ? gt`Read only`
                      : gt`No previous version`}
                </span>
              ) : (
                <>
                  <pre className="max-h-48 overflow-auto rounded-md border bg-background text-xs">
                    {review.diff
                      .split("\n")
                      .slice(2)
                      .map((line, position) => ({ line, position }))
                      .map(({ line, position }) => (
                        <span
                          key={position}
                          className={
                            line.startsWith("-")
                              ? "block bg-destructive/10 px-2 text-destructive"
                              : line.startsWith("+")
                                ? "block bg-success/10 px-2 text-success"
                                : "block px-2 text-muted-foreground"
                          }
                        >
                          {line}
                        </span>
                      ))}
                  </pre>
                  <label className="flex items-center gap-2 py-1 font-medium">
                    <Checkbox
                      checked={selected}
                      disabled={!writable || disabled || (!selected && choices.length >= 32)}
                      onCheckedChange={(checked) => {
                        setChoices((current) =>
                          checked
                            ? [...current, { itemId, index, proof: review.proof }]
                            : current.filter(
                                (choice) => choice.itemId !== itemId || choice.index !== index,
                              ),
                        );
                      }}
                    />
                    {review.memory ? gt`Restore memory too` : gt`Restore file too`}
                  </label>
                </>
              )}
            </div>
          </details>
        );
      })}
    </section>
  );
}
