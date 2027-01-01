# Server updates

The [launcher](../../apps/server/src/serviceLauncher.ts) alone writes durable service state.
Remote updates replace the child only. Preflight exact staged versions against the running
launcher's advertised behavior. A unit file or protocol version cannot tell you whether
migration progress extends its trial deadline. Keep local `t3 update --yes` outside T3 available
without that deadline.

## Commit and rollback

- Persist pending intent before shutdown. Require space for a SQLite snapshot. A live clone needs
  WAL protection and validation against the stopped database. Fall back to an offline copy.
  Never overwrite a published snapshot on retry. Attachments are outside rollback.
- Report prepared only after migrations, dependency acquisition and binding. Gate work until
  durable launcher commit. An accepted RPC is pending. Match the update ID on reconnect.
  Desktop must return the prepare token before stopping its own backend.
- Stop failed trials before restoring. Never overwrite a file another reader holds.
  Restore under SQLite's exclusive lock or replace via a new file when readers remain.
  Retry disk exhaustion inside the launcher to avoid exhausting service restart limits.
  Retain the snapshot across restarts until the outcome is recorded.

## Interrupted work

Retire lost-process effects before admitting work. Continue from the durable outbox only after
activation. Bound consecutive crash recoveries. Never auto-resume archived, settled, snoozed,
user-stopped turns or those awaiting approval, a question response or a secret.

- On SIGTERM under systemd, the server hands over agent scopes whose processes left the agent CLI's
  session (Claude's background shells, which write to a task output file): it kills only the CLI's
  session, records the scope in `agent-handover.json`, and the next server adopts the still populated
  scopes instead of stopping the owned slice. The jobs sweep wakes the thread once the scope empties,
  naming the output files; the exit status is unknown since the shell was not T3's child. Shells tied
  to a PTY or pipe the provider owns (Codex terminals, ACP client terminals) still die with it, as
  does everything on a crash.
- T3 jobs (`t3_job_start`, `t3 job run`) run in a detached runner, which a restart leaves running;
  whichever server sees the job end wakes its thread once, keyed by the job's command id so a second
  server never repeats it.
