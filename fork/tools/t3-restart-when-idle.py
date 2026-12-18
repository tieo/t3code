#!/usr/bin/env python3
"""Restarts the T3 Code server onto the build the system declares, once idle.

A deploy does not restart the T3 Code server (restartIfChanged = false), since
that interrupts active turns and holds every busy thread's queue for a person
to release. Each minute this compares the program the running server was
started from (and the --env values it was given) with what the unit names now,
and restarts the unit when they differ and no run is ready or under way.
While runs are active it keeps the pending mark, whose age
t3-restart-monitor reports, logs once an hour that it still waits, and restarts
anyway only once the build has waited --restart-after minutes, an option for
servers whose restarts hold no queue.

A turn that ended leaves no active run, but a restart ends the provider process
of every session and the commands it still runs (a heavy-queue or remote-run
wait, a deploy, a build). Those hold the restart too, for up to 3 hours or
--restart-after, whichever is shorter: with many sessions one nearly always
runs. T3 jobs (t3 job run) are no such work: their runner is detached and
survives a restart.

Usage: t3-restart-when-idle <declared t3 binary> <statev2.sqlite> [<unit> --user] [--env KEY=VALUE ...] [--restart-after MINUTES]

Without a unit it watches $T3_SERVER_UNIT, else t3-code.service, of the system
manager; with a unit, that unit of the system manager, and with --user that
unit of the calling user's manager.
"""
import os
import re
import sqlite3
import subprocess
import sys
import time

ACTIVE = ("queued", "preparing", "starting", "running", "waiting")
UNIT = os.environ.get("T3_SERVER_UNIT") or "t3-code.service"
SYSTEMCTL = ["systemctl"]
MARK = f"/run/{UNIT.removesuffix('.service')}-restart-pending"
USAGE = "usage: t3-restart-when-idle <declared t3> <statev2.sqlite> [<unit> --user] [--env KEY=VALUE ...] [--restart-after MINUTES]"

# Commands a session leaves running after its turn that the restart would end.
BACKGROUND_WORK = re.compile(r"\b(heavy-queue|remote-run|deploy-queue|nix(-store)? (build|develop|flake check)|cargo (build|test)|pnpm (build|test))\b")
CGROUPS = os.environ.get("T3_SESSION_CGROUPS", "/sys/fs/cgroup/user.slice")
PROC = os.environ.get("T3_PROC_ROOT", "/proc")
WORK_WAIT_S = 3 * 3600


def running_pid() -> str | None:
    pid = subprocess.run([*SYSTEMCTL, "show", "-p", "MainPID", "--value", UNIT], capture_output=True, text=True).stdout.strip()
    return pid if pid and pid != "0" else None


def running_program(pid: str) -> str | None:
    try:
        with open(f"/proc/{pid}/cmdline", "rb") as f:
            return f.read().split(b"\0")[0].decode()
    except OSError:
        return None


def running_environ(pid: str) -> dict[str, str] | None:
    try:
        with open(f"/proc/{pid}/environ", "rb") as f:
            raw = f.read()
    except OSError:
        return None
    env: dict[str, str] = {}
    for item in raw.split(b"\0"):
        if b"=" in item:
            k, v = item.split(b"=", 1)
            env[k.decode(errors="replace")] = v.decode(errors="replace")
    return env


def store_path(path: str) -> str:
    """/nix/store/<hash>-<name> of a file in the store: the wrapper the unit
    names and the program it execs lie in the same package."""
    parts = os.path.realpath(path).split("/")
    return "/".join(parts[:4]) if parts[1:3] == ["nix", "store"] else path


def active_runs(db: str) -> int:
    con = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=10)
    try:
        marks = ",".join("?" * len(ACTIVE))
        return con.execute(
            f"""SELECT count(*) FROM orchestration_v2_projection_runs
                WHERE status IN ({marks})
                  AND NOT (status = 'queued' AND json_type(payload_json, '$.queueHeld') IS 'true')""",
            ACTIVE,
        ).fetchone()[0]
    finally:
        con.close()


