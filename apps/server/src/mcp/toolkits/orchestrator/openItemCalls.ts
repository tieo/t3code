import {
  OrchestratorMcpFailure,
  type OrchestratorMcpOpenItemCreateInput,
  type OrchestratorMcpOpenItemProgressInput,
  type OrchestratorMcpThreadSendInput,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as Requests from "../../../agenda/Requests.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { assertThreadExists } from "../../threadAccess.ts";

export const openItemFailureCode = {
  HandoffConflict: "invalid_request",
  OpenItemNotFoundError: "open_item_not_found",
  OpenItemClosedError: "invalid_request",
  OpenItemWaitInPastError: "invalid_request",
  OpenItemsStorageError: "orchestration_error",
} as const;

export const openItemFailure = (
  error:
    | Requests.OpenItemNotFoundError
    | Requests.OpenItemClosedError
    | Requests.OpenItemWaitInPastError
    | Requests.OpenItemsStorageError,
) => new OrchestratorMcpFailure({ code: openItemFailureCode[error._tag], message: error.message });

/** The thread a call names, or the calling thread when it names none. */
const threadOrCaller = Effect.fnUntraced(function* (threadId: ThreadId | undefined, field: string) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const resolved = threadId ?? scope.thread?.threadId;
  if (resolved === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: `Pass \`${field}\`: this call comes from no thread.`,
    });
  }
  return resolved;
});

// An owner that is no thread here would leave the item with nobody to wait on.
const assertOwner = (owner: ThreadId | undefined) =>
  owner === undefined ? Effect.void : assertThreadExists(owner);

export const createItem = Effect.fn("Requests.mcp.create")(function* (
  input: OrchestratorMcpOpenItemCreateInput,
) {
  const askerThreadId = yield* threadOrCaller(input.askerThreadId, "askerThreadId");
  yield* assertOwner(input.blockedOnThreadId);
  const openItems = yield* Requests.Requests;
  return yield* openItems
    .create({ ...input, askerThreadId })
    .pipe(Effect.mapError(openItemFailure));
});

export const progressItem = Effect.fn("Requests.mcp.progress")(function* (
  input: OrchestratorMcpOpenItemProgressInput,
) {
  const byThreadId = yield* threadOrCaller(input.byThreadId, "byThreadId");
  yield* assertOwner(input.blockedOnThreadId);
  const openItems = yield* Requests.Requests;
  return yield* openItems.progress({ ...input, byThreadId }).pipe(Effect.mapError(openItemFailure));
});

/** A send that carries a new item hands it to the thread it goes to, which must be one here. */
export const assertNewItemOwner = (
  openItem: OrchestratorMcpThreadSendInput["openItem"],
  targetThreadId: ThreadId,
) => (openItem !== undefined && "text" in openItem ? assertOwner(targetThreadId) : Effect.void);
