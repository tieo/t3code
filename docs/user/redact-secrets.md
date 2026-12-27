# Remove a leaked secret from history

A password or token that ends up in a prompt or in command output is kept in thread history,
search and the agent's own session files. `t3 redact` replaces it with `[redacted]` in all of them.

T3 already hides strings shaped like common tokens, keys and passwords in commands and tool output,
before showing or saving them. It goes by shape, so a secret that looks like ordinary text is not
recognised, and the agent's own session files keep it. Use `t3 redact` for those.

Rotate the secret first. It has already been sent to the model provider.

1. Quit T3 Code, or stop the server (`t3 service stop`). Close agent CLIs running in terminals.
2. On that machine, as the user that runs the server, run `t3 redact` and paste the value at the
   hidden prompt. To remove several values in one pass, pipe them in, one per line:
   `t3 redact < file`, then delete the file.
3. Start the server again.

If the server uses another data directory, add `--base-dir <path>`. Add `--also <path>` for backups
or copies kept elsewhere. To redact a whole message or tool output without typing anything, use
`t3 redact --item <id>`.

The command lists any file that still holds the value and then exits with an error.

It does not change:

- git checkpoints in your repositories, if a file containing the secret was committed to one
- sign-in files of providers and the T3 secret store
- other servers that received a copy of the thread; run it there too
- drafts and prompt history stored on your phone or browser
