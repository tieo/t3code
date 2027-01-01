import { useAtomValue } from "@effect/atom-react";
import { AVAILABLE_CONNECTION_STATE } from "@t3tools/client-runtime/connection";
import {
  threadSyncView,
  type ThreadSyncView,
} from "@t3tools/client-runtime/state/thread-sync-steps";
import { threadErrorText } from "@t3tools/client-runtime/state/threads";
import { msg } from "gt-i18n";

import type { MessageResolver } from "../../i18n/messages.ts";
import { environmentCatalog } from "../../state/environmentCatalog.ts";
import { environmentThreadDetails } from "../../state/threads.ts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

export interface ThreadSyncStatus {
  readonly view: ThreadSyncView;
  /** What the navigation bar's subtitle says. */
  readonly label: string;
}

/**
 * The thread's sync step as a subtitle. The native bar takes text only, so it carries the step's
 * name; a failed sync the user can restart adds a Retry button beside it.
 */
export function useThreadSyncStatus(
  ref: ScopedThreadRef,
  m: MessageResolver,
): ThreadSyncStatus | null {
  const status = useAtomValue(environmentThreadDetails.statusAtom(ref));
  const error = useAtomValue(environmentThreadDetails.errorAtom(ref));
  const sync = useAtomValue(environmentThreadDetails.syncAtom(ref));
  const connection = AsyncResult.getOrElse(
    useAtomValue(environmentCatalog.stateAtom(ref.environmentId)),
    () => AVAILABLE_CONNECTION_STATE,
  );
  const view = threadSyncView({
    status,
    hasError: error !== null,
    connection,
    attempt: sync?.current,
  });
  if (view === null) return null;
  return { view, label: syncLabel(view, error, m) };
}

function syncLabel(
  view: ThreadSyncView,
  error: Parameters<typeof threadErrorText>[0] | null,
  m: MessageResolver,
): string {
  switch (view.kind) {
    case "connecting":
      return m(msg("Connecting"));
    case "waiting":
      return m(msg("Waiting for host"));
    case "slow":
      return m(msg("Host not answering"));
    case "hostLoading":
      return m(msg("Host is loading this thread"));
    case "loading":
      return m(msg("Loading messages"));
    case "retry":
      // The bar does not tick, so it names the wait without a countdown.
      return m(msg("Waiting to retry"));
    case "failed":
      // A failure no step explains shows in its own words.
      return view.failure === "unknown" && error !== null
        ? threadErrorText(error, m)
        : m(msg("Could not sync messages"));
  }
}
