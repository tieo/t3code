# Outside agents

To let another app control T3 Code, run **Use T3 Code in another app (MCP)** from the command palette. For the reverse direction see [MCP servers and skills](./tools.md).

**Access covers the environment.** A project ID selects a target without restricting access to it. Don't authorize a client that should only see one project.

Enable [T3 Connect](./remote-access.md) for cloud assistants. Copy **MCP URL** in **Settings → Sharing & access** or run `t3 mcp url` on the host. OAuth needs HTTPS or localhost.

## CLI clients and ChatGPT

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

Call `t3_thread_launch` with a `title`, a `message` and either `projectId` or `scratch: true`. Include a unique `clientRequestId` for recovery. Follow up with `t3_thread_wait` or `t3_thread_read`. Outside agents can't be woken automatically.

If a launch reply is lost, call `t3_thread_list` in the same session and environment before retrying. Pass the original `clientRequestId` and `projectId`. For Scratch, replace `projectId` with `allProjects: true`.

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
- `t3 thread configure` prints a thread's provider and model. `configure` changes the next turn's model; with `--model` (and `--option`) it saves them right away, as the `t3_thread_configure` tool does. Wait for idle before switching providers. `--provider` (or `--instance`) moves the thread to another seat, and without it the thread keeps its own. A busy thread keeps the change pending and the next turn uses it; a running turn blocks a provider change. A thread stopped by an unusable seat (removed, signed out, unpaid) otherwise moves by itself to the next live seat of its group and the model chain.
- `send` answers a pending question. Use `--fresh` for a new session after answering; with `--fresh` it exits with an error until the question is answered. Literal `/clear` here sends text.
- `t3 thread settle` moves a finished thread out of the active list, as Settle does in the app. A new message brings it back, or run `t3 thread unsettle`.
- `t3 thread show --json` gives each message `createdBy` (`user`, `agent`, or `system`), `creationSource`, and `senderThreadId`. `creationSource` records how the message reached the thread (`web`, `mobile`, `mcp`, `provider`, or `server`). For messages sent from the composer, the web and desktop apps use `web` and the mobile app uses `mobile`. The Nitro mobile trial uses `mobile` for new chats and `web` for follow-ups. `mcp` covers sends from another thread, an outside agent, or a `t3 thread` command. A person's answer to an agent's question can have `creationSource` set to `server`. A `null` `createdBy` or `creationSource` means that detail is unknown. A `null` `senderThreadId` means no thread on this machine is recorded as the sender. A sender on a linked machine is not shown.

## Run a job on a build host

Jobs run locally by default. For a build or test that can run in a copy of the current Git worktree, use `t3 job run --placement capacity --memory-gib 8 'pnpm test'`. The owning thread receives the result and the path to its log. Agents can request the same placement with `t3_job_start`.

Use `--execution-minutes` for the time a capacity job can run after admission and `--max-minutes` for the overall limit, including its queue wait.

On a Linux server whose trusted build hosts have `remote-run` and `heavy-queue`, set `T3CODE_JOB_REMOTE_QUEUE_HOST` to the fallback build host. T3 uses `heavy-host` to find available capacity and queues on the configured host when capacity is unavailable. Use `T3CODE_JOB_REMOTE_EXCLUDE_HOSTS` to exclude other fleet hosts by name. Capacity placement copies the worktree using `remote-run`, so enable it only for hosts trusted with that worktree's contents.

## Export provider catalogs

Run `t3 providers catalog` to print the running server's cached skill and slash command names as JSON. With `--cwd /path/to/workspace`, instances that discover workspace-specific commands report the cached workspace catalog or a pending state. Add `--refresh-pending` to update pending or stale skill and command catalogs for that workspace. A scan that cannot finish within the request leaves its entry pending.
