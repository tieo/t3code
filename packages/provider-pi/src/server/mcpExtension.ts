// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch, t3code/no-global-process-runtime -- Pi runs this extension in its own Node process without Effect.
import {
  stripFrontmatter,
  type AgentToolResult,
  type CompactionResult,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { Type } from "typebox";
import { piMcpConfig } from "./mcpExtensionSource.ts";

const ANTHROPIC_FAST_MODE_MODELS = new Set<string>(piMcpConfig.ANTHROPIC_FAST_MODE_MODELS);
const PI_SKILL_MENTION_PATTERN = new RegExp(piMcpConfig.SKILL_MENTION_PATTERN, "gu");
const PI_SKILL_TRAILING_PUNCTUATION = new Set(piMcpConfig.SKILL_TRAILING_PUNCTUATION);
const PI_CURRENCY_NAME_PATTERN = /^[0-9][0-9_]*(?:[kKmMbBtT]|[eE][0-9]+)?$/;
const PROTOCOL = "2025-06-18";
const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls"]);
const FILE_CHANGE_TOOLS = new Set<string>(piMcpConfig.FILE_CHANGE_TOOLS);

type RuntimeMode = "approval-required" | "auto-accept-edits" | "auto" | "full-access";

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

type JsonRpcResponse = {
  readonly id?: number | string;
  readonly result?: JsonValue;
  readonly error?: { readonly message?: string };
};

type McpTool = {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: Record<string, unknown>;
  readonly annotations?: { readonly readOnlyHint?: boolean };
  readonly outputSchema?: Record<string, unknown>;
};

function env(name: string): string | undefined {
  const value = process.env[name];
  return value && value.length > 0 ? value : undefined;
}

function envStringList(name: string): Set<string> {
  const raw = env(name);
  if (raw === undefined) return new Set();
  try {
    const parsed: unknown = JSON.parse(raw);
    return new Set(
      Array.isArray(parsed)
        ? parsed.filter((entry): entry is string => typeof entry === "string")
        : [],
    );
  } catch {
    return new Set();
  }
}

// T3 turns these off for the session; Pi's own mcp.json and skill scan stay
// the user's files, so the extension filters what Pi would otherwise load.
const disabledMcpServers = (): Set<string> => envStringList(piMcpConfig.DISABLED_SERVERS_ENV);
const disabledSkills = (): Set<string> => envStringList(piMcpConfig.DISABLED_SKILLS_ENV);

function stripDisabledSkills(prompt: string, off: ReadonlySet<string>): string {
  if (off.size === 0) return prompt;
  return prompt.replace(/<skill>\s*<name>([^<]*)<\/name>[\s\S]*?<\/skill>\s*/g, (block, name) =>
    off.has(String(name).trim()) ? "" : block,
  );
}

function runtimeMode(): RuntimeMode {
  const value = env(piMcpConfig.RUNTIME_MODE_ENV);
  return value === "approval-required" ||
    value === "auto-accept-edits" ||
    value === "auto" ||
    value === "full-access"
    ? value
    : "full-access";
}

function isInside(root: string, target: string): boolean {
  return (
    target.startsWith(root.endsWith(NodePath.sep) ? root : root + NodePath.sep) && target !== root
  );
}

// Pi's built-in edit/write normalize these forms before resolving against cwd.
// Leave Windows shell aliases, device paths, and ambiguous names for confirmation.
function resolveEditPath(input: string, cwd: string): string | undefined {
  let path = input.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ");
  if (path.startsWith("@")) path = path.slice(1);
  if (path === "~") path = NodeOS.homedir();
  else if (path.startsWith("~/") || (process.platform === "win32" && path.startsWith("~\\"))) {
    path = NodePath.join(NodeOS.homedir(), path.slice(2));
  }
  if (path.startsWith("file://")) path = NodeURL.fileURLToPath(path);
  if (path.length === 0 || path.includes("\0")) return;
  if (process.platform === "win32") {
    if (path.startsWith("/") || path.startsWith("\\") || /^[a-z]:(?![\\/])/i.test(path)) return;
    const segments = path.replace(/^[a-z]:/i, "").split(/[\\/]/);
    if (
      segments.some(
        (segment) =>
          segment !== "." &&
          segment !== ".." &&
          (/[. ]$/.test(segment) ||
            /[:<>"|?*]/.test(segment) ||
            /^(con|conin\$|conout\$|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(segment)),
      )
    )
      return;
  }
  return NodePath.resolve(cwd, path);
}

async function isWorkspaceEdit(toolName: string, input: unknown, cwd: string): Promise<boolean> {
  if (
    typeof input !== "object" ||
    input === null ||
    !("path" in input) ||
    typeof input.path !== "string" ||
    typeof cwd !== "string" ||
    !NodePath.isAbsolute(cwd)
  )
    return false;
  try {
    const launchCwd = process.cwd();
    const root = await NodeFSP.realpath(launchCwd);
    if (cwd !== launchCwd && (await NodeFSP.realpath(cwd)) !== root) return false;
    const target = resolveEditPath(input.path, cwd);
    if (target === undefined || (!isInside(cwd, target) && !isInside(root, target))) return false;
    let candidate = target;
    for (;;) {
      const real = await NodeFSP.realpath(candidate).catch((error: NodeJS.ErrnoException) => {
        if (toolName === "write" && error.code === "ENOENT") return undefined;
        throw error;
      });
      if (real !== undefined) {
        if (candidate === target) {
          if (!isInside(root, real)) return false;
          const file = await NodeFSP.stat(real);
          return file.isFile() && file.nlink === 1;
        }
        return (real === root || isInside(root, real)) && (await NodeFSP.stat(real)).isDirectory();
      }
      // A dangling symlink is an existing entry even though realpath returned ENOENT.
      const exists = await NodeFSP.lstat(candidate).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return false;
          throw error;
        },
      );
      const parent = NodePath.dirname(candidate);
      if (exists || parent === candidate) return false;
      candidate = parent;
    }
  } catch {
    return false;
  }
}

// T3 keys "Always allow this session" on this text, so a cut summary ends with the
// full input's hash: calls that differ only past the cut get separate grants.
function toolInputSummary(input: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(input, null, 2) ?? String(input);
  } catch {
    text = String(input);
  }
  if (text.length <= 4_000) return text;
  const hash = NodeCrypto.createHash("sha256").update(text, "utf16le").digest("hex");
  return (
    text.slice(0, 4_000) +
    "\n... " +
    (text.length - 4_000) +
    " more characters not shown (sha256 " +
    hash +
    ")"
  );
}

