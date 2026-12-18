# Fork tools

Commands the Nix modules in `../nix` run beside a T3 Code server, and `t3-send`, which other
programs use to reach sessions. Each is one file with its tests beside it (`node --test *.test.cjs`,
also the flake's `checks.x86_64-linux.tools`). The flake packages them as `t3-tools` and `t3-send`.

Every `.cjs` and `.py` here also ships in the release archive, executable, under `tools/` in its
root; the Nix package unpacks the archive into `libexec/t3`, so a host that runs the release has them
at `${t3-server}/libexec/t3/tools/<name>`. A host's own units can run those files and keep no copy.
The `.cjs` tools run on `node`, `t3-restart-when-idle.py` on `python3` (3.10 or newer); the archive
carries neither. `fork/releaser/release.ts` adds the folder after upstream's archive build and its
smoke test checks the files, runs `t3-restart-when-idle.py --help` and syncs one instruction file.

## Settings sync

Each reads the server's `userdata/settings.json`, changes only its own keys, and writes the file
atomically with mode 0600. A missing file is created by the sync tools and left absent by
`t3-settings` (a server that never ran starts from its own defaults). A file that is no JSON object is
reported and left for the server.

| Command                | Keys                                       | Usage                                                                                                                    |
| ---------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `t3-settings`          | the given top-level keys, `linkedViews`    | `t3-settings <settings.json> [--set <values.json>] [--linked-views <views.json>]`                                        |
| `t3-provider-binaries` | `providerInstances.<id>.config.binaryPath` | `t3-provider-binaries <settings.json> <instance>=<absolute binary> ...`                                                  |
| `t3-instruction-files` | `agentInstructionFiles`                    | `t3-instruction-files <settings.json> <path> [path ...]`                                                                 |
| `t3-mcp-servers`       | `mcpServers`                               | `t3-mcp-servers <settings.json> --servers <servers.json> [--auth-file <path>] [--auth-base <url-prefix>] [--home <dir>]` |

- `--linked-views` replaces views of the same id; views added in the app stay.
- `t3-provider-binaries` points T3's default instances (instance id = driver id, e.g. `claudeAgent`,
  `codex`) at the declared programs, for hosts whose PATH finds another program first.
- Instruction files and MCP servers reach every provider T3 runs from this one place.
  `t3-mcp-servers` replaces the declared servers and keeps the ones added in the app; `%h` in a
  server spec is the home directory, and HTTP servers under `--auth-base` get the content of
  `--auth-file` as Basic authorization.

## Service helpers

- `t3-restart-when-idle <declared t3> <statev2.sqlite> [<unit> [--user]] [--env KEY=VALUE ...] [--restart-after MINUTES]`:
  restarts the unit (without one, `$T3_SERVER_UNIT`, else `t3-code.service`) when the program it runs, or one of the given environment values, differs from
  the declared one and no run is active. A restart holds every busy thread's queue for a person to
  release, so a busy server keeps its build and a pending mark records the wait, with a log line
  every hour; `--restart-after` restarts it anyway once the build has waited that long.
  A turn that ended leaves no active run, but a restart also ends the commands a session still runs
  in its `t3code-<agent>-<id>.scope` (a `heavy-queue`, `remote-run` or `deploy-queue` wait, a
  build), so those hold the restart too, for 3 hours or `--restart-after`, whichever is shorter.
  A T3 job (`t3 job run`) runs in a `t3code-job-*` scope that a restart leaves running, so it
  holds nothing. `T3_SESSION_CGROUPS` (default `/sys/fs/cgroup/user.slice`) and `T3_PROC_ROOT`
  move the places it reads.
- `t3-restart-monitor --db <statev2.sqlite> [--unit <unit>] --state <file> [--mark <pending mark>]
  [--send <t3-send>] [--thread <owner>]`: prints restarts and runs held for a restart per day, and
  tells the owner thread once per restart that held queues or per build waiting over 30 minutes.
  Without `--unit` it watches `$T3_SERVER_UNIT`, else `t3-code.service`.
- `t3-install-preview-browser <browser> <state dir> <version>`: copies the preview browser from the
  store into the server's state, where T3 would otherwise download it.

## Upstream overlap report

`t3-upstream-overlap --repo <clone> --out <report.md> [--drafts <dir>] [--private <words file>] [--verdicts <verdicts.json>] [--commit] [--no-fetch]` lists
every fork commit on `main` above its upstream release tag, one row each, with what upstream has for
it and what to do with it:

- Upstream match: the same patch on upstream `main` (`git cherry`), an upstream commit since our base
  with a close title over the same files, or a pull request or issue on pingdotgg/t3code found by the
  title's words and scored by title and the files the pull request touches.
- Upstreamable: no when the commit only touches fork tooling or tests, follows up a rebase, does not
  apply to upstream `main` on its own (`git apply --check` on upstream's tree), adds text naming a word of
  the `--private` file (one per line: the owner's hosts, accounts, private tools), or changes files upstream does not have; otherwise a `fix`/`perf` is a
  bug fix and a `feat` a general feature.
- Action, following upstream's CONTRIBUTING.md: drop ours (same patch or a merged match), keep (an
  open upstream pull request, which gets a +1 or a test comment instead, or not upstreamable),
  upstream as PR (a small fix of at most 4 files and 150 lines), upstream as issue (a larger fix: an
  issue that shows the bug, then a PR linking it), discussion (a feature, for Ideas discussions).
  A `fix` title does not make a bug: a behaviour change is a feature. `--verdicts` maps a commit title
  to the `{action, why}` a person decided, which outranks the type in the title.
- Draft: the section of a draft file in `--drafts` that names the commit, its old SHA, or a path it touches.

The report also gives the fork's lag behind upstream `main`. Searches that fail are marked in their
rows and the run exits 1; `--commit` commits and pushes the report in its own repository when it changed.

## t3-send

Delivers automatic messages to sessions and lists them.

- T3 runs on one host, `T3_HOST` (`local`: this host's own server); elsewhere its `t3` command runs
  over ssh. `T3CODE_HOME` is the server's state directory on that host. Both defaults are set when the
  package is built (`t3-send.override { defaultHost; defaultHome; }`).
- A session is a thread, known by its title and its project's folder: a project sits at a worktree of
  a repository's folder named `<folder>-t3-pilot`, or at the folder itself. Inside a session
  `T3CODE_THREAD_ID` names its thread.
- `t3 thread send` starts a turn on an idle thread and gives a busy one the message as its next turn.
- `AGENT_TRANSPORT` is `t3` (default) or `paseo`; anything else is an error, so a host never falls
  back from one to the other.

```
t3-send find <thread id or title>      # the roster entry as JSON; exit 3 where none
t3-send send <thread id or title> [--file F] [--start-in DIR] [--if-idle]
                                       # delivers F (else stdin), prints the thread id;
                                       # --start-in starts a thread of that title in DIR's project,
                                       # else exit 3; --if-idle: exit 4 on a working thread
t3-roster                              # every thread as JSON (installed on the T3 host)
```

A roster entry has `id`, `name`, `parentThreadId`, `cwd` (worktree, else project folder), `status`
(`running` while a run is queued or under way, else `idle`), `updatedAt`, `sessionId` (latest Claude
session, or null), `host`, `origin` (owner/name of a top-level thread's repository) and, while
running, `activeRun`. Archived and deleted threads are left out.

Scripts load it as a module from `${t3-send}/lib/t3/t3-send.cjs`.
