# The tieo/t3code fork

This fork is upstream T3 Code (pingdotgg/t3code) plus a short series of our own
commits on top, rebased rather than merged so the series stays readable and each
commit can be dropped once upstream covers it.

## Branches and tags

- `main`: an upstream release tag (stable or nightly) plus our commits. Rebases
  force-push it.
- Feature branches go into `main` by pull request. A feature the user should try
  before it is live waits for the user's word before merging.
- `fork-<upstream tag>-<sha>` releases: each build of `main`, with the Linux CLI
  archive and its `SHA256SUMS`. Hosts pin one by URL and hash; older releases stay so
  a bad build is rolled back by pinning the previous one.

## Rebasing onto upstream

The base is the newest upstream release tag (stable or nightly) that our sync job
first saw at least 3 days ago. The wait counts from our first sight, never from the
tag's date, so a tag that appears with an old date still waits.

The daily sync is `node fork/sync.ts` (`--dry-run` reports without changing anything),
run by a timer the host configuration declares. It reads `FORK_REPO_DIR` (a clone with
remote `upstream`), `FORK_STATE_DIR` (first-seen times, reported overlaps),
`FORK_OWNER_THREAD` (the T3 thread its reports go to with `t3 thread send`),
`FORK_ESCALATE_PROJECT` (optional: the T3 project a rebase failure nobody acted on goes to) and
`FORK_WAIT_DAYS` (default 3). Each run starts from the newest `fork/sync.ts` on `main`: the
timer runs the clone's copy, so a run whose copy is older checks out `main` and runs that one.
Each run:

1. Fetches upstream and records each new release tag with the time it was first seen.
2. Runs the overlap watch below.
3. When a newer tag has waited 3 days, rebases `main` onto it. Commits that become
   empty because upstream already made the same change are dropped and listed. A
   conflict aborts the rebase and is reported; `main` stays where it was. A failure still open on
   the same base the next night means its report reached nobody who acts: it then starts a thread
   in `FORK_ESCALATE_PROJECT`, on whatever seat has room, to do the rebase, and later nights
   message that thread (without the project, the owner hears it again, marked unanswered).
4. Pushes `main`. The push runs `.github/workflows/fork-release.yml`.

The push needs a credential allowed to update workflow files, which GitHub's
built-in Actions token is not, so the sync runs on a host and not in Actions.

## What a build must pass before it is published

`fork-release.yml` on GitHub-hosted runners, as two gates that run side by side:

1. Check and build:
   - `vp run check:changed <base tag>`: format, lint, typecheck of affected packages
     and the tests beside the files our commits change.
   - Build of the server and web client, the single executable, and the CLI archive
     with upstream's own scripts.
   - `scripts/smoke-cli-archive.ts` on the archive.
2. The full server test suite in 8 shards, which also covers the tests of code that
   depends on what we changed.

Only when both pass does the publish job release the archive, after verifying its
checksum. A failed check, build, smoke test or shard publishes nothing; hosts keep
the last release.

Running the workflow by hand on a branch, or with `dry_run`, runs every gate and
publishes nothing:

```
gh workflow run fork-release.yml --repo tieo/t3code --ref <branch> -f dry_run=true
```

Upstream's own workflows are disabled on the fork: they need Blacksmith runners
and upstream secrets.

### Releasing without GitHub Actions

GitHub can switch Actions off for a public fork on its side while the API still
reports it enabled: pushes start no run and a dispatch answers `HTTP 422: Actions
has been disabled for this repository`. `fork/releaser/release.ts` then builds and
publishes the same release from a machine with `gh` signed in:

```
node fork/releaser/release.ts --host <ssh-host> [--rev main] [--dry-run] [--foreground]
```

For the relay connector, `node fork/releaser/release.ts --connector` lets
`remote-run` select a worker with room for two cores and 2 GiB. Automatic placement
uses the worker's managed Node at `/etc/t3-build/bin/node`. An explicit `--host`
or `FORK_RELEASE_HOST` pins the job to the named machine. The local
checkout must contain the requested commit. The worker installs the frozen relay
dependencies, runs the flow tests and imports the bundled module. The launcher
verifies the returned checksum. With `--dry-run` it stops there. Otherwise it
skips an identical bundle or publishes `connector-<short sha>` without changing
the latest CLI release. Hosts keep their existing pin until a separate rollout.

The release runs in a systemd user unit, `fork-release-<sha>`, so it outlives the
session that started it; the command follows its log (`~/.cache/fork-release/`) and
ends with its result. Running the command again for the same commit follows the unit
already running. `--foreground` runs it in the calling process instead.