function parseSseOrJson(body: string, contentType: string): JsonRpcResponse {
  if (contentType.includes("text/event-stream")) {
    for (const line of body.split("\n")) {
      const trimmed = line.startsWith("data:") ? line.slice(5).trim() : "";
      if (trimmed.length === 0) continue;
      const parsed = JSON.parse(trimmed) as JsonRpcResponse;
      if (parsed.id !== undefined || parsed.result !== undefined || parsed.error !== undefined) {
        return parsed;
      }
    }
    throw new Error("MCP SSE response had no JSON-RPC payload.");
  }
  return JSON.parse(body) as JsonRpcResponse;
}

function jsonSchemaToTypebox(schema: Record<string, unknown> | undefined) {
  const unsafe = Type.Unsafe;
  if (typeof unsafe === "function" && schema !== undefined) {
    // Zero-argument MCP tools may omit "properties", which some OpenAI-compatible
    // servers reject. Declare it, as Pi does for its own MCP tools.
    return unsafe({
      ...schema,
      type: schema.type ?? "object",
      ...(schema.properties === undefined ? { properties: {} } : {}),
    });
  }
  return Type.Object({}, { additionalProperties: true });
}

type ModelContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

function mcpModelContent(result: unknown): ModelContent[] {
  if (result === null || result === undefined) return [];
  if (typeof result !== "object") return [{ type: "text", text: String(result) }];
  const record = result as {
    readonly content?: ReadonlyArray<{
      readonly type?: string;
      readonly text?: string;
      readonly data?: string;
      readonly mimeType?: string;
    }>;
    readonly structuredContent?: unknown;
  };
  const content: ModelContent[] = [];
  if (Array.isArray(record.content)) {
    for (const part of record.content) {
      if (part?.type === "text" && typeof part.text === "string") {
        content.push({ type: "text", text: part.text });
      } else if (
        part?.type === "image" &&
        typeof part.data === "string" &&
        typeof part.mimeType === "string"
      ) {
        content.push({ type: "image", data: part.data, mimeType: part.mimeType });
      }
    }
  }
  // Structured output belongs to scripts. Only use it as model text when
  // the server supplied no model-facing blocks, matching Pi's native MCP tools.
  if (content.length === 0) {
    content.push({ type: "text", text: JSON.stringify(record.structuredContent ?? result) });
  }
  return content;
}

function mcpScriptResult(result: JsonValue) {
  if (typeof result !== "object" || result === null || Array.isArray(result)) return result;
  const { _meta: _ignored, ...scriptResult } = result;
  return scriptResult;
}

function mcpOutputSchema(tool: McpTool) {
  return jsonSchemaToTypebox({
    type: "object",
    properties: {
      content: { type: "array", items: { type: "object" } },
      ...(tool.outputSchema === undefined ? {} : { structuredContent: tool.outputSchema }),
      isError: { type: "boolean" },
      _meta: { type: "object" },
    },
    required: ["content"],
  });
}

function isMcpToolError(result: unknown): boolean {
  return (
    typeof result === "object" && result !== null && "isError" in result && result.isError === true
  );
}

function createMcpClient(endpoint: string, staticHeaders: Record<string, string>) {
  let nextId = 1;
  let sessionId: string | undefined;

  const headers = (): Record<string, string> => {
    const next: Record<string, string> = {
      accept: "application/json, text/event-stream",
      ...staticHeaders,
      "content-type": "application/json",
      // Effect's HTTP MCP rejects post-initialize requests without this
      // (400). The worktree client in McpHttpServer tests sends the same
      // header; initialize itself does not require it.
      "mcp-protocol-version": PROTOCOL,
    };
    if (sessionId !== undefined) next["mcp-session-id"] = sessionId;
    return next;
  };

  const request = async (method: string, params?: unknown, signal?: AbortSignal) => {
    const id = nextId++;
    const response = await fetch(endpoint, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      ...(signal === undefined ? {} : { signal }),
    });
    const nextSession = response.headers.get("mcp-session-id");
    if (nextSession) sessionId = nextSession;
    const body = await response.text();
    if (!response.ok) {
      throw new Error(`MCP ${method} failed (${response.status}): ${body.slice(0, 400)}`);
    }
    if (body.length === 0) return undefined;
    const parsed = parseSseOrJson(body, response.headers.get("content-type") ?? "");
    if (parsed.error) {
      throw new Error(parsed.error.message ?? `MCP ${method} returned an error`);
    }
    return parsed.result;
  };

  const notify = async (method: string, params?: unknown, signal?: AbortSignal) => {
    await fetch(endpoint, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ jsonrpc: "2.0", method, params }),
      ...(signal === undefined ? {} : { signal }),
    });
  };

  return {
    async connect(signal?: AbortSignal) {
      await request(
        "initialize",
        {
          protocolVersion: PROTOCOL,
          capabilities: {},
          clientInfo: { name: "t3-pi-mcp", version: "1.0.0" },
        },
        signal,
      );
      await notify("notifications/initialized", {}, signal).catch(() => undefined);
    },
    async listTools(signal?: AbortSignal) {
      const tools: McpTool[] = [];
      let cursor: string | undefined;
      do {
        const result = (await request(
          "tools/list",
          cursor === undefined ? {} : { cursor },
          signal,
        )) as { tools?: McpTool[]; nextCursor?: string } | undefined;
        tools.push(...(result?.tools ?? []));
        cursor = result?.nextCursor;
      } while (cursor);
      return tools;
    },
    async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal) {
      return request("tools/call", { name, arguments: args }, signal);
    },
  };
}

