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
- If a launch reply is lost, call `t3_thread_list` from the same session with the original `clientRequestId`, project and environment. Use `allProjects: true` for Scratch. An empty list can mean the launch is still in flight. Retrying `t3_thread_launch` can start work if the first request never arrived.
- Pass `projectId` or `threadId` explicitly (or `allProjects: true` on `t3_thread_list`).
- **MCP Events (`io.modelcontextprotocol/events`)**: Bots can poll, stream, or subscribe via HTTPS webhooks (up to 1-hour leases; latest 1,000 milestones buffered in memory) for turn, approval, guest, PR watch, and workflow events. For local webhook testing, set `T3CODE_MCP_WEBHOOK_ALLOWED_HOSTS=localhost,127.0.0.1` on the server.

## Host scripts (`t3 thread`)

On the server machine itself, drive threads directly without OAuth:

```sh
id=$(t3 thread start . "Find why the tests are slow")
t3 thread send "$id" "Now fix it" --wait
t3 thread show "$id"
t3 thread configure "$id" --provider codex --model gpt-5.5
t3 thread queue "$id"
t3 thread list
t3 thread rename "$id" "Slow tests"
t3 thread unsettle "$id"
```

- Pass `--worktree <base-branch>`, `--title` / `--generate-title`, `--provider <id> --model <slug>`, `--option id=value` (e.g. `reasoningEffort=high` for Codex, `effort=high` for Claude), or `-` to read the prompt from stdin.
- `t3 thread send` never interrupts a running turn: a busy thread puts the message at the end of its queue, behind the messages already waiting, and runs it as a turn of its own. With `--json` the answer carries `queuePosition` (1 = next to run, `null` when the thread started the message at once) and `queueLength`. Agents sending through the `t3_thread_send` tool can also pass `mode: "steer"` to add to the running turn or `mode: "restart"` to interrupt it and start over; `mode: "auto"` starts an idle thread, steers a running one and queues otherwise.
- For unattended local delivery, use `t3 thread send "$id" - --request-id "$event" --json`. Keep the destination and a unique key per event with the original input. If the response is lost, retry with the same thread, key and text. The server checks the stored message, its agent attribution and its run before returning the same `messageId` and `runId`. Queue position and run status can change. A receipt confirms storage. Use `--wait` for the result.
- The key belongs to the local machine owner's CLI and destination thread. Use a matching CLI and server. A relay should take its destination from trusted configuration and keep event text on stdin. The key grants no access.
- `t3 thread queue <id>` lists the waiting messages in the order they run, with position, message id, sender thread, time queued, source and the first 120 characters. `t3 thread show --json` lists them after the delivered messages with `state: "queued"`, so a sender that lost the answer to a send finds its message there instead of sending it again.
- `--wait` prints the reply and exits `1` on failure/stop or `2` when waiting for user input. Add `--json` for structured output including the thread ID.
- `t3 thread configure` prints a thread's provider and model. With `--model` (and `--option`), it saves them right away, as the `t3_thread_configure` tool does; `--provider` (or `--instance`) moves the thread to another seat, and without it the thread keeps its own. A busy thread keeps the change pending and the next turn uses it. A running turn blocks a provider change. A thread using Smart routing that stops on an unusable seat (removed, signed out, unpaid) otherwise moves by itself to the next live seat of its group and the model chain.
- External recovery tools can use `t3 thread configure <id> --if-smart-from <observed-instance-id> --instance <target> --model <slug>`. The server checks recovery ownership, the source seat and the thread selection before moving an idle thread. An explicit seat or a pending pick blocks the move. On failure, read the current selection again. Keep the guard on every retry.
- `t3 thread list` shows a thread that asked a question as `needs input`. Answer the question in T3 Code. A CLI send queues a separate turn.

## Run a job on a build host

Jobs run locally by default. For a build or test that can run in a copy of the current Git worktree, use `t3 job run --placement capacity --memory-gib 8 'pnpm test'`. The owning thread receives the result and the path to its log. Agents can request the same placement with `t3_job_start`.

Use `--execution-minutes` for the time a capacity job can run after admission and `--max-minutes` for the overall limit, including its queue wait.

On a Linux server whose trusted build hosts have `remote-run` and `heavy-queue`, set `T3CODE_JOB_REMOTE_QUEUE_HOST` to the fallback build host. T3 uses `heavy-host` to find available capacity and queues on the configured host when capacity is unavailable. Use `T3CODE_JOB_REMOTE_EXCLUDE_HOSTS` to exclude other fleet hosts by name. Capacity placement copies the worktree using `remote-run`, so enable it only for hosts trusted with that worktree's contents.

## Export provider catalogs

Run `t3 providers catalog` to print the running server's cached skill and slash command names as JSON. With `--cwd /path/to/workspace`, instances that discover workspace-specific commands report the cached workspace catalog or a pending state. Add `--refresh-pending` to update pending or stale skill and command catalogs for that workspace. A scan that cannot finish within the request leaves its entry pending.