`--host` (or `FORK_RELEASE_HOST`) names the ssh host that builds; no host is built in.
It builds there through `heavy-queue`, as the host user (not root, like the
runner) in an Ubuntu 24.04 container
(`fork/releaser/Containerfile`, the runner's environment: the single executable is
the host's Node binary and the archive copies libatomic out of its Ubuntu package),
runs `check:changed` against the base and uses the CI dependency graph to select
complete affected suites since the last successful full run. Reuse requires a clean
checkout, a verified ancestor and matching suite, runtime, configuration, launcher
and image fingerprints. Missing evidence or unknown changes run all workspace
suites except the evals. Failures stop the build. Logs stay under
`~/scratch/fork-release/logs/<tag>`. A release that reused results queues a separate
validation pass after publication. It runs the remaining suites when the published
revision and build inputs match the recorded passes, otherwise all suites. Releases, dry runs and validation use the ordinary batch queue. Only publication builds receive release priority. Each worker requests eight CPUs and uses a private home directory. The queue labels builds `fork-release-<sha>` and follow-up checks `fork-validation-<sha>` with the first seven commit characters. The four lightweight validation suites listed in `selection.cjs` together request 3 GiB after publication. A changed plan or toolchain requeues validation at normal capacity before tests run. Explicit `--mem` takes precedence. Successful combined coverage refreshes the full baseline. Use `--full --dry-run` for a full rehearsal including archive smoke. After the
build it adds `fork/tools` to the archive as `tools/` ([tools README](tools/README.md)) and, after the
smoke test, checks the files in it and runs two of them. It then copies the archive back, verifies `SHA256SUMS` and creates the
`fork-<base>-<sha>` release. The host keeps its clone, caches and outputs under
`~/scratch/fork-release`; a failed build keeps its worktree there.

## Overlap watch

Each change of ours is listed in `fork/changes.json` with the words that would name
it upstream. Before work on a change starts, upstream pull requests, issues and
discussions are searched for those words and the matches recorded there. The daily
sync searches again and reports new matches, so work upstream is already doing is
noticed before ours grows beside it. The search covers pull requests, issues and
discussions; a discussion hit is first recorded without a report, so only new ones surface.

A change with a step still to take upstream has `upstream: {plan, issue}`: `plan` says what
is to be posted and when, and `issue` (null until there is one) is the issue or discussion
watched like a listed URL.

Every upstream URL in `upstream` is also watched for replies: each run reports comments,
discussion replies and reviews by anyone but `FORK_SELF_LOGIN` (default `tieo`) that it
has not reported before, and label changes, one line each with the link and the first line
of the text. The first run on a URL records what is there without reporting it.

## Where things go

[CODEBASE.md](CODEBASE.md) maps the code and says where each kind of change belongs.

## Relay connector

`fork/relay` carries T3 Code traffic over the relay worker the Paseo daemon already uses, so a
host whose network must not change (the work laptop) reaches home with the same traffic as before.
It depends on `@getpaseo/relay` at the exact version Paseo ships, so the wire protocol stays
Paseo's, and needs no Paseo install. `node fork/relay/connector.mjs {keygen|host|edge} <config>`:
`host` runs beside a T3 server and dials it for each stream, `edge` listens on loopback and carries
each connection to its host.

## Nix

`fork/flake.nix` (input `github:tieo/t3code?dir=fork`) is the way hosts run the fork. It sits under
`fork/` beside the rest of our code, so a rebase never meets an upstream root flake; upstream points
Nix users at nixpkgs instead. `fork/nix/release.nix` pins the release archive the server package runs,
by hash: a release is built from a commit of `main`, so moving the pin is a later commit of that file.

- `packages.x86_64-linux`: `t3-server`, `t3-relay-connector`, `t3-send` (`.override { defaultHost;
  defaultHome; }`), `t3-tools`, `t3-preview-browser`, `caddy-l4`.
- `nixosModules.t3code`: a system server (`services.t3code`), its Caddy front and relay connectors.
- `homeManagerModules.t3code`: a user server (`services.t3code`), its relay host connector and the
  settings sync of instruction files and MCP servers into T3 servers' settings.
- `checks.x86_64-linux.tools`: the tests in `fork/tools` ([README](tools/README.md)).

## T3 Connect identifiers

`fork/connect.config.json` holds the five public identifiers a client build carries to reach a
T3 Connect relay: `relayUrl`, `clerkPublishableKey`, `clerkJwtTemplate`, `clerkCliOAuthClientId` and
`hostedAppUrl`. They are public, not secrets. Empty (the checked-in state) keeps upstream's values
from `.env.example`; filled (all five or the file is rejected), they replace those in
`fork-release.yml` and `fork/releaser/release.ts`, and `node fork/connect-config.cjs check-dist
apps/server/dist` fails the release when the build still names one of upstream's values or never
names ours. The nitro mobile app keeps its own copy in `apps/mobile-nitro/src/cloud/config.ts`;
`node fork/connect-config.cjs check-nitro .` checks it before a build of that app. Tests:
`node --test fork/connect-config.test.cjs`. Hosts take the same values as runtime environment.