function createStdioMcpClient(command: string, args: string[], extraEnv: Record<string, string>) {
  let nextId = 1;
  let buffer = "";
  let child: ReturnType<typeof NodeChildProcess.spawn> | undefined;
  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();

  const failAll = (error: Error) => {
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
  };

  const request = (method: string, params?: unknown, signal?: AbortSignal) => {
    const proc = child;
    if (proc === undefined || proc.stdin === null)
      return Promise.reject(new Error("MCP stdio server is not started"));
    const stdin = proc.stdin;
    const id = nextId++;
    const line = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
    return new Promise<unknown>((resolve, reject) => {
      pending.set(id, { resolve, reject });
      signal?.addEventListener(
        "abort",
        () => {
          if (pending.delete(id)) reject(new Error("MCP " + method + " aborted"));
        },
        { once: true },
      );
      stdin.write(line, (error) => {
        if (error && pending.delete(id))
          reject(error instanceof Error ? error : new Error(String(error)));
      });
    });
  };

  const notify = (method: string, params?: unknown) => {
    child?.stdin?.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  };

  const listTools = async (signal?: AbortSignal) => {
    const tools: McpTool[] = [];
    let cursor: string | undefined;
    do {
      const result = (await request(
        "tools/list",
        cursor === undefined ? {} : { cursor },
        signal,
      )) as { tools?: McpTool[]; nextCursor?: string } | undefined;
      tools.push(...(result?.tools ?? []));
      cursor = result?.nextCursor;
    } while (cursor);
    return tools;
  };

  return {
    async connect(signal?: AbortSignal) {
      const proc = NodeChildProcess.spawn(command, args, {
        env: { ...process.env, ...extraEnv },
        stdio: ["pipe", "pipe", "ignore"],
      });
      child = proc;
      if (proc.stdout === null) throw new Error("MCP stdio server has no stdout pipe");
      const stdout = proc.stdout;
      stdout.setEncoding("utf8");
      stdout.on("data", (chunk: string) => {
        buffer += chunk;
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf("\n");
          if (line.length === 0) continue;
          let parsed: JsonRpcResponse;
          try {
            parsed = JSON.parse(line) as JsonRpcResponse;
          } catch {
            continue;
          }
          if (typeof parsed.id !== "number") continue;
          const entry = pending.get(parsed.id);
          if (entry === undefined) continue;
          pending.delete(parsed.id);
          if (parsed.error)
            entry.reject(new Error(parsed.error.message ?? "MCP stdio request failed"));
          else entry.resolve(parsed.result);
        }
      });
      const fail = (error: Error) => failAll(error);
      child.on("error", (error) => fail(error instanceof Error ? error : new Error(String(error))));
      child.on("exit", (code) => fail(new Error("MCP stdio server exited (" + String(code) + ")")));
      await request(
        "initialize",
        {
          protocolVersion: PROTOCOL,
          capabilities: {},
          clientInfo: { name: "t3-pi-mcp", version: "1.0.0" },
        },
        signal,
      );
      notify("notifications/initialized", {});
    },
    listTools,
    async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal) {
      return request("tools/call", { name, arguments: args }, signal);
    },
  };
}

