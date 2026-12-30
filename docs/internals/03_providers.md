# Providers

Provider protocols, account ownership, permissions, and capabilities belong at the
[adapter boundary](../../packages/provider-core/src/server/ProviderAdapter.ts). Orchestration and
clients read declared capabilities, never provider names.

## Identity and integration shape

- **App IDs are primary; provider IDs are refs.** Never match native provider IDs globally without
  provider/session/thread scope, and never let child provider turn completions close a parent run.
- **Route by provider instance, not driver kind.** Session state, catalogs, and credentials belong
  to a provider instance so two accounts on the same driver cannot share mutable state. Strip
  ambient credentials the instance did not configure.
- **Strict ACP compliance for non-first-party agents.** Generic
  [ACP Registry](../user/providers-acp.md) and local ACP commands follow the ACP specification
  strictly—never deviate from the spec or add agent-id checks, vendor extensions, or
  driver-specific workarounds in the shared ACP adapter for non-first-party agents. If an upstream
  ACP agent deviates from or lacks part of the spec, let orchestration degrade through capabilities
  rather than special-casing it here. Dedicated ACP flavors (over `packages/provider-acp`) are
  reserved for first-party drivers that need behavior outside the ACP spec; native
  `ProviderAdapter` adapters are only for non-ACP protocols.
- **Package boundaries.** Providers live in `packages/provider-<name>` (see
  [Pi](../../packages/provider-pi) as reference). Server code imports only
  `@t3tools/provider-core/server/*`, contracts, and shared, reaching host capabilities through
  `ProviderHost` rather than `apps/server`. Client definitions (`./client`) must stay browser- and
  React Native-safe.

## Choose the integration shape

The generic ACP integration excludes per-agent branches, private vendor RPC or HTTP calls, and
readers for a vendor CLI's credentials or history. A dedicated driver requires a maintainer's
explicit decision to own that integration. Existing exceptions establish no precedent.

Decline workarounds for agents that violate the ACP spec and ask the author to file an issue with
the agent's maintainer, including a minimal protocol transcript and the relevant spec section.
Missing portable capabilities belong upstream in ACP. Vendor-neutral primitives, including shared
ACP text generation and user-hosted HTTP quota sources, are welcome.

A misleading permission guarantee in T3 is a T3 bug. Correct the shared behavior so the capability
and permission claims match what the protocol can enforce.

## Honest capabilities and permissions

- **Declare only what the provider actually supports.** Turn off fork, rollback, steering, or
  subagent capabilities the provider lacks so orchestration degrades cleanly (for example, portable
  context handoff for forks). A capability left enabled that fails at runtime is a bug.
- **Never emulate missing permission modes.** Expose only modes the provider enforces natively; do
  not fake a mode by auto-answering approvals in T3. Unoffered stored modes fall back to Supervised.
  Pass native approval and question option IDs through unchanged, and ensure every request can be
  declined.
- **Hide plan mode unless it produces proposed-plan cards.**
- **Startup phases come from real signals.** An adapter reports the step a starting turn is on as
  `startupPhase` on its provider session, and only when the protocol says so: a notification or an
  awaited request with one meaning, never a timer. Clear it the moment the provider can be doing
  something else. Clients show it until the run's first output. A session that serves several
  threads names the one it describes with `startupPhaseThreadId`.
  Before a turn opens, even before the server has the send, clients show "Starting" only when the
  session is not live or reports a phase. A live session with no process reports `launch` while no
  turn is open; an open turn, even one being stopped, would read it as starting.
  Nothing an adapter emits during `openSession` is visible, because the session is not attached yet.
  Turn start republishes `runtime.providerSession`, so a phase that spans it must be on that record.
