// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off -- a detached process outside the server's runtime, launched before Effect loads.
// Runs one T3 job: the command, its time limit and its output cap. It outlives the server that
// launched it, so everything the server needs afterwards goes to files in the job's directory.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type * as NodeStream from "node:stream";

import {
  decodeToolchainReceipt,
  MAX_TOOLCHAIN_RECEIPT_BYTES,
  type JobToolchain,
} from "./toolchainReceipt.ts";

export const JOB_FILES = {
  spec: "job.json",
  runner: "runner.json",
  output: "output.log",
  status: "status.json",
  toolchain: "toolchain.json",
  /** The server's stop request: the runner watches for it, so the server never signals a pid. */
  stop: "stop",
} as const;

export interface JobSpec {
  /** The server's HostProcess.Platform, so the runner needs no runtime lookup of its own. */
  readonly platform: string;
  readonly command: string;
  readonly cwd: string;
  readonly maxRunMs: number;
  readonly outputCapBytes: number;
  readonly toolchain?: JobToolchain;
  readonly capacity?: {
    readonly queueHost: string;
    readonly excludedHosts: ReadonlyArray<string>;
    readonly memoryGiB: number;
    readonly executionMinutes?: number;
  };
}

export interface JobRunnerRecord {
  readonly pid: number;
  readonly startedAt: string;
  /** Linux: the process start time and boot, so a reused pid is never taken for the runner. */
  readonly identity?: string;
}

/** Linux only: the pid's start time on this boot, or undefined where it cannot be read. */
export const processIdentity = (pid: number): string | undefined => {
  try {
    const stat = NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8");
    // After the parenthesised command name: state, ppid, … starttime (field 22, index 19).
    const startTime = stat
      .slice(stat.lastIndexOf(")") + 2)
      .trim()
      .split(/\s+/)[19];
    const boot = NodeFS.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    return startTime === undefined ? undefined : `${boot}:${startTime}`;
  } catch {
    return undefined;
  }
};

/** Windows has no process groups; taskkill /T ends the command's whole tree. */
export const windowsTreeKill = (pid: number): [string, ReadonlyArray<string>] => [
  "taskkill",
  ["/T", "/F", "/PID", String(pid)],
];

export interface JobStatus {
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean;
  readonly stopped: boolean;
  readonly endedAt: string;
  readonly outputBytes: number;
  readonly omittedBytes: number;
  readonly error?: string;
  readonly toolchainState?: "ready" | "rejected" | "missing" | "invalid" | "storage_error";
}

/** A stopped or timed-out command gets this long after SIGTERM before SIGKILL. */
const KILL_GRACE_MS = 10_000;

/**
 * Writes output straight to the file until the cap, then keeps the first half of the cap and the
 * last half, so a test run's summary at the end survives a flood of output before it.
 */
export class CappedOutput {
  private total = 0;
  private readonly tail: Buffer;
  private tailStart = 0;
  private tailLength = 0;
  private readonly headBytes: number;
  private readonly fd: number;
  private readonly capBytes: number;

  constructor(fd: number, capBytes: number) {
    this.fd = fd;
    this.capBytes = capBytes;
    this.headBytes = Math.floor(capBytes / 2);
    this.tail = Buffer.alloc(capBytes - this.headBytes);
  }

  write(chunk: Buffer): void {
    if (this.total < this.capBytes) {
      const direct = chunk.subarray(0, this.capBytes - this.total);
      NodeFS.writeSync(this.fd, direct);
    }
    this.total += chunk.length;
    this.remember(chunk);
  }

  /** Returns how many bytes were left out of the file. */
  finish(): number {
    if (this.total <= this.capBytes) return 0;
    const omitted = this.total - this.headBytes - this.tailLength;
    NodeFS.ftruncateSync(this.fd, this.headBytes);
    const wrapped = Math.max(0, this.tailStart + this.tailLength - this.tail.length);
    const pieces = [
      Buffer.from(`\n[t3 job: ${omitted} bytes of output omitted]\n`),
      this.tail.subarray(this.tailStart, this.tailStart + this.tailLength - wrapped),
      this.tail.subarray(0, wrapped),
    ];
    let position = this.headBytes;
    for (const piece of pieces) {
      NodeFS.writeSync(this.fd, piece, 0, piece.length, position);
      position += piece.length;
    }
    return omitted;
  }

