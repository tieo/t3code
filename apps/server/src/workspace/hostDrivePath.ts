import * as HostProcess from "@t3tools/shared/HostProcess";
import { isWindowsDrivePath } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

// Git Bash, which runs Claude Code's Bash tool on Windows, prints `C:\x` as `/c/x`.
const GIT_BASH_DRIVE_PATTERN = /^\/([a-zA-Z])(?:\/|$)/;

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

// A WSL share names a particular distro. systemd may omit WSL_DISTRO_NAME, so
// ask the local runtime for its own UNC root before resolving a share.
const resolveWslShare = Effect.fnUntraced(function* (
  requestedPath: string,
  match: RegExpExecArray,
) {
  const kernel = yield* HostProcess.KernelRelease;
  if (!kernel.toLowerCase().includes("microsoft")) return requestedPath;
  const env = yield* HostProcess.Environment;
  const distro = env.WSL_DISTRO_NAME || WSL_SHARE.exec(yield* translateWslPath("-w", "/"))?.[1];
  if (distro?.toLowerCase() !== match[1]?.toLowerCase()) return requestedPath;
  return `/${(match[2] ?? "").replaceAll("\\", "/").replace(/^\/+/, "")}`;
});

// WSL automount roots may be customized. Keep the path unchanged if wslpath
// cannot resolve it on this host.
export const toHostDrivePath = Effect.fnUntraced(function* (requestedPath: string) {
  const platform = yield* HostProcess.Platform;
  if (platform === "win32") {
    return requestedPath.replace(
      GIT_BASH_DRIVE_PATTERN,
      (_, drive: string) => `${drive.toUpperCase()}:/`,
    );
  }
  if (platform !== "linux" || requestedPath.includes("\0")) return requestedPath;
  const share = WSL_SHARE.exec(requestedPath);
  if (share !== null) return yield* resolveWslShare(requestedPath, share);
  if (!isWindowsDrivePath(requestedPath)) return requestedPath;
  const linuxPath = yield* translateWslPath("-u", requestedPath);
  return linuxPath.startsWith("/") ? linuxPath : requestedPath;
});