export default async function t3McpExtension(pi: ExtensionAPI) {
  const offMcpServers = disabledMcpServers();
  const offSkills = disabledSkills();
  // Pi loads its own mcp.json beside this extension; a server T3 turns off
  // stays out of the active loadout even when that file configures it.
  const hideDisabledServerTools = () => {
    if (
      offMcpServers.size === 0 ||
      typeof pi.getActiveTools !== "function" ||
      typeof pi.setActiveTools !== "function"
    )
      return;
    const prefixes = [...offMcpServers].map((name) => "mcp__" + name + "__");
    const active = pi.getActiveTools();
    const kept = active.filter((name) => !prefixes.some((prefix) => name.startsWith(prefix)));
    if (kept.length !== active.length) pi.setActiveTools(kept);
  };
  const userInstructionsPath = env(piMcpConfig.USER_INSTRUCTIONS_PATH_ENV);
  let userInstructions = "";
  let userInstructionsError: string | undefined;
  if (userInstructionsPath !== undefined) {
    try {
      userInstructions = await NodeFSP.readFile(userInstructionsPath, "utf8");
    } catch (error) {
      userInstructionsError = error instanceof Error ? error.message : String(error);
    }
  }
  // RPC has no trust prompt, so Pi skips an untrusted folder's protected resources. Session
  // replacement reruns this factory without project_trust, and T3 drops notices outside a turn,
  // so check each session's first turn. An explicit --no-approve is deliberate and stays quiet.
  let projectTrustChecked = false;
  pi.on("before_agent_start", (_event, ctx) => {
    if (projectTrustChecked) return;
    projectTrustChecked = true;
    if (
      ctx.isProjectTrusted() ||
      process.argv.some((arg) => arg === "--no-approve" || arg === "-na")
    )
      return;
    ctx.ui.notify(
      `Pi did not load project settings, extensions, skills, prompts, MCP servers or system prompt files for ${ctx.cwd} because the folder is not trusted. To load them, run the configured Pi binary there with the same PI_CODING_AGENT_DIR (if set), trust the folder or its parent with /trust, then start a new thread in that same worktree. To trust every project, add --approve to Pi's launch arguments in T3 Code settings; to keep them off without this notice, add --no-approve.`,
      "warning",
    );
  });

  // Mentions in inline handoff history are history, not this turn's skill. The boundary is for the
  // next input only, and only if no other extension changed its length, or it could hide a skill.
  let inlineContext: { length: number; promptLength: number } | undefined;
  pi.registerCommand(piMcpConfig.INLINE_CONTEXT_COMMAND, {
    description: "Tell T3 Code's skill loader how much of the next prompt is earlier conversation",
    handler: async (args) => {
      const [length = 0, promptLength = 0] = args.trim().split(" ").map(Number);
      inlineContext = { length, promptLength };
    },
  });

  // Keep skill chips in the request. Pi expands only one leading /skill:
  // command, so use its own frontmatter loader for every selected chip here.
  pi.on("input", async (event, ctx) => {
    const context = inlineContext;
    inlineContext = undefined;
    const ownText =
      context?.promptLength === event.text.length ? event.text.slice(context.length) : event.text;
    if (!/\p{Sc}/u.test(ownText)) return;
    const commands = pi.getCommands().filter((command) => command.source === "skill");
    const nativeSkill = /^\/skill:([^ ]+)(?: |$)/.exec(event.text)?.[1];
    const seen = new Set<string>(nativeSkill === undefined ? [] : [nativeSkill]);
    const blocks: string[] = [];
    for (const match of ownText.matchAll(PI_SKILL_MENTION_PATTERN)) {
      // Trim prose punctuation in one pass; a regex boundary here rescans long punctuation runs.
      const token = match[1] ?? "";
      let end = token.length;
      while (end > 0 && PI_SKILL_TRAILING_PUNCTUATION.has(token.charAt(end - 1))) end--;
      const name = token.slice(0, end);
      if (
        name === "" ||
        seen.has(name) ||
        offSkills.has(name) ||
        PI_CURRENCY_NAME_PATTERN.test(name)
      )
        continue;
      const command = commands.find((candidate) => candidate.name === "skill:" + name);
      if (command === undefined) continue;
      seen.add(name);
      const path = command.sourceInfo.path;
      try {
        const body = stripFrontmatter(await NodeFSP.readFile(path, "utf8")).trim();
        blocks.push(
          `<skill name="${name}" location="${path}">\nReferences are relative to ${NodePath.dirname(path)}.\n\n${body}\n</skill>`,
        );
      } catch {
        ctx.ui.notify(`Could not load skill ${name} from ${path}.`, "error");
      }
    }
    if (blocks.length === 0) return;
    return {
      action: "transform",
      text: event.text + "\n\n" + blocks.join("\n\n"),
      ...(event.images === undefined ? {} : { images: event.images }),
    };
  });

  // Pi has no service tier setting, so T3 sets one through this command before each turn.
  // Only a tier the active model offers is sent; Standard sends none.
  let serviceTier: string | undefined;
  pi.registerCommand(piMcpConfig.SERVICE_TIER_COMMAND, {
    description: "Set the service tier T3 Code sends with provider requests",
    handler: async (args) => {
      serviceTier = args.trim() || undefined;
    },
  });

  // Off until T3 asks, so the status exists only while background compaction is on.
  let reportsCompactionPoint = false;
  const reportCompactionPoint = (
    model: ExtensionContext["model"],
    ctx: ExtensionContext,
    cleared = false,
  ) => {
    if (!reportsCompactionPoint) return;
    const settings = typeof pi.getSettings === "function" ? pi.getSettings() : undefined;
    const compaction = settings?.compaction ?? {};
    const key = model === undefined ? undefined : model.provider + "/" + model.id;
    const reserve =
      settings === undefined || key === undefined || compaction.enabled === false
        ? undefined
        : (compaction.modelOverrides?.[key]?.reserveTokens ??
          compaction.reserveTokens ??
          piMcpConfig.DEFAULT_COMPACTION_RESERVE_TOKENS);
    const tokens = reserve === undefined ? 0 : (model?.contextWindow ?? 0) - reserve;
    ctx.ui.setStatus(
      piMcpConfig.COMPACTION_POINT_STATUS,
      tokens > 0 || cleared
        ? JSON.stringify({ model: key, tokens, cleared: cleared || undefined })
        : undefined,
    );
  };
  pi.on("agent_start", (_event, ctx) => reportCompactionPoint(ctx.model, ctx));
  const invalidateCompaction = (model: ExtensionContext["model"], ctx: ExtensionContext) => {
    const cleared = preparedCompaction !== undefined;
    preparedCompaction = undefined;
    reportCompactionPoint(model, ctx, cleared);
  };
  pi.on("model_select", (event, ctx) => invalidateCompaction(event.model, ctx));
  pi.on("session_shutdown", (event, ctx) => {
    // A reload replaces the extension but keeps the same session and model.
    if (event.reason === "reload") invalidateCompaction(undefined, ctx);
  });
  pi.registerCommand(piMcpConfig.COMPACTION_POINT_COMMAND, {
    description: "Report where Pi compacts, for T3 Code's background compaction",
    handler: async (args, ctx) => {
      reportsCompactionPoint = args.trim() !== "off";
      if (reportsCompactionPoint) reportCompactionPoint(ctx.model, ctx);
      else ctx.ui.setStatus(piMcpConfig.COMPACTION_POINT_STATUS, undefined);
    },
  });

  // A compaction T3 ran on a copy of this session while it worked. Pi keeps every entry from
  // firstKeptEntryId on, so it is used only while the copy's cut and last entry are still on the
  // branch. A later context edit can replace or remove a message the summary already covers.
  type PreparedCompaction = CompactionResult & {
    sessionFile: string;
    model: string;
    leafId: string;
    estimatedTokensAfter: number;
  };
  let preparedCompaction: PreparedCompaction | undefined;
  pi.registerCommand(piMcpConfig.PREPARED_COMPACTION_COMMAND, {
    description: "Hand Pi a compaction T3 Code prepared on a copy of this session",
    handler: async (args) => {
      const encoded = args.trim();
      preparedCompaction = encoded
        ? JSON.parse(Buffer.from(encoded, "base64").toString("utf8"))
        : undefined;
    },
  });
  pi.on("session_compact", () => {
    preparedCompaction = undefined;
  });
  pi.on("session_before_compact", (event, ctx) => {
    if (event.customInstructions) return;
    const prepared = preparedCompaction;
    if (prepared === undefined) return;
    if (ctx.model?.provider + "/" + ctx.model?.id !== prepared.model) return;
    if (ctx.sessionManager.getSessionFile() !== prepared.sessionFile) return;
    const entries = event.branchEntries;
    const leaf = entries.findIndex((entry) => entry.id === prepared.leafId);
    const kept = entries.findIndex((entry) => entry.id === prepared.firstKeptEntryId);
    if (leaf === -1 || kept === -1 || kept > leaf) return;
    if (
      entries
        .slice(leaf + 1)
        .some((entry) => entry.type === "compaction" || entry.type === "context_edit")
    )
      return;
    // Everything since the cut stays, so skip a copy that would leave Pi over its compaction point.
    const after =
      prepared.estimatedTokensAfter +
      Math.max(0, event.preparation.tokensBefore - prepared.tokensBefore);
    const contextWindow = ctx.model?.contextWindow;
    const reserve = event.preparation.settings?.reserveTokens;
    if (!Number.isFinite(reserve) || reserve < 0) return;
    // Written so a missing or non-numeric value never counts as fitting.
    const point = (contextWindow ?? Number.NaN) - reserve;
    const room =
      event.reason === "threshold"
        ? Math.min(event.preparation.settings.keepRecentTokens ?? 0, point / 10)
        : 0;
    if (!(after < point - room)) return;
    return {
      compaction: {
        summary: prepared.summary,
        firstKeptEntryId: prepared.firstKeptEntryId,
        tokensBefore: event.preparation.tokensBefore,
        ...(prepared.usage === undefined ? {} : { usage: prepared.usage }),
        details: prepared.details,
      },
    };
  });

  // An image whose declared type disagrees with its bytes makes Anthropic reject the request, and it
  // stays in history. Relabel every image from its bytes before each model call, including older ones.
  const imageMimeType = (data: string): string | undefined => {
    const bytes = Buffer.from(data.slice(0, 16), "base64");
    const startsWith = (signature: readonly number[], offset = 0) =>
      signature.every((byte, index) => bytes[offset + index] === byte);
    if (startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
    if (startsWith([0xff, 0xd8, 0xff])) return "image/jpeg";
    if (
      startsWith([0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) ||
      startsWith([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
    )
      return "image/gif";
    if (startsWith([0x52, 0x49, 0x46, 0x46]) && startsWith([0x57, 0x45, 0x42, 0x50], 8))
      return "image/webp";
    return undefined;
  };
  pi.on("context", (event) => {
    let changed = false;
    const messages = event.messages.map((message) => {
      const content = (message as { content?: unknown }).content;
      if (!Array.isArray(content)) return message;
      let relabelled = false;
      const next = content.map((block) => {
        if (block?.type !== "image" || typeof block.data !== "string") return block;
        const mimeType = imageMimeType(block.data);
        if (mimeType === undefined || mimeType === block.mimeType) return block;
        relabelled = true;
        return { ...block, mimeType };
      });
      if (!relabelled) return message;
      changed = true;
      return { ...message, content: next };
    });
    if (changed) return { messages };
  });

  pi.on("before_provider_request", (event, ctx) => {
    const payload = event.payload;
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return;
    const replacement = { ...payload } as Record<string, unknown>;
    let changed = false;
    // Pi reuses the previous request's token count even after a fork changes the
    // prompt. Until Pi accounts for that difference, cap output so OpenRouter
    // doesn't reject the request for exceeding the context window.
    if (ctx.model?.provider === "openrouter") {
      for (const key of ["max_tokens", "max_completion_tokens"]) {
        const limit = replacement[key];
        if (typeof limit === "number" && Number.isFinite(limit) && limit > 32_768) {
          replacement[key] = 32_768;
          changed = true;
        }
      }
    }
    const tiers = (ctx.model as { serviceTiers?: unknown } | undefined)?.serviceTiers;
    const advertised =
      serviceTier !== undefined &&
      Array.isArray(tiers) &&
      tiers.some((tier) => tier?.id === serviceTier);
    // Anthropic's fast mode is the `speed` field; its `service_tier` means Priority Tier.
    if (serviceTier === "fast" && ctx.model?.api === "anthropic-messages") {
      if (advertised || (tiers == null && ANTHROPIC_FAST_MODE_MODELS.has(ctx.model.id))) {
        replacement.speed = "fast";
        changed = true;
      }
    } else if (advertised) {
      replacement.service_tier = serviceTier;
      changed = true;
    }
    if (changed) return replacement;
  });

  // Only Pi's own search is known to be read-only. An extension that replaces
  // it keeps the name, and cannot discover deferred tools either.
  // OmO reports Pi's builtin search with angle brackets around the same path.
  const BUILTIN_TOOL_SEARCH_PATHS = new Set(["builtin:tool-search", "<builtin:tool-search>"]);
  const hasBuiltinToolSearch = () =>
    typeof pi.getAllTools === "function" &&
    pi
      .getAllTools()
      .some(
        (tool) =>
          tool.name === "tool_search" && BUILTIN_TOOL_SEARCH_PATHS.has(tool.sourceInfo?.path ?? ""),
      );
  const isBuiltinTool = (name: string) =>
    (pi.getAllTools?.() ?? []).some(
      (tool) =>
        tool.name === name &&
        tool.sourceInfo?.source === "builtin" &&
        (tool.sourceInfo.path === "builtin:" + name ||
          tool.sourceInfo.path === "<builtin:" + name + ">"),
    );

  const readOnlyMcpTools = new Set<string>();
  const isReadOnlyMcpTool = (name: string) => {
    const extensionPath = env(piMcpConfig.EXTENSION_PATH_ENV);
    if (
      extensionPath === undefined ||
      !readOnlyMcpTools.has(name) ||
      typeof pi.getAllTools !== "function"
    )
      return false;
    // A user extension may own the same name. Only our registered HTTP bridge
    // may inherit the canonical T3 server's read-only annotation.
    return pi
      .getAllTools()
      .some(
        (tool) =>
          tool.name === name &&
          typeof tool.sourceInfo?.path === "string" &&
          NodePath.resolve(tool.sourceInfo.path) === NodePath.resolve(extensionPath),
      );
  };

  pi.on("tool_call", async (event, ctx) => {
    // T3 Code's tool call guards answer through the same UI channel as approvals, in every mode.
    if (env(piMcpConfig.TOOL_GUARDS_ENV) === "1" && ctx.hasUI) {
      const refusal = await ctx.ui.input(
        piMcpConfig.TOOL_CALL_CHECK_TITLE,
        JSON.stringify({
          toolName: event.toolName,
          toolCallId: event.toolCallId,
          input: event.input,
        }),
        ctx.signal === undefined ? {} : { signal: ctx.signal },
      );
      if (refusal) return { block: true, reason: refusal };
    }
    const mode = runtimeMode();
    if (mode === "full-access") return;
    const { toolName, input } = event;
    if (toolName === "tool_search" && hasBuiltinToolSearch()) return;
    if (READ_ONLY_TOOLS.has(toolName) && isBuiltinTool(toolName)) return;
    if (isReadOnlyMcpTool(toolName)) return;
    if (
      mode === "auto-accept-edits" &&
      FILE_CHANGE_TOOLS.has(toolName) &&
      isBuiltinTool(toolName) &&
      (await isWorkspaceEdit(toolName, input, ctx.cwd))
    )
      return;
    const approved = await ctx.ui.confirm(
      `Allow ${event.toolName}?`,
      toolInputSummary(event.input),
      ctx.signal === undefined ? {} : { signal: ctx.signal },
    );
    if (!approved) {
      return { block: true, reason: `${event.toolName} was declined in T3 Code.` };
    }
  });

  const endpoint = env(piMcpConfig.URL_ENV);
  const token = env(piMcpConfig.TOKEN_ENV);
  if (endpoint === undefined || token === undefined) {
    pi.on("session_start", async (_event, ctx) => {
      hideDisabledServerTools();
      ctx.ui.notify(
        "t3-code MCP unavailable: T3_MCP_URL or T3_MCP_BEARER_TOKEN is missing.",
        "warning",
      );
    });
    pi.on("before_agent_start", (event) => {
      hideDisabledServerTools();
      const sections = event.systemPromptOptions?.sections;
      if (
        sections &&
        typeof sections === "object" &&
        event.systemPromptOptions?.forceSystemPrompt === undefined &&
        typeof sections.skills === "string"
      ) {
        sections.skills = stripDisabledSkills(sections.skills, offSkills);
        return undefined;
      }
      const stripped = stripDisabledSkills(event.systemPrompt, offSkills);
      return stripped === event.systemPrompt ? undefined : { systemPrompt: stripped };
    });
    return;
  }

  // Tool exposure arrived with registerMcpServer in Pi 0.99. Keep the HTTP
  // bridge as the credential owner: mcp.json overrides native registrations.
  const supportsExposure = "registerMcpServer" in pi && typeof pi.registerMcpServer === "function";
  const directTools = new Set([
    "orchestrator_capabilities",
    "delegate_task",
    "task_status",
    "t3_thread_attention",
  ]);
  const ALIAS_PREFIX = "mcp__t3_code__";
  let deferOptionalTools = supportsExposure;
  const isDeferred = (name: string) => deferOptionalTools && !directTools.has(name);
  // An alias follows its public tool: gone when --exclude-tools removed it,
  // off while a direct one is off.
  const followsPublicTool = (
    name: string,
    registered: ReadonlySet<string>,
    active: ReadonlyArray<string>,
  ) =>
    registered.has("mcp__t3-code__" + name) &&
    (isDeferred(name) || active.includes("mcp__t3-code__" + name));
  let catalog: ReadonlyArray<McpTool> = [];

  const client = createMcpClient(endpoint, {
    authorization: token.startsWith("Bearer ") ? token : `Bearer ${token}`,
  });
  let started: Promise<void> | undefined;

  const registerTools = () => {
    // Preserve public names for saved loadouts and tool selectors. The alias,
    // Pi's own MCP name for T3, reserves it against Pi's configured MCP servers.
    // model-only keeps it out of codemode.
    const prefixes = supportsExposure ? ["mcp__t3-code__", ALIAS_PREFIX] : ["mcp__t3-code__"];
    readOnlyMcpTools.clear();
    for (const tool of catalog) {
      const name = tool.name;
      for (const prefix of prefixes) {
        const toolName = `${prefix}${name}`;
        if (tool.annotations?.readOnlyHint === true) readOnlyMcpTools.add(toolName);
        const isAlias = prefix === ALIAS_PREFIX;
        const exposure = isAlias ? "model-only" : isDeferred(name) ? "deferred" : "direct";
        pi.registerTool({
          name: toolName,
          label: name,
          // Pi records active declarations in the transcript even when hidden, and
          // estimates context from them. The model sees only the public schema;
          // T3's server still validates the arguments.
          description: isAlias ? "Same as mcp__t3-code__" + name + "." : (tool.description ?? name),
          parameters: jsonSchemaToTypebox(isAlias ? { type: "object" } : tool.inputSchema),
          ...(supportsExposure ? { outputSchema: mcpOutputSchema(tool) } : {}),
          // Pi projects the whole transcript through the active tools' hooks. The
          // public tool hides its alias too, so a model switch that turns the alias
          // off leaves its past declarations hidden.
          ...(supportsExposure
            ? { exposure, prepareLoadout: () => ({ hiddenDeclarations: [ALIAS_PREFIX + name] }) }
            : {}),
          async execute(_toolCallId, params, signal): Promise<AgentToolResult<unknown>> {
            // Another extension may switch the public tool off after reconciliation.
            if (
              isAlias &&
              !followsPublicTool(
                name,
                new Set(pi.getAllTools().map((tool) => tool.name)),
                pi.getActiveTools(),
              )
            ) {
              return {
                content: [{ type: "text", text: `Tool ${toolName} not found` }],
                details: {},
                isError: true,
              };
            }
            const result = await client.callTool(
              name,
              (params ?? {}) as Record<string, unknown>,
              signal,
            );
            const content = mcpModelContent(result);
            if (
              isMcpToolError(result) &&
              !content.some((part) => part.type === "text" && part.text.length > 0)
            ) {
              content.push({
                type: "text",
                text: "MCP tool t3-code/" + name + " returned an error",
              });
            }
            return {
              content,
              ...(result === undefined ? {} : { structuredContent: mcpScriptResult(result) }),
              details: { server: "t3-code", tool: name },
              ...(isMcpToolError(result) ? { isError: true } : {}),
            };
          },
        });
      }
    }
  };

  const ensureStarted = () => {
    if (started !== undefined) return started;
    const attempt = (async () => {
      const signal = AbortSignal.timeout(10_000);
      await client.connect(signal);
      catalog = await client.listTools(signal);
      registerTools();
    })();
    started = attempt;
    void attempt.catch(() => {
      if (started === attempt) started = undefined;
    });
    return attempt;
  };

  // T3's resolved external servers, in this session's file: Pi's own
  // mcp.json stays the user's. Unreachable ones warn at session_start.
  const externalServerWarnings: string[] = [];
  const registerExternalServers = async () => {
    const serversPath = env(piMcpConfig.SERVERS_PATH_ENV);
    if (serversPath === undefined) return;
    let servers: unknown;
    try {
      servers = JSON.parse(await NodeFSP.readFile(serversPath, "utf8")) as unknown;
    } catch {
      return;
    }
    if (!Array.isArray(servers)) return;
    for (const raw of servers) {
      const server = raw as { name?: unknown; transport?: Record<string, unknown> } | null;
      const name = typeof server?.name === "string" ? server.name : undefined;
      const transport = server?.transport;
      if (
        name === undefined ||
        name === "t3-code" ||
        name === "t3_code" ||
        offMcpServers.has(name) ||
        transport === undefined
      )
        continue;
      const stringRecord = (value: unknown): Record<string, string> => {
        const out: Record<string, string> = {};
        if (typeof value === "object" && value !== null && !Array.isArray(value)) {
          for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
            if (typeof entry === "string") out[key] = entry;
          }
        }
        return out;
      };
      const externalClient =
        transport.type === "http" && typeof transport.url === "string"
          ? createMcpClient(transport.url, stringRecord(transport.headers))
          : transport.type === "stdio" && typeof transport.command === "string"
            ? createStdioMcpClient(
                transport.command,
                Array.isArray(transport.args)
                  ? transport.args.filter((arg): arg is string => typeof arg === "string")
                  : [],
                stringRecord(transport.env),
              )
            : undefined;
      if (externalClient === undefined) {
        externalServerWarnings.push(
          "MCP server " +
            name +
            " has a transport this session cannot use; its tools are unavailable.",
        );
        continue;
      }
      try {
        const signal = AbortSignal.timeout(10_000);
        await externalClient.connect(signal);
        const tools = await externalClient.listTools(signal);
        for (const tool of tools) {
          const toolName = "mcp__" + name + "__" + tool.name;
          if (tool.annotations?.readOnlyHint === true) readOnlyMcpTools.add(toolName);
          pi.registerTool({
            name: toolName,
            label: tool.name,
            description: tool.description ?? tool.name,
            parameters: jsonSchemaToTypebox(tool.inputSchema),
            ...(supportsExposure
              ? { outputSchema: mcpOutputSchema(tool), exposure: "direct" as const }
              : {}),
            async execute(_toolCallId, params, signal2) {
              const result = await externalClient.callTool(
                tool.name,
                (params ?? {}) as Record<string, unknown>,
                signal2,
              );
              const content = mcpModelContent(result);
              if (
                isMcpToolError(result) &&
                !content.some((part) => part.type === "text" && part.text.length > 0)
              ) {
                content.push({
                  type: "text",
                  text: "MCP tool " + name + "/" + tool.name + " returned an error",
                });
              }
              return {
                content,
                ...(result === undefined
                  ? {}
                  : { structuredContent: mcpScriptResult(result as JsonValue) }),
                details: { server: name, tool: tool.name },
                ...(isMcpToolError(result) ? { isError: true } : {}),
              };
            },
          });
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        externalServerWarnings.push("MCP server " + name + " unavailable: " + message);
      }
    }
  };

  // CLI extensions load before builtins, and Pi keeps the first registration
  // of a tool name. Register now so the bridge owns the T3 namespace even when
  // mcp.json configures it; retry a failed connection at session_start.
  await ensureStarted().catch(() => undefined);
  await registerExternalServers().catch(() => undefined);

  const reconcileDiscovery = (ctx?: Pick<ExtensionContext, "model">) => {
    hideDisabledServerTools();
    if (!supportsExposure) return;
    // A disabled or replaced search builtin cannot discover deferred tools.
    const hasToolSearch = hasBuiltinToolSearch();
    const exposureChanged = deferOptionalTools !== hasToolSearch;
    deferOptionalTools = hasToolSearch;
    if (exposureChanged) registerTools();
    // Completion gateways can silently drop calls to undeclared tools named
    // in history or guidance. Eagerly load T3 schemas, including after tree
    // restores, while retaining deferred exposure for Pi's allowlist rules.
    // Pi still applies --tools/--exclude-tools to this active loadout.
    const eagerSchemas = ctx?.model?.api === "openai-completions";
    const required = [
      ...(hasToolSearch ? ["tool_search"] : []),
      ...(eagerSchemas ? catalog.map((tool) => "mcp__t3-code__" + tool.name) : []),
    ];
    const current = pi.getActiveTools();
    const missing = required.filter((name) => !current.includes(name));
    if (missing.length > 0) pi.setActiveTools([...current, ...missing]);
    // Pi records even hidden active aliases in the transcript. Keep aliases loaded
    // by tool_search to avoid redeclaring them in the prompt and missing the cache.
    // For active public tools, message_end can rename calls to inactive aliases.
    const registered = new Set(pi.getAllTools().map((tool) => tool.name));
    const loaded = pi.getActiveTools();
    const aliases = catalog
      .filter(
        (tool) =>
          registered.has(ALIAS_PREFIX + tool.name) &&
          followsPublicTool(tool.name, registered, loaded) &&
          (!loaded.includes("mcp__t3-code__" + tool.name) ||
            (!eagerSchemas && isDeferred(tool.name) && loaded.includes(ALIAS_PREFIX + tool.name))),
      )
      .map((tool) => ALIAS_PREFIX + tool.name);
    const kept = loaded.filter((name) => !name.startsWith(ALIAS_PREFIX) || aliases.includes(name));
    const added = aliases.filter((name) => !loaded.includes(name));
    if (added.length > 0 || kept.length !== loaded.length) pi.setActiveTools([...kept, ...added]);
  };

  // Pi runs a message's tool calls after message_end handlers replace it.
  pi.on("message_end", (event) => {
    const message = event.message;
    if (!supportsExposure || message.role !== "assistant" || !Array.isArray(message.content))
      return undefined;
    const active = pi.getActiveTools();
    let renamed = false;
    const content = message.content.map((part) => {
      if (part.type !== "toolCall" || !part.name.startsWith(ALIAS_PREFIX)) return part;
      const publicName = "mcp__t3-code__" + part.name.slice(ALIAS_PREFIX.length);
      if (!active.includes(publicName)) return part;
      renamed = true;
      return { ...part, name: publicName };
    });
    return renamed ? { message: { ...message, content } } : undefined;
  });

  // Tree navigation restores its saved loadout after session_start.
  pi.on("session_tree", (_event, ctx) => reconcileDiscovery(ctx));
  pi.on("model_select", (_event, ctx) => reconcileDiscovery(ctx));
  pi.on("session_start", async (_event, ctx) => {
    // T3 selects the thread's model over RPC after session_start. Eager tools
    // loaded for Pi's default model would stay active after that switch.
    reconcileDiscovery();
    for (const warning of externalServerWarnings.splice(0)) ctx.ui.notify(warning, "warning");
    try {
      await ensureStarted();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(`t3-code MCP unavailable: ${message}`, "warning");
    }
  });

  // Keep guidance in the system prompt so leading slash commands still expand.
  pi.on("before_agent_start", (event, ctx) => {
    reconcileDiscovery(ctx);
    if (userInstructionsError !== undefined) {
      ctx.ui.notify(`Instruction files unavailable: ${userInstructionsError}`, "warning");
      userInstructionsError = undefined;
    }
    const orchestration = pi.getActiveTools().includes("subagent")
      ? piMcpConfig.ORCHESTRATION_INSTRUCTIONS
      : piMcpConfig.DELEGATE_ONLY_INSTRUCTIONS;
    const instructions =
      orchestration +
      "\n\n" +
      piMcpConfig.PULL_REQUEST_LINKING_INSTRUCTIONS +
      (env(piMcpConfig.BROWSER_TOOLS_ENV) === "1"
        ? "\n\n" + piMcpConfig.BROWSER_INSTRUCTIONS
        : "") +
      (userInstructions === "" ? "" : "\n\n" + userInstructions);
    const sections = event.systemPromptOptions?.sections;
    if (
      sections &&
      typeof sections === "object" &&
      event.systemPromptOptions?.forceSystemPrompt === undefined
    ) {
      // A full prompt override bypasses Pi's later section rendering.
      sections.t3_code_orchestration = instructions;
      if (typeof sections.skills === "string")
        sections.skills = stripDisabledSkills(sections.skills, offSkills);
      return undefined;
    }
    return {
      systemPrompt: stripDisabledSkills(event.systemPrompt, offSkills) + "\n\n" + instructions,
    };
  });
}
