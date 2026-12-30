import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const decodeRegister = Schema.decodeUnknownOption(
  Schema.Struct({
    sidebarCases: Schema.Array(Schema.Unknown),
    sidebarRevisions: Schema.Record(Schema.String, Schema.String),
    sidebarUnreadHosts: Schema.Array(Schema.String),
    sidebarWakeReceipts: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  }),
);

const decodeActionableCase = Schema.decodeUnknownOption(
  Schema.Struct({
    owner: ThreadId,
    disposition: Schema.Literal("tend"),
    unread: Schema.optionalKey(Schema.Literal(false)),
  }),
);

const decodeWakeReceipt = Schema.decodeUnknownOption(
  Schema.Struct({
    revision: Schema.String,
    clientRequestId: Schema.NonEmptyString,
    runId: Schema.NullOr(Schema.NonEmptyString),
    messageId: Schema.NullOr(Schema.NonEmptyString),
  }),
);

export function sidebarTendingRevision(
  register: unknown,
  owner: ThreadId,
  run: {
    readonly id: string;
    readonly messageIds: ReadonlyArray<string | undefined>;
    readonly inputs?: ReadonlyArray<{
      readonly messageId: string;
      readonly text: string;
      readonly creationSource?: string | undefined;
    }>;
  },
) {
  const snapshot = decodeRegister(register);
  if (Option.isNone(snapshot)) return null;

  const { sidebarCases, sidebarRevisions, sidebarUnreadHosts, sidebarWakeReceipts } =
    snapshot.value;
  const revision = sidebarRevisions[owner];
  if (revision === undefined || !/^[0-9a-f]{64}$/.test(revision)) return null;

  const receipt = decodeWakeReceipt(sidebarWakeReceipts?.[owner]);
  if (Option.isNone(receipt) || receipt.value.revision !== revision) return null;
  const { runId, messageId, clientRequestId } = receipt.value;
  const accepted = messageId !== null ? run.messageIds.includes(messageId) : runId === run.id;
  const marked =
    messageId === null &&
    clientRequestId === `sidebar-tend:${owner}:${revision}` &&
    run.inputs?.some(
      (input) =>
        input.creationSource === "mcp" &&
        input.messageId.startsWith("message:mcp:") &&
        input.messageId.endsWith(`:thread-send:${encodeURIComponent(clientRequestId)}`) &&
        input.text.endsWith(`\n${clientRequestId}`),
    ) === true;
  if (!accepted && !marked) return null;

  const hasActionableCase = sidebarCases.some((row) => {
    const candidate = decodeActionableCase(row);
    return Option.isSome(candidate) && candidate.value.owner === owner;
  });

  return hasActionableCase ? { revision, unreadHosts: sidebarUnreadHosts } : null;
}
