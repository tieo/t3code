import { mSource, msg, part, select, type M } from "gt-i18n";
import type {
  SessionEditorChangePlace,
  SessionEditorCopy,
  SessionEditorCopyChange,
} from "@t3tools/contracts/sessionEditor";

const place = ({ role, number }: SessionEditorChangePlace) => ({ role, number });

/** One line naming what a History row changed: "Reply 2 edited". */
export function describeChange(
  change: SessionEditorCopyChange,
  formatTime: (iso: string) => string,
  resolve: M = mSource,
): string {
  switch (change._tag) {
    case "edited": {
      const { role, number } = place(change.place);
      return resolve(
        msg`${select({ role }, { user: part`Message ${{ number }}`, assistant: part`Reply ${{ number }}`, other: part`Step ${{ number }}` })} edited`,
      );
    }
    case "deleted": {
      const { role, number } = place(change.place);
      return resolve(
        msg`${select({ role }, { user: part`Message ${{ number }}`, assistant: part`Reply ${{ number }}`, other: part`Step ${{ number }}` })} deleted`,
      );
    }
    case "inserted": {
      const { role } = change;
      if (change.anchor === null)
        return resolve(
          msg`${select({ role }, { user: "Message", other: "Reply" })} inserted at the start`,
        );
      const { role: anchorRole, number } = place(change.anchor);
      return resolve(
        msg`${select({ role }, { user: "Message", other: "Reply" })} inserted after ${select({ anchorRole }, { user: part`Message ${{ number }}`, assistant: part`Reply ${{ number }}`, other: part`Step ${{ number }}` })}`,
      );
    }
    case "putBack": {
      const time = formatTime(change.to);
      return resolve(msg`Conversation put back to ${{ time }}`);
    }
  }
}

/** What undoing one change brings back, for the Put back hover. */
function describeUndo(
  change: SessionEditorCopyChange,
  formatTime: (iso: string) => string,
  resolve: M,
): string {
  switch (change._tag) {
    case "edited": {
      const { role, number } = place(change.place);
      return resolve(
        msg`${select({ role }, { user: part`Message ${{ number }}`, assistant: part`Reply ${{ number }}`, other: part`Step ${{ number }}` })} gets its earlier text back`,
      );
    }
    case "deleted": {
      const { role, number } = place(change.place);
      return resolve(
        msg`${select({ role }, { user: part`Message ${{ number }}`, assistant: part`Reply ${{ number }}`, other: part`Step ${{ number }}` })} comes back`,
      );
    }
    case "inserted": {
      const { role } = change;
      return resolve(
        msg`The inserted ${select({ role }, { user: "message", other: "reply" })} goes`,
      );
    }
    case "putBack": {
      const time = formatTime(change.to);
      return resolve(msg`The put back to ${{ time }} is undone`);
    }
  }
}

/**
 * What Put back on `copies[index]` (newest first) restores: the conversation from before that
 * change, so it undoes that change and every later one, newest first.
 */
export function describePutBack(
  copies: ReadonlyArray<SessionEditorCopy>,
  index: number,
  formatTime: (iso: string) => string,
  resolve: M = mSource,
): { readonly title: string; readonly undoes: ReadonlyArray<string> | null } {
  const copy = copies[index];
  const time = copy ? formatTime(copy.createdAt) : "";
  const title = resolve(msg`Puts the conversation back as it was before ${{ time }}`);
  const undone = copies.slice(0, index + 1);
  // A copy saved before changes were kept with it leaves what it undoes unknown.
  if (undone.some((entry) => entry.changes === undefined)) return { title, undoes: null };
  return {
    title,
    undoes: undone.flatMap((entry) =>
      (entry.changes ?? []).map((change) => describeUndo(change, formatTime, resolve)),
    ),
  };
}

/** The text an edit kept around its change, so a row shows only what differs. */
export function textDifference(before: string, after: string) {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let end = 0;
  while (
    end < before.length - start &&
    end < after.length - start &&
    before[before.length - 1 - end] === after[after.length - 1 - end]
  )
    end++;
  return {
    prefix: before.slice(0, start),
    removed: before.slice(start, before.length - end),
    added: after.slice(start, after.length - end),
    suffix: before.slice(before.length - end),
  };
}