  get bytes(): number {
    return this.total;
  }

  private remember(chunk: Buffer): void {
    const size = this.tail.length;
    if (size === 0) return;
    const kept = chunk.length > size ? chunk.subarray(chunk.length - size) : chunk;
    for (let offset = 0; offset < kept.length;) {
      const end = (this.tailStart + this.tailLength) % size;
      const room = this.tailLength < size ? size - this.tailLength : 0;
      const run = Math.min(kept.length - offset, size - end);
      kept.copy(this.tail, end, offset, offset + run);
      offset += run;
      const overflow = Math.max(0, run - room);
      this.tailLength = Math.min(size, this.tailLength + run);
      this.tailStart = (this.tailStart + overflow) % size;
    }
  }
}

const writeJsonAtomic = (path: string, value: unknown, mode?: number) => {
  const pending = `${path}.pending`;
  NodeFS.writeFileSync(pending, JSON.stringify(value), { mode });
  NodeFS.renameSync(pending, path);
};

function captureToolchainReceipt(
  stream: NodeStream.Readable,
  expected: JobToolchain,
  path: string,
) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  let state: NonNullable<JobStatus["toolchainState"]> = "missing";
  stream.on("data", (chunk: Buffer) => {
    if (bytes > MAX_TOOLCHAIN_RECEIPT_BYTES) return;
    bytes += chunk.length;
    if (bytes <= MAX_TOOLCHAIN_RECEIPT_BYTES) chunks.push(chunk);
  });
  stream.on("error", () => {
    state = "invalid";
  });
  stream.on("end", () => {
    if (bytes === 0 || state === "invalid") return;
    const receipt =
      bytes <= MAX_TOOLCHAIN_RECEIPT_BYTES
        ? decodeToolchainReceipt(Buffer.concat(chunks, bytes), expected)
        : undefined;
    if (receipt === undefined) {
      state = "invalid";
      return;
    }
    try {
      writeJsonAtomic(path, receipt, 0o600);
      state = receipt.status;
    } catch {
      state = "storage_error";
    }
  });
  return () => state;
}

