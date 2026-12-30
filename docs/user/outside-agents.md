# Outside agents

Connect external agents (Claude Code or Codex in your terminal, ChatGPT, or any OAuth-capable MCP client) to your T3 Code environment over MCP to read projects/threads, launch and message threads, and monitor events.

## Quick setup

Open the command palette (`Cmd/Ctrl+K`) and run **Use T3 Code in another app (MCP)** (or open **Settings → Sharing & access**), pick your app, and follow the prompts.

- Cloud assistants (like ChatGPT or Claude) require **T3 Connect** enabled on the environment.
- To also reach other machines through the same connection, [link them](./remote-access.md#link-another-environment).
- On a headless host, run `t3 mcp url` to print the running server's MCP endpoint. Use `t3 mcp url --json` to also see whether the URL uses T3 Connect.
- To copy the raw MCP endpoint (`https://<environment-address>/mcp`) of the machine you are on, use **MCP URL** in **Settings → Sharing & access**: it is the T3 Connect address when the tunnel is on, otherwise a `localhost` or `https://` address. For a saved remote environment, open its menu in **Settings → Environments → Copy MCP URL**. OAuth requires `https://` or `localhost` (plain `http://` LAN/Tailscale addresses cannot complete OAuth).

### CLI clients and ChatGPT

- **Claude Code**:
  ```sh
  claude mcp add --transport http t3 https://<environment-address>/mcp
  claude mcp login t3   # add --no-browser on headless hosts
  ```
- **Codex**:
  ```sh
  codex mcp add t3 --url https://<environment-address>/mcp
  codex mcp login t3    # add --no-browser on headless hosts
  ```
- **ChatGPT / other OAuth MCP clients**: Add a custom remote MCP server pointing to `https://<environment-address>/mcp` with **OAuth** authentication (no client ID or secret needed).

## Approve access and permissions

The first time an outside agent connects, approve its sign-in page (via your T3 Connect account, an already-authorized browser, or a one-time pairing code from **Settings → Sharing & access** / `t3 auth pairing create`).

- **Read only**: Inspect projects, threads, providers, and models.
- **Supervised → Full access**: Also launch, message, and stop threads up to the granted permission mode. Managing [workflow runs](./workflows.md) or using approval-skipping agent modes requires **Full access** (or your policy's maximum mode).
- Sign-ins last **30 days**; revoke anytime in **Settings → Sharing & access**.

## Available tools and limits

Tools that act as a running T3 thread (`delegate_task`, `create_threads`, `request_secret`, `html_render`, `preview_*`, `device_*`, `t3_worktree_handoff`) only work for agents running **inside** T3 Code.

- Use `t3_thread_launch` + `t3_thread_wait` / `t3_thread_read` to run and follow work.
- T3 Code can't wake an outside agent when a run ends. The launch reply tells the agent how to wait for the run and any work it delegated. If you only want the thread started, or want the agent to stop waiting after a set time, say so.
- If a launch reply is lost, call `t3_thread_list` from the same session with the original `clientRequestId`, project and environment. Use `allProjects: true` for Scratch. An empty list can mean the launch is still in flight. Retrying `t3_thread_launch` can start work if the first request never arrived.
- Pass `projectId` or `threadId` explicitly (or `allProjects: true` on `t3_thread_list`).
- **MCP Events (`io.modelcontextprotocol/events`)**: Bots can poll, stream, or subscribe via HTTPS webhooks (up to 1-hour leases; latest 1,000 milestones buffered in memory) for turn, approval, guest, PR watch, and workflow events. For local webhook testing, set `T3CODE_MCP_WEBHOOK_ALLOWED_HOSTS=localhost,127.0.0.1` on the server.

## Host scripts (`t3 thread`)

On the server machine itself, drive threads directly without OAuth:

```sh
id=$(t3 thread start . "Find why the tests are slow")
t3 thread send "$id" "Now fix it" --wait
t3 thread send "$id" "Start over: review the diff" --fresh
t3 thread show "$id"
t3 thread configure "$id" --provider codex --model gpt-5.5
t3 thread queue "$id"
t3 thread settle "$id"
t3 thread list
t3 thread rename "$id" "Slow tests"
t3 thread unsettle "$id"
```

- Pass `--worktree <base-branch>`, `--title` / `--generate-title`, `--provider <id> --model <slug>`, `--option id=value` (e.g. `reasoningEffort=high` for Codex, `effort=high` for Claude), or `-` to read the prompt from stdin.
- Without `--worktree`, a thread starts where the project's new threads do by default. Pass `--local` to start it in the project folder even when that default is a new worktree.
- `t3 thread send` never interrupts a running turn: a busy thread puts the message at the end of its queue, behind the messages already waiting, and runs it as a turn of its own. With `--json` the answer carries `queuePosition` (1 = next to run, `null` when the thread started the message at once) and `queueLength`. Agents sending through the `t3_thread_send` tool can also pass `mode: "steer"` to add to the running turn or `mode: "restart"` to interrupt it and start over; `mode: "auto"` starts an idle thread, steers a running one and queues otherwise.
- `t3 thread queue <id>` lists the waiting messages in the order they run, with position, message id, sender thread, time queued, source and the first 120 characters. `t3 thread show --json` lists them after the delivered messages with `state: "queued"`, so a sender that lost the answer to a send finds its message there instead of sending it again.
- `--wait` prints the reply and exits `1` on failure/stop or `2` when waiting for user input. Add `--json` for structured output including the thread ID.
- `t3 thread configure` prints a thread's provider and model. With `--model` (and `--option`), it saves them right away, as the `t3_thread_configure` tool does; `--provider` (or `--instance`) moves the thread to another seat, and without it the thread keeps its own. A busy thread keeps the change pending and the next turn uses it. A running turn blocks a provider change. A thread stopped by an unusable seat (removed, signed out, unpaid) otherwise moves by itself to the next live seat of its group and the model chain.
- To start a fresh provider session in the same thread, pass `--fresh` to `t3 thread send`. The composer's `/clear` does not work here: `t3 thread send` passes it to the provider as ordinary message text.
- `t3 thread list` shows a thread that asked a question as `needs input`. `t3 thread send` answers that question instead of queuing a new turn. With `--fresh` it exits with an error until the question is answered.
- `t3 thread settle` moves a finished thread out of the active list, as Settle does in the app. A new message brings it back, or run `t3 thread unsettle`.
- `t3 thread show --json` gives each message `createdBy` (`user`, `agent`, or `system`), `creationSource`, and `senderThreadId`. `creationSource` records how the message reached the thread (`web`, `mobile`, `mcp`, `provider`, or `server`). For messages sent from the composer, the web and desktop apps use `web` and the mobile app uses `mobile`. The Nitro mobile trial uses `mobile` for new chats and `web` for follow-ups. `mcp` covers sends from another thread, an outside agent, or a `t3 thread` command. A person's answer to an agent's question can have `creationSource` set to `server`. A `null` `createdBy` or `creationSource` means that detail is unknown. A `null` `senderThreadId` means no thread on this machine is recorded as the sender. A sender on a linked machine is not shown.

## Run a job on a build host

Jobs run locally by default. For a build or test that can run in a copy of the current Git worktree, use `t3 job run --placement capacity --memory-gib 8 'pnpm test'`. The owning thread receives the result and the path to its log. Agents can request the same placement with `t3_job_start`.

Use `--execution-minutes` for the time a capacity job can run after admission and `--max-minutes` for the overall limit, including its queue wait.

On a Linux server whose trusted build hosts have `remote-run` and `heavy-queue`, set `T3CODE_JOB_REMOTE_QUEUE_HOST` to the fallback build host. T3 uses `heavy-host` to find available capacity and queues on the configured host when capacity is unavailable. Use `T3CODE_JOB_REMOTE_EXCLUDE_HOSTS` to exclude other fleet hosts by name. Capacity placement copies the worktree using `remote-run`, so enable it only for hosts trusted with that worktree's contents.

## Export provider catalogs

Run `t3 providers catalog` to print the running server's cached skill and slash command names as JSON. With `--cwd /path/to/workspace`, instances that discover workspace-specific commands report the cached workspace catalog or a pending state. Add `--refresh-pending` to update pending or stale skill and command catalogs for that workspace. A scan that cannot finish within the request leaves its entry pending.
