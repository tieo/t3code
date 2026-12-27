// oxlint-disable effecttsgo/node-builtin-import -- Telling a lock from its replacement needs a full-width file id.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

class GitIndexLockReleaseError extends Schema.TaggedError<GitIndexLockReleaseError>()(
  "GitIndexLockReleaseError",
  { lockPath: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not remove the Git index lock ${this.lockPath}.`;
  }
}

const errorCode = (cause: unknown) => (cause as NodeJS.ErrnoException | undefined)?.code;

export const indexLockIdentity = ({ dev, ino, birthtimeNs }: NodeFS.BigIntStats) =>
  `${dev}:${ino}:${birthtimeNs}`;

// Windows refuses to delete a file another program, such as a virus scanner, has open, and a lock
// left behind blocks every later Git write. A caller whose own removal failed passes the identity
// it read while holding the lock, since Git may have taken a new one. Untraced: the operation that
// took the lock has the span.
export const releaseIndexLock = Effect.fnUntraced(function* (lockPath: string, held?: string) {
  let identity = held;
  yield* Effect.tryPromise({
    try: async () => {
      const current = indexLockIdentity(await NodeFS.promises.stat(lockPath, { bigint: true }));
      identity ??= current;
      if (current === identity) await NodeFS.promises.rm(lockPath, { force: true });
    },
    catch: (cause) => new GitIndexLockReleaseError({ lockPath, cause }),
  }).pipe(
    Effect.retry({
      times: 6,
      // Without an identity, a later attempt could remove another Git command's lock.
      while: ({ cause }) =>
        identity !== undefined && ["EPERM", "EBUSY", "EACCES"].includes(errorCode(cause) ?? ""),
      schedule: Schedule.exponential("50 millis"),
    }),
    Effect.catchTags({
      GitIndexLockReleaseError: (error) =>
        errorCode(error.cause) === "ENOENT" ? Effect.void : Effect.logWarning(error),
    }),
  );
});

// Git does not flock index.lock. A Linux write lease refuses any other open
// handle, including one hidden by procfs permissions. Node has no F_SETLEASE.
const checkLease = `
import fcntl, os, sys
path, cwd, dev, ino, changed = sys.argv[1:]
def unchanged(st):
    return (st.st_dev, st.st_ino, st.st_ctime_ns) == (int(dev), int(ino), int(changed))
try:
    fd = os.open(path, os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK)
    if not unchanged(os.fstat(fd)):
        sys.exit("changed")
    # Git can close the descriptor while a hook runs before committing the lock.
    root = os.path.realpath(cwd)
    for pid in os.listdir("/proc"):
        if not pid.isdigit():
            continue
        base = "/proc/" + pid
        try:
            if os.stat(base).st_uid != os.getuid():
                continue
            with open(base + "/comm", "rb") as comm:
                if not comm.read().startswith(b"git"):
                    continue
            work = os.readlink(base + "/cwd")
            if work == root or work.startswith(root + "/"):
                print("busy")
                sys.exit(0)
        except (FileNotFoundError, ProcessLookupError):
            continue
    fcntl.fcntl(fd, fcntl.F_SETLEASE, fcntl.F_WRLCK)
    if unchanged(os.lstat(path)):
        os.unlink(path)
        print("removed")
except BlockingIOError:
    print("busy")
`;

export const recoverAbandonedIndexLock = Effect.fn("Git.recoverAbandonedIndexLock")(function* (
  lockPath: string,
  cwd: string,
) {
  const uid = yield* HostProcess.UserId;
  if ((yield* HostProcess.Platform) !== "linux" || uid === undefined) return false;
  const now = yield* Clock.currentTimeMillis;
  return yield* Effect.tryPromise({
    try: async (signal) => {
      const file = await NodeFS.promises.lstat(lockPath, { bigint: true });
      if (
        !file.isFile() ||
        file.nlink !== 1n ||
        file.size !== 0n ||
        file.uid !== BigInt(uid) ||
        now - Number(file.mtimeMs) <= 3_600_000
      )
        return false;
      const args = [
        "-I",
        "-S",
        "-c",
        checkLease,
        lockPath,
        cwd,
        String(file.dev),
        String(file.ino),
        String(file.ctimeNs),
      ];
      return new Promise<boolean>((resolve, reject) => {
        NodeChildProcess.execFile(
          "python3",
          args,
          { signal, timeout: 5000, maxBuffer: 4096 },
          (error, stdout) => {
            if (error) reject(error);
            else resolve(stdout.trim() === "removed");
          },
        );
      });
    },
    catch: (cause) => new GitIndexLockReleaseError({ lockPath, cause }),
  }).pipe(
    Effect.tap((removed) =>
      removed ? Effect.logWarning("Removed abandoned Git index lock", { lockPath }) : Effect.void,
    ),
    Effect.catchTags({
      GitIndexLockReleaseError: (error) => Effect.logError(error).pipe(Effect.as(false)),
    }),
  );
});