def background_work() -> list[str]:
    """The commands still running in the scopes T3 gives its agents and terminals
    (t3code-<name>-<id>.scope) that the restart would end. A T3 job's scope
    (t3code-job-*) is left out: its runner survives a restart."""
    found: list[str] = []
    for d, dirs, files in os.walk(CGROUPS):
        name = os.path.basename(d)
        if not (name.startswith("t3code-") and name.endswith(".scope")) or name.startswith("t3code-job-") or "cgroup.procs" not in files:
            continue
        dirs[:] = []
        try:
            with open(os.path.join(d, "cgroup.procs")) as f:
                pids = f.read().split()
        except OSError:
            continue
        for pid in pids:
            try:
                with open(f"{PROC}/{pid}/cmdline", "rb") as f:
                    cmd = f.read().replace(b"\0", b" ").decode(errors="replace").strip()
            except OSError:
                continue
            if BACKGROUND_WORK.search(cmd):
                found.append(cmd[:80])
    return found


def main() -> int:
    global UNIT, SYSTEMCTL, MARK
    if any(a in ("-h", "--help") for a in sys.argv[1:]):
        print(__doc__)
        return 0
    want_env: dict[str, str] = {}
    restart_after: int | None = None
    pos: list[str] = []
    i = 1
    while i < len(sys.argv):
        if sys.argv[i] == "--restart-after":
            if i + 1 >= len(sys.argv) or not sys.argv[i + 1].isdigit():
                sys.exit(USAGE)
            restart_after = int(sys.argv[i + 1]) * 60
            i += 2
        elif sys.argv[i] == "--env":
            if i + 1 >= len(sys.argv) or "=" not in sys.argv[i + 1]:
                sys.exit(USAGE)
            k, v = sys.argv[i + 1].split("=", 1)
            want_env[k] = v
            i += 2
        else:
            pos.append(sys.argv[i])
            i += 1
    if len(pos) < 2:
        sys.exit(USAGE)
    declared, db = pos[0:2]
    if len(pos) > 2:
        UNIT = pos[2]
        MARK = f"/run/{UNIT.removesuffix('.service')}-restart-pending"
        if pos[3:] == ["--user"]:
            SYSTEMCTL = ["systemctl", "--user"]
            MARK = os.path.join(os.environ.get("XDG_RUNTIME_DIR", "/tmp"), f"{UNIT}-restart-pending")
        elif pos[3:]:
            sys.exit(USAGE)
    pid = running_pid()
    running = running_program(pid) if pid else None
    if running is None:
        if os.path.exists(MARK):
            os.remove(MARK)
        return 0
    reasons: list[str] = []
    if store_path(running) != store_path(declared):
        reasons.append(f"running {running}, declared {declared}")
    if want_env and pid:
        cur_env = running_environ(pid)
        if cur_env is not None:
            for k, v in want_env.items():
                if cur_env.get(k) != v:
                    reasons.append(f"{k} changed")
    if not reasons:
        if os.path.exists(MARK):
            os.remove(MARK)
        return 0
    why = "; ".join(reasons)
    runs = active_runs(db)
    work = [] if runs else background_work()
    if runs or work:
        holding = f"{runs} active run(s)" if runs else f"0 active runs but {len(work)} job(s) of sessions ({work[0]})"
        cap = restart_after
        if not runs:
            cap = WORK_WAIT_S if cap is None else min(cap, WORK_WAIT_S)
        if not os.path.exists(MARK):
            with open(MARK, "w") as f:
                f.write("0")
            print(f"waiting for idle with {holding}: {why}", flush=True)
            return 0
        since = os.path.getmtime(MARK)
        waited = time.time() - since
        if cap is None or waited < cap:
            hours = int(waited // 3600)
            with open(MARK) as f:
                told = f.read().strip()
            if hours >= 1 and told != str(hours):
                with open(MARK, "w") as f:
                    f.write(str(hours))
                os.utime(MARK, (since, since))
                print(f"still waiting after {hours} h for idle with {holding}, to restart {UNIT}: {why}", flush=True)
            return 0
        print(f"restarting {UNIT} after waiting {int(waited // 60)} min with {holding}: {why}", flush=True)
    else:
        print(f"restarting {UNIT}: {why}", flush=True)
    subprocess.run([*SYSTEMCTL, "restart", UNIT], check=True)
    if os.path.exists(MARK):
        os.remove(MARK)
    return 0


if __name__ == "__main__":
    sys.exit(main())
