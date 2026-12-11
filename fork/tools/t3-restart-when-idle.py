"""Restarts the T3 Code server onto the build the system declares, once idle.

A deploy does not restart the T3 Code server (restartIfChanged = false), since
that interrupts active turns and holds every busy thread's queue for a person
to release. Each minute this compares the program the running server was
started from (and the --env values it was given) with what the unit names now,
and restarts the unit when they differ and no run is queued or under way.
While runs are active it keeps the pending mark, whose age
t3-restart-monitor reports, and restarts anyway only once the build has waited
--restart-after minutes, an option for servers whose restarts hold no queue.

Usage: t3-restart-when-idle <declared t3 binary> <statev2.sqlite> [<unit> --user] [--env KEY=VALUE ...] [--restart-after MINUTES]

Without a unit it watches $T3_SERVER_UNIT, else t3-code.service, of the system
manager; with a unit, that unit of the system manager, and with --user that
unit of the calling user's manager.
"""
import os
import sqlite3
import subprocess
import sys
import time

ACTIVE = ("queued", "preparing", "starting", "running", "waiting")
UNIT = os.environ.get("T3_SERVER_UNIT") or "t3-code.service"
SYSTEMCTL = ["systemctl"]
MARK = f"/run/{UNIT.removesuffix('.service')}-restart-pending"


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
        return con.execute(f"SELECT count(*) FROM orchestration_v2_projection_runs WHERE status IN ({marks})", ACTIVE).fetchone()[0]
    finally:
        con.close()


def main() -> int:
    global UNIT, SYSTEMCTL, MARK
    want_env: dict[str, str] = {}
    restart_after: int | None = None
    pos: list[str] = []
    i = 1
    while i < len(sys.argv):
        if sys.argv[i] == "--restart-after":
            if i + 1 >= len(sys.argv) or not sys.argv[i + 1].isdigit():
                sys.exit("usage: t3-restart-when-idle <declared t3> <statev2.sqlite> [<unit> --user] [--env KEY=VALUE ...] [--restart-after MINUTES]")
            restart_after = int(sys.argv[i + 1]) * 60
            i += 2
        elif sys.argv[i] == "--env":
            if i + 1 >= len(sys.argv) or "=" not in sys.argv[i + 1]:
                sys.exit("usage: t3-restart-when-idle <declared t3> <statev2.sqlite> [<unit> --user] [--env KEY=VALUE ...] [--restart-after MINUTES]")
            k, v = sys.argv[i + 1].split("=", 1)
            want_env[k] = v
            i += 2
        else:
            pos.append(sys.argv[i])
            i += 1
    if len(pos) < 2:
        sys.exit("usage: t3-restart-when-idle <declared t3> <statev2.sqlite> [<unit> --user] [--env KEY=VALUE ...] [--restart-after MINUTES]")
    declared, db = pos[0:2]
    if len(pos) > 2:
        UNIT = pos[2]
        MARK = f"/run/{UNIT.removesuffix('.service')}-restart-pending"
        if pos[3:] == ["--user"]:
            SYSTEMCTL = ["systemctl", "--user"]
            MARK = os.path.join(os.environ.get("XDG_RUNTIME_DIR", "/tmp"), f"{UNIT}-restart-pending")
        elif pos[3:]:
            sys.exit("usage: t3-restart-when-idle <declared t3> <statev2.sqlite> [<unit> --user] [--env KEY=VALUE ...] [--restart-after MINUTES]")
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
    busy = active_runs(db)
    if busy:
        if not os.path.exists(MARK):
            print(f"waiting for idle with {busy} active run(s): {why}", flush=True)
            open(MARK, "w").close()
            return 0
        waited = time.time() - os.path.getmtime(MARK)
        if restart_after is None or waited < restart_after:
            return 0
        print(f"restarting {UNIT} after waiting {int(waited // 60)} min with {busy} active run(s): {why}", flush=True)
    else:
        print(f"restarting {UNIT}: {why}", flush=True)
    subprocess.run([*SYSTEMCTL, "restart", UNIT], check=True)
    if os.path.exists(MARK):
        os.remove(MARK)
    return 0


if __name__ == "__main__":
    sys.exit(main())
