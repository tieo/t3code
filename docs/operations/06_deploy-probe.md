# Deploy probe

`t3 probe` checks that a running server still serves its clients after a deploy. It goes the
way the web and mobile clients go: HTTP and a ticketed WebSocket under a bearer session, then
one thread whose turn runs on a real provider, then the thread's deletion. A server that starts
but cannot sign a client in, open a socket or run a turn fails it.

## One-time credential

The probe signs in with a session of its own that holds only `orchestration:read` and
`orchestration:operate`, the two scopes it uses. Mint it once on the server's host, as the
server's OS user and with the server's home:

```sh
T3CODE_HOME=<server home> t3 auth session issue \
  --scope orchestration:read --scope orchestration:operate \
  --label "deploy probe" --ttl 3650d --token-only
```

Keep the printed token in the host's credential store. It appears in Settings under Sharing &
access as "deploy probe", where revoking it ends it. Pass it as `T3CODE_PROBE_TOKEN` or in a
file named by `--token-file`, never on the command line, where other users see it.

## Running it

```sh
T3CODE_PROBE_TOKEN=<token> t3 probe --origin http://127.0.0.1:<port>
```

`--origin` is the address clients use. The turn runs on `--provider claudeAgent --model
claude-haiku-5-5` unless given others. The probe keeps an archived project named "T3 Code
probe" with its folder at `--workspace` (default `~/.cache/t3code-probe` in the server's home),
creates it when it is missing, and deletes its thread whether the turn passed or not. A probe
killed before that leaves the thread behind; the next probe deletes probe threads older than
15 minutes, so two probes at once never delete each other's.

Each step prints one line with its time, and a failure prints the step and one line of cause
on stderr:

| Exit | Meaning                                                                         |
| ---- | ------------------------------------------------------------------------------- |
| 0    | Every step passed.                                                              |
| 2    | connect: no HTTP answer, a protocol the probe does not speak, or no WebSocket.  |
| 3    | auth: no token, or the server refuses it or its scopes.                         |
| 4    | create: the probe project or the thread could not be created.                   |
| 5    | turn start: the run did not start.                                              |
| 6    | reply: the run failed, asked for an approval, or ended without assistant text.  |
| 7    | cleanup: the turn passed but the thread could not be deleted.                   |
| 10   | The provider is at its usage limit. T3 answered; the provider refused the turn. |
| 1    | The command itself failed, for example an unknown flag.                         |

A healthy server passes in 5 to 10 seconds, most of it the model's reply. Every step has a
bound at least eight times its slowest measured time, so a server that stops answering fails
the step it stopped in, and the whole probe ends within two and a half minutes.

The fork release runs the same probe in its archive smoke test, against the built archive
serving a throwaway home, on the free replay agent instead of a paid provider.
