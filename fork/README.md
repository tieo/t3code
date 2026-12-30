# The tieo/t3code fork

This fork is upstream T3 Code (pingdotgg/t3code) plus a compact, squashed/grouped
commit series of our own changes on top, rebased onto upstream tags so each
conflicted file is resolved once and old history stays preserved on release tags.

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
first saw at least 24 hours ago. The wait counts from our first sight, never from the
tag's date, so a tag that appears with an old date still waits.

The daily sync is `node fork/sync.ts` (`--dry-run` reports without changing anything),
run by a timer the host configuration declares. It reads `FORK_REPO_DIR` (a clone with
remote `upstream`), `FORK_STATE_DIR` (first-seen times, reported overlaps),
`FORK_OWNER_THREAD` (the T3 thread its reports go to with `t3 thread send`),
`FORK_ESCALATE_PROJECT` (optional: the T3 project a rebase failure nobody acted on goes to),
`FORK_ESCALATE_PROVIDER` and `FORK_ESCALATE_MODEL` (optional pair: the seat the escalation
thread starts on, for a project with no default model; `FORK_ESCALATE_OPTION` adds one
`id=value` model option),
`FORK_WAIT_DAYS` (default 1), `FORK_REBASE_HOURS` (default 24, override with `--rebase`),
`FORK_WATCH_HOURS` (default 6, override with `--watch`) and
`FORK_ESCALATE_HOURS` (default 24). Each run starts from the newest `fork/sync.ts` on `main`: the
timer runs the clone's copy, so a run whose copy is older checks out `main` and runs that one.
Each run:

1. Sights upstream release tags via `git ls-remote --tags` (no object fetch) and records each new
   tag's first-seen time.
2. When a newer tag has waited 24 hours, fetches only the due tag(s) and rebases `main` onto it.
   Commits that become empty because upstream already made the same change are dropped and listed. A
   conflict aborts the rebase and is reported; `main` stays where it was, and repeated ticks skip
   retrying the same `(base, tag, mainSha)` until `FORK_ESCALATE_HOURS` passes. A failure still open on
   the same base the next night means its report reached nobody who acts: it then starts a thread
   in `FORK_ESCALATE_PROJECT`, on whatever seat has room, to do the rebase, and later nights
   message that thread (without the project, the owner hears it again, marked unanswered).
3. Runs the overlap watch and linked-item reply check once `FORK_WATCH_HOURS` has elapsed.
4. Pushes `main`. The push runs `.github/workflows/fork-release.yml`.

The push needs a credential allowed to update workflow files, which GitHub's
built-in Actions token is not, so the sync runs on a host and not in Actions.

### Tiered merge workflow

When rebasing or merging across a larger upstream jump, work through conflicts in tiers:

1. **Pre-merge overlap scan**: run `node fork/overlap.ts <base> <target> [--json]` against
   `fork/changes.json` to flag incoming commits that match tracked upstream PR/issue numbers
   (including reverts) or entry keywords before editing conflicts.
2. **Tier 0 (mechanical, lossless)**: run `node fork/tier0.ts [--dry-run] [--json]` to resolve
   eligible unmerged files deterministically (sorted i18n JSON catalogs, allowlists, configured
   numeric/weight maps, lockfile, and byte-identical icons) and stage them. Any true conflict
   stays unmerged.
3. **Tier 1 (routine conflicts)**: assign remaining isolated, low-risk conflicts to a fast,
   low-cost model picked dynamically from available providers with quota headroom.
4. **Tier 2 (architectural clashes and escalations)**: escalate cross-cutting refactors,
   contract changes, or ambiguous Tier 1 failures to a stronger model.

When upstream shipped the same or a better capability, drop the fork's version and adopt
upstream's implementation instead of forcing the fork's code back in.

## What a build must pass before it is published

`fork-release.yml` prepares and smoke-tests the archive while a separate
job checks the affected files and tests. The publisher verifies the
archive checksum and the commit recorded by both jobs. The default `fast`
profile runs the full server suite after publishing. `medium` runs the server
shards before publishing. `safe` also gates on the other workspace suites.

A manual run with `dry_run` exercises all gates and publishes nothing:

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
node fork/releaser/release.ts --host <ssh-host> [--rev main] [--dry-run] [--foreground] [--skip-android]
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

One tip build runs at a time per host: starting a release for a rev on `main`
cancels older same-kind units (ancestors of the new rev, diverged revs, queued
systemd jobs, and loaded inactive units), and a starter superseded by an active
newer descendant unit refuses to start. Trial units are never cancelled. A
CLI-only successor (Android skipped by flag or unchanged mobile inputs) does
not cancel an ancestor whose Android delivery is still pending; it is held
behind that unit and retries cleanly after it finishes. A
launch from a checkout predating the serializer commit (`cd16d3e`) refuses with
that evidence instead of silently bypassing supersede; launch from a worktree
of `origin/main`. Pass
`--priority p0` for parity/photos-class builds: they cancel queued (never
running) lower-priority fork jobs on the heavy host before starting. A failed
`check:changed` publishes a `FORK_GATE_FAILURE` taxonomy line in the unit log:
`red` (FAIL/assertion failures, files named; stop) or `flake` (timeout, queue
starvation, OOM, transport; the checks retry once with the reason recorded).

