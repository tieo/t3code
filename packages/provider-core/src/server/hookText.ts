// oxlint-disable effecttsgo/node-builtin-import -- A digest of the text, no Effect service computes one.
import * as NodeCrypto from "node:crypto";

import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import type {
  OrchestrationV2HookEvent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";

/** Keeps each hook text in the server's own store; unset, only its size and digest are recorded. */
const RECORD_HOOK_TEXT_ENV = "T3CODE_RECORD_HOOK_TEXT";

export type HookTextItem = Extract<OrchestrationV2TurnItem, { readonly type: "hook_text" }>;

/** What identifies one injected hook text, whoever injected it. */
export interface HookTextRecord {
  readonly provider: string;
  readonly hookEvent: OrchestrationV2HookEvent;
  readonly hookCommand: string | null;
  readonly injectedBy: HookTextItem["injectedBy"];
  readonly text: string;
  readonly userMessageId?: HookTextItem["userMessageId"];
}

export const hookTextDigest = (text: string) => ({
  textBytes: Buffer.byteLength(text, "utf8"),
  textSha256: NodeCrypto.createHash("sha256").update(text, "utf8").digest("hex"),
});

/** The record's item fields: size and digest always, the text itself only when asked for. */
export const hookTextFields = Effect.fn("hookTextFields")(function* (record: HookTextRecord) {
  const keepText = yield* Config.Boolean(RECORD_HOOK_TEXT_ENV).pipe(
    Config.withDefault(false),
    Effect.orElseSucceed(() => false),
  );
  return {
    provider: record.provider,
    hookEvent: record.hookEvent,
    hookCommand: record.hookCommand,
    injectedBy: record.injectedBy,
    ...hookTextDigest(record.text),
    ...(record.userMessageId === undefined ? {} : { userMessageId: record.userMessageId }),
    ...(keepText ? { hookText: record.text } : {}),
  } satisfies Partial<HookTextItem>;
});

const HOOK_EVENTS: Readonly<Record<string, OrchestrationV2HookEvent>> = {
  sessionstart: "session_start",
  userpromptsubmit: "user_prompt",
  pretooluse: "pre_tool",
  posttooluse: "post_tool",
  stop: "turn_end",
  subagentstart: "subagent_start",
};

/** A provider's hook event name (`PreToolUse`, `pre_tool_use`, `preToolUse`) as T3's event kind. */
export const hookEventOf = (name: string): OrchestrationV2HookEvent =>
  HOOK_EVENTS[name.toLowerCase().replace(/[^a-z]/g, "")] ?? "other";
