import type { ZenBoardRow as Row } from "@t3tools/client-runtime/state/zen-board";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { T } from "gt-react";

import { Sheet, SheetHeader, SheetPopup, SheetTitle } from "../ui/sheet";
import { LimitLine, RequestList, SessionList, ZenMonogram } from "./ZenBoardRow";

/** A project in full: its sessions, its open requests with their progress, and its limit lines. */
export function ZenBoardProjectSheet({
  row,
  name,
  onClose,
  onOpenThread,
  onWriteTo,
}: {
  row: Row | null;
  name: string;
  onClose: () => void;
  onOpenThread: (thread: ScopedThreadRef) => void;
  onWriteTo: (thread: ScopedThreadRef) => void;
}) {
  return (
    <Sheet open={row !== null} onOpenChange={(open) => (open ? undefined : onClose())}>
      <SheetPopup side="right">
        <SheetHeader>
          <SheetTitle>
            <span className="flex min-w-0 items-center gap-2 pe-8">
              <ZenMonogram name={name} />
              <span className="min-w-0 wrap-anywhere">{name}</span>
            </span>
          </SheetTitle>
        </SheetHeader>
        {row === null ? null : (
          <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-4 pb-6">
            {row.limitLines.length === 0 ? null : (
              <div className="flex flex-col gap-1.5">
                {row.limitLines.map((line) => (
                  <LimitLine key={line.thread.threadId} line={line} onOpen={onOpenThread} />
                ))}
              </div>
            )}
            {row.sessions.length === 0 ? null : (
              <section className="flex flex-col gap-1">
                <h3 className="m-0 px-2 text-xs font-medium text-muted-foreground">
                  <T context="sheet section, the sessions of a project">Sessions</T>
                </h3>
                <SessionList sessions={row.sessions} onOpen={onWriteTo} />
              </section>
            )}
            {row.requests.length === 0 ? null : (
              <section className="flex flex-col gap-1">
                <h3 className="m-0 px-2 text-xs font-medium text-muted-foreground">
                  <T context="sheet section, the user's open requests in a project">Requests</T>
                </h3>
                <RequestList
                  requests={row.requests}
                  heading={<span className="truncate">{name}</span>}
                  onOpen={onOpenThread}
                />
              </section>
            )}
          </div>
        )}
      </SheetPopup>
    </Sheet>
  );
}
