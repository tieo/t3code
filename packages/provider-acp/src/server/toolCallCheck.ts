import type * as EffectAcpSchema from "effect-acp/compat";
import type { ToolCallCheck } from "@t3tools/provider-core/server/ToolCallPolicy";

const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const text = (value: unknown): string | undefined =>
  typeof value === "string"
    ? value
    : Array.isArray(value) && value.every((part) => typeof part === "string")
      ? value.join(" ")
      : undefined;

/** A tool call a guard refused: the call as the agent named it, and the guard's reason. */
export interface AcpGuardRefusal {
  readonly tool: string;
  readonly reason: string;
}

const TOOL_LABEL_LIMIT = 160;

/** The refused call on one line, as its permission request names it. */
export function acpGuardRefusalTool(request: EffectAcpSchema.RequestPermissionRequest): string {
  const call = request.toolCall;
  const label = (call.title ?? call.kind ?? "tool call").replace(/\s+/g, " ").trim();
  return label.length > TOOL_LABEL_LIMIT ? `${label.slice(0, TOOL_LABEL_LIMIT - 1)}…` : label;
}

/**
 * What the model reads about refused calls. ACP carries no reason with a declined permission, and
 * agents tell their model the user declined, so this names the guard and gives its reasons.
 */
export function acpGuardRefusalPrompt(refusals: ReadonlyArray<AcpGuardRefusal>): string {
  const calls = refusals.map(({ tool, reason }) => `\`${tool}\`\n${reason}`);
  return [
    "[T3 Code tool call guard, not the user]",
    `T3 Code's tool call guard refused ${refusals.length === 1 ? "this call" : "these calls"}. The user denied nothing, whatever the tool result says. The guard's reason:`,
    ...calls,
    "A call changed to meet the reason may run. Carry on with your task.",
  ].join("\n\n");
}

/**
 * An ACP permission request as T3 Code's tool call guards read it: the tool kind mapped to Claude
 * Code's tool name and input, so the same guards check every agent. A kind without a Claude
 * counterpart keeps the agent's own tool name and raw input.
 */
export function acpToolCallCheck(
  request: EffectAcpSchema.RequestPermissionRequest,
  thread: {
    readonly threadId: string | undefined;
    readonly provider: string;
    readonly cwd: string | undefined;
  },
): ToolCallCheck {
  const call = request.toolCall;
  const input = record(call.rawInput);
  const path = call.locations?.[0]?.path ?? text(input.path) ?? text(input.file_path);
  const base = {
    hook_event_name: "PreToolUse",
    thread_id: thread.threadId ?? "",
    provider: thread.provider,
    session_id: request.sessionId,
    cwd: thread.cwd,
    tool_use_id: call.toolCallId,
  };
  switch (call.kind) {
    case "execute":
      return {
        ...base,
        tool_name: "Bash",
        tool_input: {
          ...input,
          command: text(input.command) ?? text(input.cmd) ?? call.title ?? "",
        },
      };
    case "edit":
    case "delete":
    case "move":
      return { ...base, tool_name: "Edit", tool_input: { ...input, file_path: path } };
    case "read":
      return { ...base, tool_name: "Read", tool_input: { ...input, file_path: path } };
    case "fetch":
      return { ...base, tool_name: "WebFetch", tool_input: { ...input, url: text(input.url) } };
    default:
      return {
        ...base,
        tool_name: call.title ?? call.kind ?? "unknown",
        tool_input: call.rawInput,
      };
  }
}
