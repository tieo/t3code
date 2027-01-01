import * as HostProcess from "@t3tools/shared/HostProcess";
import { gitBashPathToWindows, isWindowsDrivePath } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const WSL_SHARE = /^[\\/]{2}wsl(?:\.localhost|\$)[\\/]([^\\/]+)(?:[\\/](.*))?$/i;

const translateWslPath = Effect.fnUntraced(function* (flag: "-u" | "-w", target: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* spawner
    .string(
      ChildProcess.make("wslpath", [flag, target], {
        env: yield* HostProcess.Environment,
        stdin: "ignore",
        stderr: "ignore",
      }),
    )
    .pipe(
      Effect.timeout("1 second"),
      Effect.map((output) => output.replace(/\r?\n$/, "")),
      Effect.orElseSucceed(() => ""),
    );
});

// Maps a drive path written for the other side of a Windows host to this host's form.
// WSL mounts Windows drives under a configurable automount root, so only wslpath knows where.
// No WSL env check: servers started by systemd lack WSL_DISTRO_NAME, and off WSL the spawn just fails.
// Untraced: it runs for every chip path, and only drive paths on Linux spawn anything.
export const toHostDrivePath = Effect.fnUntraced(function* (requestedPath: string) {
  const platform = yield* HostProcess.Platform;
  if (platform === "win32") return gitBashPathToWindows(requestedPath);
  // spawn throws on a NUL byte instead of failing.
  if (platform !== "linux" || requestedPath.includes("\0")) return requestedPath;
  const share = WSL_SHARE.exec(requestedPath);
  if (share !== null) {
    // A daemon launched by systemd may lack WSL_DISTRO_NAME. The mount identifies the actual distro.
    const kernel = yield* HostProcess.KernelRelease;
    if (!kernel.toLowerCase().includes("microsoft")) return requestedPath;
    const distro = WSL_SHARE.exec(yield* translateWslPath("-w", "/"))?.[1];
    if (distro?.toLowerCase() !== share[1]?.toLowerCase()) return requestedPath;
    return `/${(share[2] ?? "").replaceAll("\\", "/").replace(/^\/+/, "")}`;
  }
  if (!isWindowsDrivePath(requestedPath)) return requestedPath;
  const linuxPath = yield* translateWslPath("-u", requestedPath);
  return linuxPath.startsWith("/") ? linuxPath : requestedPath;
});

// Whether `toHostDrivePath` can reach a drive path's file: on Linux, only when its translator
// maps a drive root, whatever the kernel calls itself.
export const opensWindowsDrivePaths = Effect.fn("opensWindowsDrivePaths")(function* () {
  const platform = yield* HostProcess.Platform;
  if (platform === "win32") return true;
  if (platform !== "linux") return false;
  return (yield* toHostDrivePath("C:\\")).startsWith("/");
});
