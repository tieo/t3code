# Remote environments

Verify environment identity before sending credentials. Routes and repository matches are hints.
Never downgrade HTTPS or fall back to loopback. Changing the route set revokes PR routing trust.
Reordering preserves it. Keep [identity repair state](../../apps/server/src/environment/ServerEnvironment.ts)
across competing initializers.

## Peer links

- [Peer calls](../../apps/server/src/peer/PeerLinks.ts) intersect `T3-Mode-Limit` with the target's grant.
  Namespace retry keys by caller because callers share one target session.
- Below Full access, preserve [linkOrigin](../../apps/server/src/mcp/linkOrigin.ts) through forks,
  children and spawns. Only same-origin threads may be changed. No project, settings, schedule
  or link changes. Skip setup and layout commands. Refuse launches requiring a layout.
  Even Full access needs [layout approval](04_environment-auth.md#non-standard-principals).
- Keep thread relay read-only. Only Full access can mint client pairing on the target.
  Enforce it there. Keep pairing human-triggered and check every delegated scope for new links.

- **The receiving side owns the link's level.** A link's token is never reissued, so the level it
  was paired at sits in the session row as well as the token's claims, and the row wins: changing
  it in Sharing & access (or `t3 auth session access`) takes effect on the link's next request. The
  linking side keeps a copy only to show and to skip calls the peer would refuse; it refreshes it
  from `T3-Link-Access` on every `/mcp` answer and from the link's own session when listing.
  Threads a link already started keep the `linkOrigin` level they were stamped with.

## Route traps

- Hosted pairing keeps the secret in the fragment and strips it from history.
- Chromium ignores PAC for loopback. Remote previews need fixed SOCKS5, renderer-issued media
  tickets per connection and no direct fallback. Tunnel loopback only, never link-local.
  Both listeners must verify the local OS user on Linux and macOS. Windows lacks that check.
- [SSH cleanup](../../packages/ssh/src/tunnel.ts) stops only servers it launched.
  Negotiate capabilities across versions. See [updates](07_server-updates.md).

## Moving a thread back over a private link

A linked thread's stream stays read-only. An operator on the linking environment can accept a
proposal addressed to it through [ThreadPull](../../apps/server/src/peer/handoff/ThreadPull.ts).
The source checks the full-access peer session on every request and binds the move to that
session, proposal and project. The destination keeps the approved model locally.

The destination journals its decision before asking the source to freeze the thread. Only the
destination can settle that move. The source's ordinary push recovery must leave it alone, even
if a reverse link later appears. A lost acknowledgement replays the receipt, and an uncertain
import keeps the source frozen until the destination can confirm the local write.

## Messages back to the environment that linked this one

An environment that was linked (the work laptop) can send to threads of the one that linked it (home)
with no credential for it and no session of its own there, because the link only ever goes one way:
the linking side dials, and the linked side holds a session row for it, never an address or token.
So the messages travel by **pull**: the linked side queues them in
[`LinkerOutbox`](../../apps/server/src/peer/LinkerOutbox.ts), and the linking side's
[`LinkerInbound`](../../apps/server/src/peer/LinkerInbound.ts) fetches and answers them over the link
it already holds. Never add a path where the linked side calls the linking side.

- **Off by default, and only for named threads.** A message from another machine enters a thread as an
  agent's message, which may run in full access. Turning a link's switch on needs a non-empty thread
  list; an empty list refuses everything, even with the switch on. Every refusal reaches the sender
  with its reason.
- **The linking side decides, the linked side only carries.** Which environment sent a message is the
  link it came over, and its label is the linking side's own name for that link, taken once when the
  link is made and never refreshed from what the peer answers, never what the message claims. The
  receiving agent reads it as "not the user" through the existing linked-sender note. Providers parse
  `$skill` mentions anywhere in a prompt (the sender note does not hide them) and an agent CLI may run
  a slash command found anywhere, so the text is quoted before it is delivered: a zero width space
  after every mention's sigil, a word joiner after every slash command's slash (`linkedText.ts`), and
  a text that opens like a command also gets a neutralising line. Amounts such as `$5` are not
  mentions and stay as written. Every other laptop-supplied field (ids, sender name) is bounded or
  refused before it is stored or shown.
- **The sender never picks how it lands.** Every message is delivered as `queue`: it never interrupts
  or steers a running turn. A listed thread in any mode but supervised (`approval-required`) acts
  without asking, so it takes nothing until its user confirmed that for the thread. A link delivers at
  most 200 messages a day, and `t3 environment inbound` writes the table past the server's access
  check, so it refuses to change the switch or the list in an agent's shell or without a terminal.
- **A hostile linked machine costs bounded work.** Nothing from a link that is not accepting is
  looked at, a pull reply is read for at most 10 messages and 1 MiB, refusals share one audit row a
  minute, a search is at most 500 characters, reads titles only and is capped at 500 a day, and pulls
  that bring only replays or refusals back off up to 30 s.
- **Residual risk: the linker's id is self-claimed.** The id a link's session carries for the
  environment that made it comes from the unauthenticated client registration and is gated only by
  the owner approving the link; a session claiming another environment's id can take its queue.
  Nothing on the linking side is exposed to this, and the link detail shows the id the link answers as.
- **Idempotent on both sides.** The queue row id is the retry key; the receiving side logs each handled
  id, so a lost answer or a re-pull never delivers twice. A revoked link rejects what was queued, and a
  retry of a queued send still reads how it ended.

## Forwarded linked environments

An environment forwards each machine it links to under
[`/peers/<environmentId>/`](../../apps/server/src/peer/PeerEnvironmentForward.ts) on its own origin, so
a client that reaches only it (a phone on the public address, a laptop through a tunnel) still
connects to those machines as environments of its own. Clients try the linked machine's own
addresses first and pair at the forward only when none answers.

- **Two sessions, never one credential reused.** The client pairs with the forwarding environment
  at that path and holds a session of the forwarding environment, which authenticates every
  forwarded request. The forwarding environment calls the linked one with a client session of its
  own there, redeemed from a pairing code the linked environment's owner minted with the scopes
  they allow (`t3 pair --scope ...`), and kept in the secret store. The link only names and finds
  the linked environment, at any access level; its agent credential never travels, and the
  forwarding environment never mints the session itself. Clients get exactly that session's
  scopes, and a client session holding fewer is refused, so the forward never grants more than
  either side allows. When the linked environment refuses the session, the forward asks for a new
  code.
- **The descriptor and signed asset transfers pass without a session.** The linked environment
  verifies each signed download or attachment upload itself. Client cookies, tickets and DPoP
  proofs end at the forwarding environment.
- **Session endpoints answer at the path too.** Token exchange, renewal, session state and socket
  tickets are the forwarding environment's own, served again under the prefix, so a client treats
  the forward as any environment at a base URL. DPoP proofs are checked against the path the client
  sent, before a prefixed route takes its prefix off.
- **Clients add forwards by themselves.** An environment streams to each client the linked ones
  it can pair that client at now (`peerLinks.subscribeForwards`), again whenever a forwarding
  session is kept or dropped. Only labels and environment IDs travel in this list.
  [The client](../../packages/client-runtime/src/connection/forwards.ts) uses the guarded pairing command and
  skips one it has saved over any route or removed on that device: removal is the only way to
  say no, so it must stay respected. A forwarded route ranks after the machine's own routes.
- **A base URL keeps only this path.** Clients reduce any other URL path to the origin's root, so a
  pasted pairing page URL still names its environment. A forwarded route never learns the linked
  machine's own addresses: those would receive the forwarding environment's credential.
