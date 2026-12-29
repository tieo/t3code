const { spawn } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

// Local Linux flock operates on the inherited open file description. The
// coordinator keeps it locked after flock exits, even across await submit().
async function androidAdmission({ directory, inputs, running, waitSeconds, submit }) {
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
      if (stat.nlink === 1) fs.unlinkSync(file);
      return existing;
    }

    // Lead on this inode, keeping its link until the result is published: a partial result is
    // truncated in place, never unlinked early, so callers arriving during the takeover queue on
    // this same inode. On failure the empty linked inode lets one waiter take over.
    const hadPartial = stat.size > 0;
    if (hadPartial) fs.ftruncateSync(fd, 0);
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

module.exports = { androidAdmission };
