const { execFile, spawn } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

class SupersededProbeError extends Error {
  constructor(message, options) {
    super(message, options);
    this.code = "ANDROID_SUPERSESSION_PROBE_FAILED";
  }
}

async function markerPresent(marker) {
  try {
    if (!(await fs.promises.stat(marker)).isFile()) {
      throw new Error("supersession marker is not a regular file");
    }
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

const REMOTE_MARKER_MISSING = 3;
const remoteMarkerProbe = `
  const fs = require("node:fs");
  (${markerPresent})(process.argv[1]).then(
    (present) => { process.exitCode = present ? 0 : ${REMOTE_MARKER_MISSING}; },
    (error) => { console.error(error.message); process.exitCode = 4; },
  );
`;
const shellQuote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";

async function probeSuperseded(
  marker,
  { host, timeoutMs = 15000, execFileImpl = execFile, localHost } = {},
) {
  const local = host === undefined || host === (localHost ?? os.hostname());
  try {
    const file = local ? process.execPath : "ssh";
    const args = local
      ? ["-e", remoteMarkerProbe, "--", marker]
      : [
          "-o",
          "BatchMode=yes",
          "--",
          host,
          `/etc/t3-build/bin/node -e ${shellQuote(remoteMarkerProbe)} -- ${shellQuote(marker)}`,
        ];
    // Only a successful stat or explicit ENOENT is authoritative. SIGKILL bounds the
    // transport even if it ignores ordinary termination.
    return await new Promise((resolve, reject) => {
      execFileImpl(
        file,
        args,
        { timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 4096 },
        (error, _stdout, stderr) => {
          if (error === null) resolve(true);
          else if (error.code === REMOTE_MARKER_MISSING) resolve(false);
          else if (error.code === 4 && stderr.trim())
            reject(new Error(stderr.trim(), { cause: error }));
          else reject(error);
        },
      );
    });
  } catch (error) {
    const where = `${marker} on ${local ? "this host" : host}`;
    throw new SupersededProbeError(`Superseded probe failed for ${where}: ${error.message}`, {
      cause: error,
    });
  }
}

// Local Linux flock operates on the inherited open file description. The
// coordinator keeps it locked after flock exits, even across await submit().
async function androidAdmission({
  directory,
  inputs,
  running,
  waitSeconds,
  submit,
  assertEligible,
}) {
  const key = createHash("sha256").update(JSON.stringify(inputs)).digest("hex");
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, key);
  const fd = fs.openSync(
    file,
    fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await new Promise((resolve, reject) => {
      const lock = spawn("flock", ["-w", String(waitSeconds), "3"], {
        stdio: ["ignore", "ignore", "inherit", fd],
      });
      running.add(lock);
      lock.once("error", reject);
      lock.once("close", (code) => {
        running.delete(lock);
        if (code === 0) resolve();
        else reject(new Error("Android admission lock interrupted or timed out"));
      });
    });

    // Only callers already holding this inode can share a result; there is no persistent cache.
    // A leader writes before unlinking, so a crash can leave a linked complete result, a torn
    // partial, or an unlinked complete one. Valid results are shared once; anything else is
    // discarded and this caller leads here instead of failing every waiter.
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.mode & 0o077) {
      throw new Error("Unsafe Android admission file");
    }
    if (stat.nlink > 1) throw new Error("Invalid Android admission lock");
    const limit = 64 * 1024;
    const readResult = () => {
      if (!stat.size || stat.size > limit) return undefined;
      try {
        const parsed = JSON.parse(fs.readFileSync(fd, "utf8"));
        return typeof parsed === "string" && parsed.length > 0 ? parsed : undefined;
      } catch {
        return undefined;
      }
    };
    const existing = readResult();
    if (existing !== undefined) {
      // A caller superseded while it waited gets no shared success; the file stays for the
      // next eligible caller instead of being consumed by this rejection.
      if (assertEligible) await assertEligible();
      if (stat.nlink === 1) fs.unlinkSync(file);
      return existing;
    }

    // Lead on this inode, keeping its link until the result is published: a partial result is
    // truncated in place, never unlinked early, so callers arriving during the takeover queue on
    // this same inode. On failure the empty linked inode lets one waiter take over.
    const hadPartial = stat.size > 0;
    if (hadPartial) fs.ftruncateSync(fd, 0);
    // Rechecked here, after any wait on the lock and immediately before submit spawns work:
    // a follower that queued behind a failed leader must not take over once superseded.
    if (assertEligible) await assertEligible();
    const output = await submit();
    const filtered = output
      .split("\n")
      .filter((line) => /^(ANDROID_APK|FORK_RELEASE_ANDROID) /.test(line))
      .join("\n");
    // A resultless success publishes nothing and keeps the link: the next waiter takes over on
    // this same inode, so late callers queue on one generation instead of submitting in parallel.
    if (!filtered) return output;
    const result = JSON.stringify(filtered);
    if (Buffer.byteLength(result) > limit) throw new Error("Oversized Android admission result");
    const bytes = Buffer.from(result);
    let written = 0;
    while (written < bytes.length) {
      written += fs.writeSync(fd, bytes, written, bytes.length - written, written);
    }
    if (fs.fstatSync(fd).nlink === 1) fs.unlinkSync(file);
    return output;
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = { androidAdmission, probeSuperseded, SupersededProbeError };
