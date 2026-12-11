import type { OrchestratorMcpMatchedEnvironment } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as PeerForwarding from "./PeerForwarding.ts";

const MIN_QUERY_LENGTH = 2;

const labelWords = (label: string) => label.toLowerCase().split(/[^\p{L}\p{N}]+/u);

/** Case-insensitive: the query starts the label or any word of it, so "workbox" finds "workbox4004 WSL". */
const matchLinkedEnvironments = (
  links: ReadonlyArray<OrchestratorMcpMatchedEnvironment>,
  query: string,
): ReadonlyArray<OrchestratorMcpMatchedEnvironment> => {
  const needle = query.trim().toLowerCase();
  if (needle.length < MIN_QUERY_LENGTH) return [];
  return links.flatMap(({ environmentId, label, status }) =>
    label.toLowerCase().startsWith(needle) ||
    labelWords(label).some((word) => word.startsWith(needle))
      ? [{ environmentId, label, status }]
      : [],
  );
};

/**
 * Failing to read the links (beta off, or the call came over a link) means this environment has
 * none to offer, which is what an absent `environments` says.
 */
export const environmentsMatching = Effect.fn("matchLinkedEnvironments.environmentsMatching")(
  function* (scope: McpInvocationContext.McpInvocationScope, query: string) {
    const forwarding = yield* PeerForwarding.PeerForwarding;
    const { links } = yield* forwarding.links(scope);
    return matchLinkedEnvironments(links, query);
  },
  Effect.orElseSucceed((): ReadonlyArray<OrchestratorMcpMatchedEnvironment> => []),
);
