import * as Schema from "effect/Schema";

import { OpenItemId, OpenItemResolution, OrchestratorMcpOpenItem } from "./orchestratorMcp.ts";

/** The user's requests a thread still owes an answer on, as clients list them. */
export const OpenItemsListResult = Schema.Struct({
  /** The oldest open items, up to the server's bound. */
  items: Schema.Array(OrchestratorMcpOpenItem),
  /** Every open item, so a client knows when `items` leaves some out. */
  total: Schema.Number,
});
export type OpenItemsListResult = typeof OpenItemsListResult.Type;

export const OpenItemsSubscribeInput = Schema.Struct({});
export type OpenItemsSubscribeInput = typeof OpenItemsSubscribeInput.Type;

export const OpenItemsCloseInput = Schema.Struct({
  itemId: OpenItemId,
  resolution: OpenItemResolution,
});
export type OpenItemsCloseInput = typeof OpenItemsCloseInput.Type;

export const OpenItemsReopenInput = Schema.Struct({ itemId: OpenItemId });
export type OpenItemsReopenInput = typeof OpenItemsReopenInput.Type;

export class OpenItemsError extends Schema.TaggedError<OpenItemsError>()("OpenItemsError", {
  message: Schema.String,
}) {}