`--host` (or `FORK_RELEASE_HOST`) names the SSH host that runs the release
workers through `heavy-queue`. The archive and checks use separate checkouts of
the requested commit in the same Ubuntu 24.04 release image. Fast releases can use a separate archive worker through `--archive-host` or
`FORK_RELEASE_ARCHIVE_HOST`. The worker needs managed Node and Podman in
`/etc/t3-build/bin`, the same cached build image as the check host, and room
for the existing archive reservation. Checks stay on the selected release host.
The archive falls back there if the alternate worker cannot complete it or the
image changes. Pass `--keep-archive-on-host` to override a configured archive host.
A retry on the same worker can reuse a smoke-tested CLI archive while it remains staged.
The full commit, release tag, brand, profile, image, build arguments and builder files
must match. The worker verifies both files against its completion receipt. The publisher
still requires a matching gate and verifies the downloaded archive.
Whenever workspace suites run, the web suite's browser tests run in a third checkout
as a `remote-run --quiet` job on the cores `heavy-queue` keeps for timing, since on a
busy host's batch cores their clicks run past the test timeouts. The checks run the
web unit tests and never record the web suite as passed. A fourth job builds both Android apps (`apps/mobile` and `apps/mobile-nitro`) for arm64-v8a and
x86_64 on the build host itself with `fork/releaser/android.ts` (with Gradle's local build cache
enabled), since the Android SDK and the signing key live there. It signs them with the fork key
from `~/.config/t3-android-signing/` and stops when an APK carries any other certificate. Both
apps' versionCode is the commit time in minutes, so each release installs over the one before. The
Android job starts in parallel with the CLI build and checks, but does not block publication: the
publisher creates the GitHub release with the CLI archive and `SHA256SUMS` (and emits
`FORK_RELEASE_RESULT`) as soon as the prepublication gate and CLI smoke test pass. Once the Android
build finishes, it uploads the signed APKs, `apks.json` (naming each APK's file, package,
versionCode, ABIs and certificate for host pins), and the updated `SHA256SUMS` to that same release
with `gh release upload --clobber`, then emits `FORK_RELEASE_ANDROID`; the CLI archive SHA-256 is
unchanged. If the CLI gate fails first, the Android job is cancelled. Android builds are skipped
automatically when no mobile inputs (including transitive workspace dependencies of both apps,
lockfile, or `fork/releaser/android.ts`) changed since the last published ancestor release carrying
`apks.json` and both APKs, or when `--skip-android` is passed. A finished Android build keeps a
receipt beside its APKs for a day, and a rerun of the same commit reuses those APKs instead of
building them again. The publisher requires every CLI receipt, matches the commit and image, and
verifies the archive checksum. The archive build mounts a persistent Cargo target cache
(`~/scratch/fork-release/cache/cargo-target`), stages the resource monitor and fork tools, and runs
the isolated smoke test against the staged directory before compressing once. That test serves a
throwaway home and runs `t3 probe` against it on the replay agent, the same check hosts run after a
deploy ([06_deploy-probe.md](../docs/operations/06_deploy-probe.md)).

| Profile          | Before publication                                                                                               | After publication                                                                             |
| ---------------- | ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `fast` (default) | Archive build and its exact-artifact smoke test only                                                             | Affected checks (knip, lint, types), delta tests via the full workspace suite                 |
| `medium`         | Affected checks and the complete affected suites selected from a matching validated ancestor, plus archive smoke | Remaining workspace suites. If no reusable evidence exists, all suites run before publication |
| `safe`           | Affected checks, all workspace suites, and archive smoke                                                         | No remaining suites                                                                           |

Use `--profile safe` for changes that need the full gate up front, such as a
migration, permission change, or recovery change. `--full` is an alias.
Affected checks default to the latest published CLI archive's commit after
validating its tag, checksum, and ancestry. If there is no suitable ancestor
in the checkout, including directly after a rebase, pass `--check-base <ref>`
with the intended ancestor.
Use `--dry-run` to exercise a profile without publishing. The prepublication checks
reserve the most memory `check:changed` asked for in its last ten runs of the
profile on the build host, 12 GiB before any run is recorded, never more than the
build host's batch slice holds; `check:changed` runs fewer steps side by side in less
memory. `--check-mem <GiB>` sets the reservation by hand.

The release logs are under `~/scratch/fork-release/logs/` on the worker.
Post-publication validation checks the published revision and proof
fingerprints before crediting any suite. A validation failure leaves a failed
job receipt. Host activation remains a separate action using the pinned
archive and checksum.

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
