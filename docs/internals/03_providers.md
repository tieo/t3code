# Providers

## Choose the integration shape

Generic [ACP](../user/providers-acp.md) follows the spec. No per-agent branches, private APIs or
vendor credential and history readers. Report violations upstream with a minimal transcript and
spec section. Fix misleading T3 permission claims here.

A dedicated driver needs explicit maintainer approval. Precedent grants no exception.
Reserve [ACP flavors](../../packages/provider-acp) for first-party extensions and native
[adapters](../../packages/provider-core/src/server/ProviderAdapter.ts) for non-ACP protocols.
Use `ProviderHost` instead of importing the server. Keep client exports browser and mobile safe.

## Review boundaries

- Isolate caches, sessions and credentials by instance. Strip unconfigured ambient credentials.
  Scope native IDs to session and thread. Route late updates by subagent. Never settle its parent.
- Pass the thread's authenticated T3 MCP server to the provider. Keep turns running if it's unreachable.
- [Shared processes](../../packages/provider-acp/src/server/SharedAcpProcess.ts) must isolate cwd,
  MCP credentials, cancellation and cleanup. Never put thread credentials in shared env.
  Give `agy` a private process for MCP commands because it keeps them alive past session close.
- Expose only permission modes the provider enforces natively. Never emulate a mode by
  auto-answering approvals. Fall back to Supervised if a saved mode disappears.
  Preserve native option IDs and always allow users to decline.
- Advertise only supported capabilities. Plan mode requires plan cards.
  Wait for advertised options. `Default` clears model selection.
- Keep probes passive. Never start MCP, hooks or login in background checks. Update only proven
  installer-owned binaries. Keep uploads outside the workspace.
- Gate Stop on the provider's turn-start signal. Settle pending tools, subagents and requests
  on every exit. Check pending work and listening servers before recycling a process.
- Report quota and rate limits as `usage_limit` with the reset time when known. A limit reported while opening a session goes on `ProviderAdapterOpenSessionError.usageLimit`, so the run stops on the limit instead of retrying the open. An automatic send fails on its limit before any session opens when usage readings under 15 minutes old prove its model spent until a known reset; a person's send always tries the seat.
- Bump `updatedAt` on every [manifest](../../apps/server/src/provider/model-manifest.json) edit.
  Replay real recordings through orchestration. Register every adapter in `adapterContract`.
- An instance behind a gateway with a restricted catalog can set `modelAllowlist` on its `providerInstances` entry. The slugs restrict discovered and cached models across launches and refreshes. The driver still supplies each model's metadata.

- **Instructions T3 adds.** Put session-invariant text (orchestration guidance, the user's
  `agentInstructionFiles`) in the harness's system prompt or developer channel where it has one;
  otherwise send it with the first prompt and again after compaction. Respect per-entry caps: Codex
  truncates `additionalContext` values over 4,000 bytes, and Claude Code replaces a hook's
  context over 10,000 characters (as on `SubagentStart`, which carries them to native subagents)
  with a 2 KB preview, so long text is split into sections. The
  user's files are read at native session start and skipped when the provider already loads the
  same real path itself; each harness's own files are declared in
  [userInstructions.ts](../../packages/provider-core/src/server/userInstructions.ts), listing only
  files it loads unconditionally so a declaration can cause a duplicate but never a missing file.

## Network failures resume on their own

- `makeProviderFailure` classifies a failure as `network` from its text and code (`isNetworkFailure` in `packages/shared`), so every adapter gets it without its own hook, and an adapter's own `usage_limit`, `permission_error` or `validation_error` is never overridden. Only transport failures count: any HTTP answer (401, 429, 502, 503, 504) means the provider was reached, and a retry after the connection returns cannot help it. Codex classifies `responseStream*` and `httpConnectionFailed` without an HTTP status itself.
- `NetworkRecoveryWorker` resumes the latest failed run by sending the check-before-repeat prompt as a plain follow-up turn once a probe (DNS plus TCP 443 to the driver's API host) passes. It is not a native resume: a provider that cannot resume a failed turn without a new message would fail it. The probe never spends a model turn.
- An attempt is a failed probe or a sent resume, stored per thread in `orchestration_v2_network_resumes` before the send, so a restart neither repeats nor forgets one. Its info item carries no eta: an overdue eta makes the info reactor wake the thread.
- Usage-limit failures stay with `UsageLimitRecoveryWorker`; the two workers read disjoint failure classes.

## Hook text records

Every text a hook puts in front of a model becomes one `hook_text` turn item (event, command, byte
size, sha256; the text itself only under `T3CODE_RECORD_HOOK_TEXT=1`, and never on the wire or in
agent reads). It is telemetry for cost monitoring. Where T3 injects the text itself, the shared
`HookTextRecorder` writes it, so every provider is covered without an adapter change: turn end
hooks (`TurnEndCheckReactor`) and pre-tool guard refusals (`ToolCallPolicy`, which every adapter
with guards calls). Hooks a provider runs itself are recorded only where the adapter can read them:

| Provider                                                   | Readable                                            | Source                                                                             |
| ---------------------------------------------------------- | --------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Codex                                                      | context, feedback and stop text of every hook event | `hook/completed` notifications                                                     |
| Claude                                                     | blocking Stop hook feedback, SessionStart output    | SDK stream (`includeHookEvents` is off, so other events' outputs are not reported) |
| ACP agents (Kiro, fx, Cursor, generic), OpenCode, Pi, Muse | nothing from their own hooks                        | the protocols report no hook output                                                |