- **Reject conversation rollback before touching files** when the provider cannot roll back its
  conversation (see [checkpoints](./01_architecture.md#turn-completion-and-checkpoints)).

## Process, setup, and security boundaries

- **Health checks must stay passive.** Background status and model probes must never open a session
  that starts MCP servers, runs hooks, or launches a login flow. Reserve heavier probes for explicit
  refresh or setup.
- **A shared agent process carries nothing of one thread.** Threads of one Antigravity instance use
  one `agy` through [`SharedAcpProcess`](../../packages/provider-acp/src/server/SharedAcpProcess.ts),
  which gives each thread's runtime a connection that looks like a private child. Anything only one
  thread may see, such as its MCP credential, stays out of the process environment and reaches the
  commands of that thread's session instead. Share only an agent proven to keep the sessions of one
  process apart: MCP headers, working directory, cancel, and `session/close` ending the session's
  background work. `agy` keeps the MCP commands it starts until it exits, so a thread that needs one
  gets its own process.
- **Updates run only through a provably owning installer.** Prove ownership from the resolved
  executable path (or use a self-updater that checks its own install); leave ambiguous, pinned, or
  read-only installs (such as Nix) manual-only.
- **Attachments stay outside the project workspace.** Never copy uploads into the project tree to
  bypass a provider's sandbox or approval rules.
- **T3 MCP tools.** Inject the thread's authenticated MCP server so agents can reach T3 tools, and
  keep turns working if that server is unreachable.

## Model manifest

An instance behind a gateway with a restricted catalog can set `modelAllowlist` on its
`providerInstances` entry. The slugs restrict discovered and cached models across launches and
refreshes. The driver still supplies each model's metadata.

The bundled [`model-manifest.json`](../../apps/server/src/provider/model-manifest.json) enables
offline startup while remote fetches from `main` update metadata between releases. A bundled
manifest outranks the cached remote copy by `updatedAt`, so **bump `updatedAt` on every edit**.
Declare broken-version minimums in the manifest policy rather than as driver constants. Test catalog
and adapter semantics with synthetic model names so adding a model never requires duplicating config
in tests.

## Cross-provider traps and testing

Prove adapter behavior with replay fixtures recorded from the real provider and replayed through the
real orchestrator, adapter, and projections. Hand-written protocol frames guess at wire behavior; use
unit tests for pure logic and failure paths a real provider cannot trigger on demand. Drive new
adapter tests through `@t3tools/provider-testing/adapterHarness`, wire every `ProviderAdapter`
into `@t3tools/provider-testing/adapterContract` for shared lifecycle and fault conformance, and
reuse `@t3tools/provider-acp/testing` (`makeAcpContractDriver`, `AcpScript`) across ACP flavors
instead of copying runtime stubs or JSON-RPC frame builders.

Traps that have broken multiple adapters:

- **Lazy config advertisement.** Providers often advertise options only after a session opens or a
  model runs. Wait for advertisement before applying settings, and skip unoffered stored options
  rather than failing.
- **`"Default"` is a sentinel, not a model ID.** Never send it to a provider; clear or reset the
  session's model selection instead.
- **Early Stop.** Cancelling before the provider registers the prompt can be ignored or strand a
  session. Gate cancellation on the provider's turn-started signal.
- **Work outliving a turn.** Background tasks, subagents, and provider-initiated continuations can
  report after T3's turn settles. Route subagent updates by subagent (not active run), request
  continuations when needed, and report pending background work so idle cleanup does not kill the
  session. A detached server the agent started, such as a dev server or a database, also ends with the
  provider process (a shared one ends with its last thread), and no provider reports it. Check for a listening one before any optional
  process replacement.
- **Terminal settlement.** Every terminal path (completion, Stop, provider error, process exit) must
  settle open tool calls, subagents, and pending requests.
- **Usage limits.** Classify quota/rate-limit errors as `usage_limit` (with reset time when
  available) rather than generic failures. A limit reported while opening a session goes on
  `ProviderAdapterOpenSessionError.usageLimit`, so the run stops on the limit instead of
  retrying the open. An automatic send fails on its limit before any session opens when usage
  readings under 15 minutes old prove its model spent until a known reset; a person's send
  always tries the seat.
- **Symlinked workspaces.** Test symlinked paths (such as macOS `/tmp`); providers that compare
  canonical paths break if cwd handling disagrees.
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