const shellCommand = (spec: JobSpec): [string, ReadonlyArray<string>] => {
  const { command, toolchain } = spec;
  if (spec.platform === "win32")
    return [process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", command]];
  // Termux and similar hosts have no /bin/sh, only an `sh` on PATH.
  const shell = NodeFS.existsSync("/bin/sh") ? "/bin/sh" : "sh";
  if (spec.capacity === undefined) {
    return toolchain === undefined
      ? [shell, ["-c", command]]
      : [
          "/etc/t3-build/bin/t3-toolchain",
          [
            "run",
            "--preset",
            toolchain.preset,
            "--cwd",
            spec.cwd,
            "--attempt",
            toolchain.attempt,
            "--receipt-fd",
            "3",
            "--",
            shell,
            "-c",
            command,
          ],
        ];
  }
  const { queueHost, excludedHosts, memoryGiB, executionMinutes } = spec.capacity;
  return [
    shell,
    [
      "-c",
      [
        "if ! git rev-parse --show-toplevel >/dev/null; then",
        '  echo "Capacity jobs require a Git worktree." >&2; exit 2',
        "fi",
        toolchain === undefined
          ? 'if ! host=$(heavy-host --mem "$1" --not "$2"); then'
          : 'if ! host=$(heavy-host --mem "$1" --not "$2" --require-command t3-toolchain); then',
        '  host="$3"',
        "fi",
        'case "$host" in ""|[![:alnum:]]*|*[![:alnum:].-]*)',
        '  echo "Capacity host selection returned an invalid host." >&2; exit 2;;',
        "esac",
        'case ",$2," in *,"${host%%.*}",*|*,"$host",*)',
        '  echo "Capacity host selection returned an excluded host." >&2; exit 2;;',
        "esac",
        toolchain === undefined
          ? 'exec remote-run --host "$host" --mem "$1" --max-time "$4" -- sh -c "$5"'
          : 'exec remote-run --host "$host" --mem "$1" --max-time "$4" --toolchain "$6" --toolchain-attempt "$7" --toolchain-receipt-fd 3 -- sh -c "$5"',
      ].join("\n"),
      "t3-job-capacity",
      String(memoryGiB),
      excludedHosts.join(","),
      queueHost,
      String(executionMinutes ?? spec.maxRunMs / 60_000),
      command,
      ...(toolchain === undefined ? [] : [toolchain.preset, toolchain.attempt]),
    ],
  ];
};

export function runJob(jobDir: string): Promise<JobStatus> {
  const spec = JSON.parse(
    NodeFS.readFileSync(NodePath.join(jobDir, JOB_FILES.spec), "utf8"),
  ) as JobSpec;
  const fd = NodeFS.openSync(NodePath.join(jobDir, JOB_FILES.output), "w");
  const output = new CappedOutput(fd, spec.outputCapBytes);
  let timedOut = false;
  let stopped = false;
  return new Promise((resolve) => {
    const [shell, args] = shellCommand(spec);
    // Its own process group, so a stop or a timeout reaches every process the command starts.
    const child = NodeChildProcess.spawn(shell, args, {
      cwd: spec.cwd,
      detached: spec.platform !== "win32",
      stdio:
        spec.toolchain === undefined
          ? ["ignore", "pipe", "pipe"]
          : ["ignore", "pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const receiptStream = child.stdio[3] as NodeStream.Readable | null | undefined;
    const toolchainState =
      spec.toolchain !== undefined && receiptStream != null
        ? captureToolchainReceipt(
            receiptStream,
            spec.toolchain,
            NodePath.join(jobDir, JOB_FILES.toolchain),
          )
        : undefined;
    let escalation: NodeJS.Timeout | undefined;
    const signalGroup = (signal: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      try {
        if (spec.platform === "win32") {
          const [command, args] = windowsTreeKill(child.pid);
          NodeChildProcess.spawnSync(command, args, { windowsHide: true });
        } else process.kill(-child.pid, signal);
      } catch {}
    };
    const end = (reason: "timeout" | "stop") => {
      if (reason === "timeout") timedOut = true;
      else stopped = true;
      signalGroup("SIGTERM");
      escalation ??= setTimeout(() => signalGroup("SIGKILL"), KILL_GRACE_MS);
    };
    const limit = setTimeout(() => end("timeout"), spec.maxRunMs);
    for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
      process.on(signal, () => end("stop"));
    }
    const stopPath = NodePath.join(jobDir, JOB_FILES.stop);
    const stopWatcher = NodeFS.watch(jobDir, () => {
      if (NodeFS.existsSync(stopPath)) end("stop");
    });
    if (NodeFS.existsSync(stopPath)) end("stop");
    // Only now may the server signal this process: without these handlers a stop would kill the
    // runner before it records the command's end.
    const identity = spec.platform === "linux" ? processIdentity(process.pid) : undefined;
    writeJsonAtomic(NodePath.join(jobDir, JOB_FILES.runner), {
      pid: process.pid,
      startedAt: new Date().toISOString(),
      ...(identity === undefined ? {} : { identity }),
    } satisfies JobRunnerRecord);
    child.stdout?.on("data", (chunk: Buffer) => output.write(chunk));
    child.stderr?.on("data", (chunk: Buffer) => output.write(chunk));
    const finish = (status: Omit<JobStatus, "endedAt" | "outputBytes" | "omittedBytes">) => {
      clearTimeout(limit);
      stopWatcher.close();
      if (escalation !== undefined) clearTimeout(escalation);
      const omittedBytes = output.finish();
      NodeFS.closeSync(fd);
      const ended: JobStatus = {
        ...status,
        ...(toolchainState === undefined ? {} : { toolchainState: toolchainState() }),
        endedAt: new Date().toISOString(),
        outputBytes: output.bytes,
        omittedBytes,
      };
      writeJsonAtomic(NodePath.join(jobDir, JOB_FILES.status), ended);
      resolve(ended);
    };
    child.on("error", (error) =>
      finish({ exitCode: null, signal: null, timedOut, stopped, error: error.message }),
    );
    child.on("close", (exitCode, signal) => finish({ exitCode, signal, timedOut, stopped }));
  });
}

/** The `__job-runner <jobDir>` fast path. */
export async function runJobRunnerCli(args: ReadonlyArray<string>): Promise<void> {
  const [jobDir] = args;
  if (jobDir === undefined) {
    process.stderr.write("__job-runner requires the job's directory.\n");
    process.exitCode = 2;
    return;
  }
  await runJob(jobDir);
  // The server reads the status file; the runner itself always exits cleanly once it is written.
  process.exit(0);
}
