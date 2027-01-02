/**
 * Plan a same-tag Android attach against already-published assets (name ->
 * "sha256:<hex>" digest): matching assets are skipped, missing assets are
 * uploaded, and any digest mismatch throws before any write so published
 * APK bytes are never replaced.
 */
function androidAttachPlan(existingDigests, expectedDigests) {
  const upload = [];
  const skip = [];
  for (const [name, expected] of Object.entries(expectedDigests)) {
    const existing = existingDigests?.[name];
    if (existing === undefined) {
      upload.push(name);
      continue;
    }
    if (existing !== `sha256:${expected}`) {
      throw new Error(
        `Published asset ${name} digest ${existing} does not match the built ${expected}; refusing to replace published bytes`,
      );
    }
    skip.push(name);
  }
  return { upload, skip };
}

/**
 * Attach Android assets to an existing release without overwriting: uploads
 * only missing assets, then updates SHA256SUMS last only when its digest
 * differs from the built one. A digest mismatch throws before any write.
 */
async function attachAndroidAssets({
  existingDigests,
  expectedDigests,
  sumsDigest,
  uploadAssets,
  uploadSums,
}) {
  const plan = androidAttachPlan(existingDigests, expectedDigests);
  if (plan.upload.length > 0) {
    await uploadAssets(plan.upload);
  }
  let sumsUpdated = false;
  if (existingDigests?.SHA256SUMS !== `sha256:${sumsDigest}`) {
    await uploadSums();
    sumsUpdated = true;
  }
  return { uploaded: plan.upload, skipped: plan.skip, sumsUpdated };
}

/**
 * Merge built checksum entries into the published SHA256SUMS text: every
 * published entry is preserved, expected entries not already present are
 * appended, and a digest conflict or malformed published line throws before
 * any write. Returns merged text with a trailing newline.
 */
function mergeSumsEntries(publishedText, expectedEntries) {
  const lines = [];
  const publishedByName = new Map();
  for (const raw of String(publishedText ?? "").split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const match = /^([a-f0-9]{64})  (.+)$/.exec(line);
    if (!match) {
      throw new Error(`Published SHA256SUMS line is malformed: ${line}; refusing to overwrite it`);
    }
    const [, digest, name] = match;
    const prior = publishedByName.get(name);
    if (prior !== undefined && prior !== digest) {
      throw new Error(
        `Published SHA256SUMS has conflicting entries for ${name}; refusing to overwrite it`,
      );
    }
    if (prior === undefined) {
      publishedByName.set(name, digest);
      lines.push(line);
    }
  }
  for (const { name, sha256 } of expectedEntries) {
    if (!/^[a-f0-9]{64}$/.test(sha256 ?? "")) {
      throw new Error(`Built checksum entry for ${name} is not a SHA-256 digest`);
    }
    const published = publishedByName.get(name);
    if (published !== undefined) {
      if (published !== sha256) {
        throw new Error(
          `Published SHA256SUMS entry for ${name} (${published}) does not match the built ${sha256}; refusing to overwrite published bytes`,
        );
      }
      continue;
    }
    lines.push(`${sha256}  ${name}`);
    publishedByName.set(name, sha256);
  }
  return `${lines.join("\n")}\n`;
}

function releaseProfile(profile, full) {
  if (full && profile !== undefined && profile !== "safe") {
    throw new Error("--full requires the safe release profile");
  }
  const value = full ? "safe" : (profile ?? "fast");
  if (value !== "fast" && value !== "medium" && value !== "safe") {
    throw new Error("--profile must be fast, medium, or safe");
  }
  return value;
}

function matchingReleaseImage(checkImage, archiveImage) {
  return (
    typeof checkImage === "string" &&
    /^(?:sha256:)?[a-f0-9]{64}$/.test(checkImage) &&
    checkImage === archiveImage
  );
}

function archiveFromReceipts(sha, gate, archive) {
  const name = `t3-${archive.version}-linux-x64.tar.gz`;
  const tagPrefix = `fork-v${archive.version}-`;
  const tagCommit = archive.tag.startsWith(tagPrefix) ? archive.tag.slice(tagPrefix.length) : "";
  if (
    archive.sha !== sha ||
    gate.sha !== sha ||
    !matchingReleaseImage(gate.imageId, archive.imageId) ||
    !/^\d+\.\d+\.\d+(?:-[\w.]+)?$/.test(archive.version) ||
    !/^[a-f0-9]{7,40}$/.test(tagCommit) ||
    !sha.startsWith(tagCommit) ||
    archive.files.length !== 2 ||
    !archive.files.includes(name) ||
    !archive.files.includes("SHA256SUMS")
  ) {
    throw new Error("Archive and release gate receipts do not match the requested release");
  }
  return name;
}

function publishedCliCheckBase({ release, sums, refs, target, isAncestor }) {
  const fail = (message) => {
    throw new Error(`${message}. Pass --check-base with an explicit ancestor`);
  };
  const tag = release?.tagName;
  const match = /^fork-v(\d+\.\d+\.\d+(?:-[\w.]+)?)-([a-f0-9]{7,40})$/.exec(tag);
  if (!match || release.isDraft !== false || !Array.isArray(release.assets)) {
    return fail("The latest release is not a published CLI archive");
  }

  const name = `t3-${match[1]}-linux-x64.tar.gz`;
  const archive = release.assets.find((asset) => asset?.name === name);
  const digest = /^sha256:([a-f0-9]{64})$/.exec(archive?.digest)?.[1];
  if (
    !digest ||
    !release.assets.some((asset) => asset?.name === "SHA256SUMS") ||
    !sums.trim().split("\n").includes(`${digest}  ${name}`)
  ) {
    return fail("The latest CLI archive checksum could not be verified");
  }

  const tagRef = `refs/tags/${tag}`;
  const hashes = new Map(
    refs
      .trim()
      .split("\n")
      .map((line) => {
        const [sha, ref] = line.split("\t");
        return [ref, sha];
      }),
  );
  const sha = hashes.get(`${tagRef}^{}`) ?? hashes.get(tagRef);
  if (
    !/^[a-f0-9]{40}$/.test(sha) ||
    !sha.startsWith(match[2]) ||
    sha === target ||
    !isAncestor(sha, target)
  ) {
    return fail(`Published release ${tag} is not a strict ancestor of the candidate`);
  }
  return sha;
}

// The release planner only narrows a complete, successful baseline. A change to
// the workspace graph or test scripts must first establish another baseline.
function selectSuites(names, receipt, fingerprint, changes, ci) {
  if (
    !receipt ||
    !/^[a-f0-9]{40}$/.test(receipt.sha) ||
    receipt.fingerprint !== fingerprint ||
    !Array.isArray(receipt.passed) ||
    receipt.passed.length !== names.length ||
    !names.every((name) => receipt.passed.includes(name))
  )
    return names;

  const packages = ci.readWorkspace();
  const tested = new Set(
    packages.filter((pkg) => pkg.hasTest || pkg.name === "@t3tools/web").map((pkg) => pkg.name),
  );
  if (!names.every((name) => tested.has(name))) return names;
  const paths = changes(receipt.sha);
  if (!Array.isArray(paths) || paths.some((path) => !path || /[\r\n]/.test(path))) return names;
  const { affected } = ci.decide(paths, packages, false);
  return names.filter((name) => affected.includes(name));
}

function validationSuites(names, receipt, sha, fingerprint) {
  if (
    !receipt ||
    receipt.sha !== sha ||
    receipt.fingerprint !== fingerprint ||
    !Array.isArray(receipt.passed) ||
    new Set(receipt.passed).size !== receipt.passed.length ||
    !receipt.passed.every((name) => names.includes(name))
  )
    return names;
  return names.filter((name) => !receipt.passed.includes(name));
}

// Remaining validation sets whose peak was measured on the release host, installation included.
// Suite count alone cannot tell these checks from a browser or server suite, so a set
// gets a smaller reservation only when all its suites sit inside one measured set.
const SMALL_SUITES = [
  "@t3tools/oxlint-plugin-t3code",
  "@t3tools/task-cache",
  "effect-acp",
  "effect-codex-app-server",
];
const MEASURED_VALIDATION = [
  { peakGiB: 2.26, suites: SMALL_SUITES },
  // fork-validation-169fe41, heavy-queue job mxn2c8yj076b1a.
  {
    peakGiB: 2.94,
    suites: [...SMALL_SUITES, "@t3tools/contracts", "@t3tools/secret-provider-core"],
  },
];
const HEADROOM = 1.2;

// The key carries the reservation, so a validation queued under one sizing never runs
// after the sizing changed; the fingerprint ties it to the measured toolchain's lockfile.
function smallValidationKey(remaining, fingerprint) {
  if (remaining.length === 0 || !/^[a-f0-9]{64}$/.test(fingerprint)) return undefined;
  const covering = MEASURED_VALIDATION.filter((set) =>
    remaining.every((name) => set.suites.includes(name)),
  ).toSorted((a, b) => a.peakGiB - b.peakGiB)[0];
  if (!covering) return undefined;
  return `${fingerprint}:${Math.ceil(covering.peakGiB * HEADROOM)}`;
}

// The reservation in GiB a key from smallValidationKey stands for.
const ANDROID_PACKAGES = { mobile: "com.t3tools.t3code", nitro: "com.t3tools.nitrotrial" };
const ANDROID_ABIS = ["arm64-v8a", "x86_64"];

// Each finished group in receipt text: the receipt line's JSON, its APK lines' JSON, and both raw.
function* androidGroups(text, buildPrefix, apkPrefix) {
  let apks = [];
  for (const line of text.split("\n")) {
    if (line.startsWith(apkPrefix)) {
      apks.push(line);
      continue;
    }
    if (!line.startsWith(buildPrefix)) continue;
    const group = apks;
    apks = [];
    try {
      yield {
        receipt: JSON.parse(line.slice(buildPrefix.length)),
        built: group.map((entry) => JSON.parse(entry.slice(apkPrefix.length))),
        text: [...group, line].join("\n"),
      };
    } catch {
      // A receipt cut short by a full disk or a kill is no build to reuse.
    }
  }
}

// The recorded identity of one build, consistent within itself: both apps, their packages and
// file names, one versionCode, both ABIs, one certificate, one toolchain, all for `sha`.
function androidIdentityMatches(receipt, built, sha) {
  const apps = built.map((apk) => apk.app).toSorted();
  return (
    receipt.sha === sha &&
    typeof receipt.outDir === "string" &&
    receipt.outDir.length > 0 &&
    apps.length === 2 &&
    apps[0] === "mobile" &&
    apps[1] === "nitro" &&
    new Set(built.map((apk) => apk.versionCode)).size === 1 &&
    new Set(built.map((apk) => apk.certificateSha256)).size === 1 &&
    new Set(built.map((apk) => apk.toolchainSha256)).size === 1 &&
    built.every(
      (apk) =>
        apk.sha === sha &&
        /^[a-f0-9]{64}$/.test(apk.sha256) &&
        apk.packageId === ANDROID_PACKAGES[apk.app] &&
        apk.name === `t3code-${apk.app}-android-${apk.versionCode}.apk` &&
        Number.isInteger(apk.versionCode) &&
        apk.versionCode > 0 &&
        /^[a-f0-9]{64}$/.test(apk.certificateSha256) &&
        /^[a-f0-9]{64}$/.test(apk.toolchainSha256) &&
        /^[a-f0-9]{64}$/.test(apk.gradleWrapperSha256) &&
        /^[a-f0-9]{64}$/.test(apk.buildScriptSha256) &&
        ANDROID_ABIS.every((abi) => apk.nativeCode?.includes(`'${abi}'`)),
    )
  );
}

/** Every finished build of `sha` in receipt text, each naming the staged files in its own directory. */
function androidReceiptCandidates(text, sha, buildPrefix, apkPrefix) {
  const candidates = [];
  for (const { receipt, built } of androidGroups(text, buildPrefix, apkPrefix)) {
    if (androidIdentityMatches(receipt, built, sha)) {
      candidates.push({
        outDir: receipt.outDir,
        files: built.map(({ app, name, sha256, gradleWrapperSha256, buildScriptSha256 }) => ({
          app,
          name,
          sha256,
          gradleWrapperSha256,
          buildScriptSha256,
        })),
      });
    }
  }
  return candidates;
}

/** The first finished build of `sha` in receipt text, naming its staged files, or undefined. */
function androidReceiptIdentity(text, sha, buildPrefix, apkPrefix) {
  return androidReceiptCandidates(text, sha, buildPrefix, apkPrefix)[0];
}

/**
 * An earlier finished build of `sha` whose staged bytes still verify, or undefined. `expected`
 * pins version, certificate, toolchain, wrappers, and build scripts (null pin reuses nothing).
 * `staged` maps "outDir/name" paths to digests hashed from that receipt's own directory.
 */
function reusableAndroid(text, sha, buildPrefix, apkPrefix, expected, staged) {
  for (const { receipt, built, text: groupText } of androidGroups(text, buildPrefix, apkPrefix)) {
    if (!androidIdentityMatches(receipt, built, sha)) continue;
    const [versionCode] = built.map((apk) => apk.versionCode);
    const [certificateSha256] = built.map((apk) => apk.certificateSha256);
    const [toolchainSha256] = built.map((apk) => apk.toolchainSha256);
    if (expected?.versionCode !== undefined && expected.versionCode !== versionCode) continue;
    if (
      expected?.certificateSha256 !== undefined &&
      expected.certificateSha256 !== certificateSha256
    )
      continue;
    if (expected && "toolchainSha256" in expected && expected.toolchainSha256 !== toolchainSha256)
      continue;
    // Wrapper and build-script identities are per app; a present pin (including null) must match both.
    if (
      expected &&
      "gradleWrappers" in expected &&
      (!expected.gradleWrappers ||
        built.some((apk) => expected.gradleWrappers[apk.app] !== apk.gradleWrapperSha256))
    )
      continue;
    if (
      expected &&
      "buildScripts" in expected &&
      (!expected.buildScripts ||
        built.some((apk) => expected.buildScripts[apk.app] !== apk.buildScriptSha256))
    )
      continue;
    // Bytes count only from this receipt's own directory, never another receipt's staging.
    if (!built.every((apk) => staged?.[`${receipt.outDir}/${apk.name}`] === apk.sha256)) continue;
    return groupText;
  }
  return undefined;
}

/**
 * True when a heavy-queue record died at its cgroup memory cap, so its peakGB was truncated by
 * the limit rather than measuring what the workload actually needed.
 */
function hitMemoryLimit(record) {
  if (record?.oomScope === "job") return true;
  return (
    typeof record?.memoryLimitGiB === "number" &&
    record.memoryLimitGiB > 0 &&
    typeof record.peakGB === "number" &&
    record.peakGB >= record.memoryLimitGiB * 0.95 &&
    record.code !== 0
  );
}

/**
 * Release step memory ask in GiB: 1.25x the highest recent peak (half-GiB steps), capped by the
 * batch slice ceiling. A run killed at its cgroup cap escalates to at least fallback or 1.25x cap.
 */
function stepMem(
  records,
  kind,
  fallback,
  ceiling = Number.POSITIVE_INFINITY,
  windowSize = STEP_RUNS,
) {
  const label = `fork-${kind}`;
  const matched = records
    .filter(
      (record) =>
        (record.label === label || record.label?.startsWith(`${label}-`)) &&
        typeof record.peakGB === "number",
    )
    .slice(-windowSize);
  const capped = matched.filter(hitMemoryLimit);
  if (matched.length < 2 && capped.length === 0) return Math.min(fallback, ceiling);
  const needs = matched.map((record) => {
    const base = Math.ceil(record.peakGB * 1.25 * 2) / 2;
    if (!hitMemoryLimit(record)) return base;
    const hitCap = Math.max(record.memoryLimitGiB ?? 0, record.peakGB);
    return Math.max(fallback, Math.ceil(hitCap * 1.25 * 2) / 2);
  });
  return Math.min(Math.max(...needs), ceiling);
}
const STEP_RUNS = 5;
// Small single-file releases peak under 2 GiB while multi-package runs (knip + type-aware lint +
// tests) peak at 8 to 9.3 GiB. Keep a longer window and an 8 GiB floor (12 GiB cgroup cap in
// heavy-queue) so a streak of tiny releases cannot starve the next code release into OOM.
const CHECKS_RUNS = 10;
const CHECK_MEM_FLOOR = 8;

/**
 * Checks step ask: measured peaks when >=2 runs (or a cap-hit) exist, else recorded asks or
 * fallback, floored at CHECK_MEM_FLOOR (capped by ceiling) so tiny-diff streaks cannot cause OOM.
 */
function checksMemAsk(
  records,
  asked,
  fallback,
  ceiling = Number.POSITIVE_INFINITY,
  floor = CHECK_MEM_FLOOR,
) {
  const peaks = records.filter(
    (record) =>
      (record.label === "fork-checks" || record.label?.startsWith("fork-checks-")) &&
      typeof record.peakGB === "number",
  );
  const hasCapHit = peaks.slice(-CHECKS_RUNS).some(hitMemoryLimit);
  const measured =
    peaks.length >= 2 || hasCapHit
      ? stepMem(records, "checks", fallback, ceiling, CHECKS_RUNS)
      : asked.length > 0
        ? Math.max(...asked)
        : fallback;
  return Math.min(Math.max(measured, floor), ceiling);
}

/**
 * Checks worker memory in GiB: an explicit --check-mem wins, then an explicit --mem, else the
 * computed checks ask the release printed. Validate-only used the plain 8 GiB default before,
 * submitting workers under a printed 15 GiB ask whose proven peak was 11.83 GiB.
 */
function checksWorkerMem({ checkMem, mem, asksChecks }) {
  if (checkMem !== undefined) return checkMem;
  if (mem !== undefined) return mem;
  return asksChecks;
}

/**
 * The largest memory ask in GiB a release step makes on a batch slice whose MemoryMax is
 * memoryMax bytes: a GiB below the slice, since work outside heavy-queue holds some of the slice
 * and an ask of the whole slice would wait for it to be empty.
 */
function askCeiling(memoryMax) {
  return /^\d+$/.test(memoryMax.trim())
    ? Math.floor(Number(memoryMax) / 2 ** 30) - 1
    : Number.POSITIVE_INFINITY;
}

/**
 * The largest CPU ask (whole cores) a batch step makes on a batch slice whose
 * CPUQuotaPerSecUSec is `cpuQuota` (e.g. "12s", "6s", "1500ms", "1min 30s", "infinity").
 */
function cpuAskCeiling(cpuQuota) {
  const text = String(cpuQuota ?? "").trim();
  if (!text || text === "infinity") return Number.POSITIVE_INFINITY;
  let seconds = 0;
  let matched = false;
  for (const part of text.split(/\s+/)) {
    const match = /^(\d+(?:\.\d+)?)(min|ms|us|s)$/.exec(part);
    if (!match) return Number.POSITIVE_INFINITY;
    matched = true;
    const value = Number(match[1]);
    const unit = match[2];
    if (unit === "min") seconds += value * 60;
    else if (unit === "s") seconds += value;
    else if (unit === "ms") seconds += value / 1000;
    else if (unit === "us") seconds += value / 1_000_000;
  }
  if (!matched || !Number.isFinite(seconds) || seconds <= 0) return Number.POSITIVE_INFINITY;
  return Math.max(1, Math.floor(seconds));
}

/**
 * The checks step's CPU ask: up to `maxCpus` cores, bounded by the build host's
 * batch.slice CPUQuotaPerSecUSec so it never exceeds host CPU governance.
 */
function checksCpuAsk(cpuCeiling, maxCpus = 12, fallback = 8) {
  return Number.isFinite(cpuCeiling)
    ? Math.max(1, Math.min(maxCpus, Math.floor(cpuCeiling)))
    : fallback;
}

function validationKeyMem(key) {
  const match = /^[a-f0-9]{64}:([1-9][0-9]?)$/.exec(key);
  return match ? match[1] : undefined;
}

const ANDROID_INPUT_PREFIXES = [
  "apps/mobile/",
  "apps/mobile-nitro/",
  "packages/client-runtime/",
  "packages/contracts/",
  "packages/shared/",
  "native/libghostty-vt/",
  "patches/",
];
const ANDROID_INPUT_FILES = new Set([
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "package.json",
  "fork/releaser/android.ts",
]);
const ANDROID_APPS = ["@t3tools/mobile", "@t3tools/mobile-nitro"];

function androidInputPrefixes(packages) {
  const prefixes = new Set(ANDROID_INPUT_PREFIXES);
  if (!Array.isArray(packages)) return prefixes;
  const byName = new Map(packages.map((pkg) => [pkg.name, pkg]));
  const seen = new Set();
  const queue = [...ANDROID_APPS];
  while (queue.length > 0) {
    const name = queue.pop();
    if (seen.has(name)) continue;
    seen.add(name);
    const pkg = byName.get(name);
    if (!pkg) continue;
    if (typeof pkg.dir === "string" && pkg.dir) prefixes.add(`${pkg.dir.replace(/\/+$/, "")}/`);
    for (const dep of pkg.deps ?? []) queue.push(dep);
  }
  return prefixes;
}

/** Whether any changed path can affect the signed Android APKs; malformed lists fail open. */
function androidInputsChanged(paths, packages) {
  if (!Array.isArray(paths) || paths.some((file) => !file || /[\r\n]/.test(file))) return true;
  const prefixes = [...androidInputPrefixes(packages)];
  return paths.some(
    (file) => ANDROID_INPUT_FILES.has(file) || prefixes.some((prefix) => file.startsWith(prefix)),
  );
}

/**
 * Most recently published non-draft fork release carrying apks.json and both Android APKs
 * whose commit is a strict ancestor of `target`.
 */
function latestAndroidReleaseBase({ releases, target, isAncestor }) {
  if (!Array.isArray(releases)) return undefined;
  const ordered = releases
    .filter((release) => release && release.draft === false)
    .toSorted(
      (a, b) =>
        (Date.parse(b.published_at || b.created_at || "") || 0) -
        (Date.parse(a.published_at || a.created_at || "") || 0),
    );
  for (const release of ordered) {
    const tag = release.tag_name;
    const match =
      typeof tag === "string"
        ? /^fork-v\d+\.\d+\.\d+(?:-[\w.]+)?-([a-f0-9]{7,40})$/.exec(tag)
        : null;
    if (!match || !Array.isArray(release.assets)) continue;
    const names = release.assets
      .map((asset) => asset?.name)
      .filter((name) => typeof name === "string");
    if (
      !names.includes("apks.json") ||
      !names.some((name) => /^t3code-mobile-android-\d+\.apk$/.test(name)) ||
      !names.some((name) => /^t3code-nitro-android-\d+\.apk$/.test(name))
    ) {
      continue;
    }
    const sha = release.target_commitish;
    if (
      typeof sha === "string" &&
      /^[a-f0-9]{40}$/.test(sha) &&
      sha.startsWith(match[1]) &&
      sha !== target &&
      isAncestor(sha, target)
    ) {
      return { tag, sha };
    }
  }
  return undefined;
}

// Coalescing: a release for a rev on main supersedes older same-kind release
// units (ancestors of the new rev, or diverged revs no longer on main), so
// concurrent descendant/diverged builds do not starve the queue. A rev that
// is not itself on main never cancels anything.
function shouldCancelSupersededRelease({
  sameRev,
  otherIsAncestorOfNew,
  otherIsAncestorOfMain,
  newIsAncestorOfMain,
  otherAndroidPending = false,
  newCliOnly = false,
}) {
  if (sameRev || !newIsAncestorOfMain) return false;
  // A CLI-only successor (Android skipped by flag or by unchanged mobile
  // inputs) must not cancel an ancestor whose Android delivery is still
  // pending: nobody would ever upload those APKs (ef8b34b lost its Android
  // build to a --skip-android successor on 2026-12-24).
  if (otherAndroidPending && newCliOnly) return false;
  return otherIsAncestorOfNew || !otherIsAncestorOfMain;
}

/**
 * Whether a release log shows a published CLI whose Android delivery has not
 * completed and was not deliberately skipped. Deliberate skips log
 * "Skipping Android APKs", so they never hold a successor up.
 */
function androidDeliveryPending(logText) {
  const text = String(logText ?? "");
  if (!/"published"\s*:\s*true/.test(text)) return false;
  if (text.includes("FORK_RELEASE_ANDROID ")) return false;
  if (text.includes("Skipping Android APKs")) return false;
  return true;
}

// A starter is stale when a newer same-kind unit for a descendant rev on main
// is already active: starting anyway would run two tip builds at once.
function isStaleReleaseStarter({ sameRev, newIsAncestorOfOther, otherIsAncestorOfMain }) {
  return !sameRev && newIsAncestorOfOther && otherIsAncestorOfMain;
}

function releasePriority(value) {
  const priority = value ?? "normal";
  if (priority !== "normal" && priority !== "p0") {
    throw new Error("--priority must be p0 or normal");
  }
  return priority;
}

function releaseUnitRev(unitName) {
  const match =
    /^fork-release-(connector-)?([a-f0-9]{7,40})(?:-[^.]*?)?\.service$/.exec(unitName) ??
    /^fork-release-(connector-)?([a-f0-9]{7,40})(?:-[^.]*?)?$/.exec(unitName);
  if (!match) return null;
  return {
    kind: match[1] === undefined ? "release" : "connector",
    short: match[2],
    trial: unitName.includes("-trial"),
    priority: unitName
      .replace(/\.service$/, "")
      .split("-")
      .includes("p0")
      ? "p0"
      : "normal",
  };
}

// Queued heavy-queue jobs of lower priority (or of a superseded rev) may be
// preempted by a p0/tip build; a running job never is.
function shouldPreemptPendingReleaseJob({ state, otherPriority, newPriority, superseded }) {
  if (state === "running") return false;
  if (superseded) return true;
  return newPriority === "p0" && otherPriority !== "p0";
}

function pendingReleaseJobsToCancel(jobs, { supersededShas = [], newPriority = "normal" } = {}) {
  if (!Array.isArray(jobs)) return [];
  const cancelled = [];
  for (const job of jobs) {
    if (!job || typeof job.id !== "string" || typeof job.label !== "string") continue;
    if (!job.label.startsWith("fork-")) continue;
    const sha = /--sha ([a-f0-9]{7,40})/.exec(typeof job.cmd === "string" ? job.cmd : "")?.[1];
    const superseded =
      sha !== undefined &&
      supersededShas.some((other) => other.startsWith(sha) || sha.startsWith(other));
    if (
      shouldPreemptPendingReleaseJob({
        state: job.state,
        otherPriority: job.priority === "p0" ? "p0" : "normal",
        newPriority,
        superseded,
      })
    ) {
      cancelled.push(job.id);
    }
  }
  return cancelled;
}

// `systemctl --user list-jobs --no-legend` lines: "<id> <unit> <type> <state>".
// Queued-but-not-started units sit here, invisible to list-units --state=active.
function systemdJobsForUnits(text) {
  const jobs = [];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const [id, unit] = line.trim().split(/\s+/);
    if (/^\d+$/.test(id ?? "") && unit?.startsWith("fork-release-")) jobs.push({ id, unit });
  }
  return jobs;
}

/**
 * Gate-failure taxonomy: FAIL/assertions are real reds; timeouts, OOM kills and
 * transport failures retry once; anything else stops as unknown.
 */
function classifyGateFailure({ exitCode, logText } = {}) {
  const text = String(logText ?? "").replace(/\u001b\[[0-9;]*m/g, "");
  const steps = [];
  const summary = text.split("check:changed summary")[1] ?? "";
  for (const line of summary.split("\n")) {
    const [outcome, step, time] = line.trim().split(/\s{2,}/);
    if (outcome === "FAIL" || outcome === "TIMEOUT") {
      steps.push({ step: step ?? "unknown", outcome, time: time ?? "" });
    }
  }
  const files = [
    ...new Set(
      text
        .split("\n")
        .filter((line) => /FAIL|AssertionError|✗|×/.test(line))
        .flatMap((line) =>
          [...line.matchAll(/[\w/@][\w/@.-]*\.(?:test|spec)\.[tj]sx?/g)].map((m) => m[0]),
        ),
    ),
  ];
  const failedSteps = steps.filter((step) => step.outcome === "FAIL").map((step) => step.step);
  const flakeSignal = steps.find((step) => step.outcome === "TIMEOUT")
    ? `check:changed step timed out: ${steps.find((step) => step.outcome === "TIMEOUT").step}`
    : /heavy-queue had no room|QUEUE_GAVE_UP/.test(text)
      ? "heavy-queue had no room"
      : exitCode === 124 || exitCode === 137
        ? `killed or timed out (exit ${exitCode})`
        : /\bOOMKilled\b|Out of memory|Killed process|signal SIG(KILL|TERM)\b/.test(text)
          ? "out of memory"
          : /\b(?:ETIMEDOUT|ECONNRESET|ENOSPC|EAI_AGAIN)\b|timed out|TimeoutError|fetch failed|network/i.test(
                text,
              )
            ? "timeout or transport failure"
            : undefined;
  const red = failedSteps.length > 0 || files.length > 0 || /AssertionError/.test(text);
  const kind = red ? "red" : flakeSignal ? "flake" : "unknown";
  return {
    kind,
    retry: kind === "flake",
    steps: steps.map((step) => `${step.step}: ${step.outcome} ${step.time}`.trim()),
    files,
    reason: red
      ? failedSteps.length > 0
        ? `check:changed failed: ${failedSteps.join(", ")}`
        : "assertion failures in the gate log"
      : (flakeSignal ?? "no FAIL, assertion, or infra signal in the gate log"),
  };
}

// Capability version a launch requires: a checkout predating the serializer
// has no supersede logic and would bypass coalescing unserialized, so it
// refuses to launch. Capability, not commit ancestry: rebases rewrite ids.
// Version 2 also carries the Cards/migration admission check below: a
// checkout at version 1 could supersede a good lane with a candidate whose
// Cards screens or migration history had regressed (cf617b0 killed
// 40e7867's Android lane on 2027-01-02).
const RELEASER_SERIALIZER_VERSION = 3;

/**
 * Why this checkout must refuse to launch, or undefined when it may proceed.
 * `serializerVersion` comes from this checkout's own selection.cjs (absent
 * in predating checkouts) and `hasSupersede` whether this checkout's
 * release.ts actually carries the supersede capability.
 */
function serializerCapabilityReason({ headRev, serializerVersion, hasSupersede }) {
  if (typeof headRev !== "string" || !/^[a-f0-9]{40}$/.test(headRev)) {
    return "cannot resolve this checkout's revision";
  }
  if (typeof serializerVersion !== "number" || serializerVersion < RELEASER_SERIALIZER_VERSION) {
    return `checkout at ${headRev.slice(0, 7)} predates the releaser serializer (capability absent)`;
  }
  if (!hasSupersede) {
    return `checkout at ${headRev.slice(0, 7)} predates the releaser serializer (supersede capability missing)`;
  }
  return undefined;
}

// Admission: a candidate may not launch (and so may not supersede a running
// lane) unless its tree carries the required Cards source wires and the
// canonical migration sequence. `files` maps repo paths to file text at the
// candidate rev (missing path = empty). Mirrors the promotion gate wires:
// every Cards surface passes its filter into the deck atom, no surface
// snoozes directly with INDEFINITE_SNOOZE_UNTIL, Nitro picks a snooze via
// chooseThreadSnooze, Nitro request cards keep their footer above the
// keyboard (KeyboardInset) and the moving question subtree is clipped below
// the header (overflow hidden on the flex:1 View), and Migrations.ts carries
// 210/211/212 in order.
const CARDS_ADMISSION_SCREENS = [
  "apps/web/src/components/chat/AttentionDeck.tsx",
  "apps/mobile/src/features/threads/CardsScreen.tsx",
  "apps/mobile-nitro/src/features/thread/CardsScreen.tsx",
];
const CARDS_ADMISSION_NITRO = "apps/mobile-nitro/src/features/thread/CardsScreen.tsx";
const CARDS_ADMISSION_NITRO_REQUEST_CARDS =
  "apps/mobile-nitro/src/features/thread/RequestCards.tsx";
const CARDS_ADMISSION_KEYBOARD_INSET = "<KeyboardInset layout={{ flex: 1, gap: 8 }}>";
const CARDS_ADMISSION_PREVIEW_CLIP = '<View layout={{ flex: 1, overflow: "hidden" }}>';
const CARDS_ADMISSION_MIGRATIONS = "apps/server/src/persistence/Migrations.ts";
const CARDS_ADMISSION_MIGRATION_NAMES = [
  "210_BackgroundCommandPayloadOuterGuard",
  "211_BackgroundCommandIndexJsonValid",
  "212_CardReviewJournal",
];

function cardsAdmissionReason(files) {
  const text = (path) => String(files?.[path] ?? "");
  for (const screen of CARDS_ADMISSION_SCREENS) {
    const body = text(screen);
    if (!body.includes("cardsDeckAtom(scope, filter)")) {
      return `${screen} does not pass filter into cardsDeckAtom(scope, filter)`;
    }
    if (body.includes("INDEFINITE_SNOOZE_UNTIL")) {
      return `${screen} snoozes directly with INDEFINITE_SNOOZE_UNTIL instead of the snooze picker`;
    }
  }
  if (!text(CARDS_ADMISSION_NITRO).includes("chooseThreadSnooze(")) {
    return `${CARDS_ADMISSION_NITRO} does not call chooseThreadSnooze(`;
  }
  if (!text(CARDS_ADMISSION_NITRO).includes(CARDS_ADMISSION_PREVIEW_CLIP)) {
    return `${CARDS_ADMISSION_NITRO} does not clip the question subtree with ${CARDS_ADMISSION_PREVIEW_CLIP}`;
  }
  if (!text(CARDS_ADMISSION_NITRO_REQUEST_CARDS).includes(CARDS_ADMISSION_KEYBOARD_INSET)) {
    return `${CARDS_ADMISSION_NITRO_REQUEST_CARDS} does not keep its footer above the keyboard with ${CARDS_ADMISSION_KEYBOARD_INSET}`;
  }
  const migrations = text(CARDS_ADMISSION_MIGRATIONS);
  let previous = -1;
  for (const name of CARDS_ADMISSION_MIGRATION_NAMES) {
    const at = migrations.indexOf(name);
    if (at < 0) return `${CARDS_ADMISSION_MIGRATIONS} is missing ${name}`;
    if (at < previous) return `${CARDS_ADMISSION_MIGRATIONS} lists ${name} out of canonical order`;
    previous = at;
  }
  return undefined;
}

// The systemd unit this process runs in, parsed from /proc/self/cgroup, or
// undefined outside a unit. A launcher that names its systemd-run unit
// fork-release-<rev> collides with the child unit releaseInUnit would spawn:
// active() then sees the launcher itself and follows it forever.
function systemdUnitFromCgroup(text) {
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const segments = line.split(":").at(-1)?.split("/").filter(Boolean) ?? [];
    // The innermost segment is this process's own unit/scope.
    const own = segments.at(-1);
    if (own && /\.(?:service|scope)$/.test(own)) return own;
  }
  return undefined;
}

/** True when the unit this process runs in is the very unit it would spawn. */
function releaseUnitCollision(ownUnit, targetUnit) {
  const normalize = (unit) =>
    typeof unit === "string" ? unit.replace(/\.(?:service|scope)$/, "") : undefined;
  const own = normalize(ownUnit);
  return own !== undefined && own === normalize(targetUnit);
}

/** Publication identity ignoring priority (kind, rev, profile, trial-ness):
 * a second caller joins the existing unit instead of starting a duplicate.
 * Undefined for non-release units. */
function publicationKey(unitName) {
  const parsed = releaseUnitRev(unitName);
  if (parsed === null) return undefined;
  const base = String(unitName)
    .replace(/^fork-release-/, "")
    .replace(/\.service$/, "");
  const rest = base
    .slice(base.indexOf(parsed.short) + parsed.short.length)
    .split("-")
    .filter((token) => token && token !== "p0" && token !== "trial");
  return [parsed.kind, parsed.short, rest.join("-"), parsed.trial ? "trial" : "live"].join(":");
}

const GATE_FAILURE_PREFIX = "FORK_GATE_FAILURE ";

/** The last taxonomy line a release log published, or undefined when it published none. */
function lastGateFailure(logText) {
  const lines = String(logText ?? "")
    .split("\n")
    .filter((line) => line.includes(GATE_FAILURE_PREFIX));
  const last = lines[lines.length - 1];
  if (last === undefined) return undefined;
  try {
    return JSON.parse(last.slice(last.indexOf(GATE_FAILURE_PREFIX) + GATE_FAILURE_PREFIX.length));
  } catch {
    return undefined;
  }
}

/**
 * Indexes of the exact IPv6-only pairing case in one suite's failed list:
 * file segment ends in pair.test.ts exactly and the last segment is the
 * case name exactly, so near-miss files and second IPv6-named cases stay.
 */
function pairIpv6FailureIndexes(failedTests) {
  const indexes = [];
  failedTests.forEach((test, index) => {
    const segments = test.split(">").map((segment) => segment.trim());
    const file = segments[0] ?? "";
    const base = file.split("/").at(-1);
    const last = segments.at(-1) ?? "";
    if (
      base === "pair.test.ts" &&
      last === "publishes an IPv6-only server through Tailscale Serve when pairing"
    ) {
      indexes.push(index);
    }
  });
  return indexes;
}

/**
 * [id, name] pairs from a Migrations.ts source. Entries span one or three
 * lines; the name is picked up from the import path's trailing segment.
 */
function parseMigrationEntries(source) {
  const entries = [];
  const pattern =
    /\[\s*(\d+)\s*,\s*"([^"]+)"\s*,\s*\(\)\s*=>\s*import\("\.\/Migrations\/\d+_([^"]+)\.ts"\)/g;
  for (const match of source.matchAll(pattern)) {
    entries.push([Number(match[1]), match[2]]);
  }
  return entries;
}

/**
 * Migration history violations of a candidate against the previous pinned
 * release: every recorded id+name of the previous release must survive at
 * the same id in the candidate. A renumber (184_ModelRequests moving to
 * 192) fails here before the release can take a live database down.
 */
function migrationHistoryViolations(previousEntries, candidateEntries) {
  const candidate = new Map(candidateEntries);
  const violations = [];
  for (const [id, name] of previousEntries) {
    const actual = candidate.get(id);
    if (actual !== name) {
      violations.push(`${id}_${name} (candidate: ${actual ?? "missing"})`);
    }
  }
  return violations;
}

// Probe lines: NODE_MAJOR=<int|none>, PODMAN=<path|none>, EVIDENCE=<yes|no>.
// A host may take a movable lane (checks/archive) only when Node >= 24, a
// podman binary, and the evidence file all hold; browser/Android never move.
function parseLaneProbe(output) {
  const fields = {};
  for (const line of String(output).split("\n")) {
    const match = /^([A-Z_]+)=(.*)$/.exec(line.trim());
    if (match !== null) fields[match[1]] = match[2].trim();
  }
  const major = Number.parseInt(fields.NODE_MAJOR ?? "", 10);
  return {
    node24: Number.isFinite(major) && major >= 24,
    podman: typeof fields.PODMAN === "string" && fields.PODMAN !== "" && fields.PODMAN !== "none",
    evidence: fields.EVIDENCE === "yes",
  };
}

function laneEligibleHosts(probes) {
  return probes
    .filter((probe) => probe.node24 && probe.podman && probe.evidence)
    .map((probe) => probe.host);
}

/**
 * Decide a lane submission. Checks and archive lanes may move to an eligible
 * peer when remote-run has not started them on the preferred host; every
 * other lane stays pinned. With fewer than two eligible hosts the lane pins
 * to the submitted host exactly as before.
 */
function laneSubmission({ kind, preferredHost, eligibleHosts }) {
  const movable = kind === "checks" || kind === "archive";
  const host = eligibleHosts.includes(preferredHost)
    ? preferredHost
    : (eligibleHosts[0] ?? preferredHost);
  const stay = !movable || eligibleHosts.length < 2;
  return { host, stay };
}

/**
 * The --queue-minutes bound for a lane submission, or null for movable
 * lanes. A caller queue bound disables remote-run host hopping entirely
 * (it becomes the job's own pin), so movable lanes omit it and inherit
 * remote-run's bounded hop wait instead; pinned lanes keep the bound.
 */
function laneQueueMinutes(submission, bound) {
  return submission?.stay ? bound : null;
}

/**
 * The host a remote-run lane actually started on, from its placement line.
 * Falls back to the submitted host when no placement line was printed.
 */
function archiveDownloadHosts(preferred, host, eligibleHosts) {
  const seen = new Set();
  const hosts = [];
  for (const candidate of [preferred, host, ...(eligibleHosts ?? [])]) {
    if (typeof candidate === "string" && candidate.length > 0 && !seen.has(candidate)) {
      seen.add(candidate);
      hosts.push(candidate);
    }
  }
  return hosts;
}

function parseLiveMigrationEntries(output) {
  const entries = [];
  for (const line of String(output).split("\n")) {
    const match = /^(\d+)\t([^\t]+)$/.exec(line.trim());
    if (match !== null) entries.push([Number(match[1]), match[2]]);
  }
  return entries;
}

function laneActualHost(output, fallback) {
  let actual = fallback;
  for (const match of String(output).matchAll(/remote-run: on (\S+) in /g)) {
    actual = match[1];
  }
  return actual;
}

/**
 * Cache identity of a built CLI archive: the candidate tree, its lockfile
 * blob and the release version. Identical inputs rebuild byte-identical
 * staged content; the cached tarball is still verified against its own
 * SHA256SUMS and smoke-tested after download on a cache hit.
 */
function archiveCacheKeyParts({ tree, lockfile, version }) {
  for (const [name, value] of [
    ["tree", tree],
    ["lockfile", lockfile],
    ["version", version],
  ]) {
    if (typeof value !== "string" || value === "") {
      throw new Error(`archive cache key part ${name} is missing`);
    }
  }
  if (!/^[a-f0-9]{40}$/.test(tree) || !/^[a-f0-9]{40}$/.test(lockfile)) {
    throw new Error("archive cache key parts tree and lockfile must be git blob hashes");
  }
  return ["cli-archive-v1", tree, lockfile, version].join("\n");
}

// Environment the detached fork-release unit inherits from the launcher.
// T3_RELEASE_PEER_HOSTS decides lane eligibility inside the unit, so a
// name missing here silently narrows every lane to the control host.
const DETACHED_ENV_NAMES = [
  "PATH",
  "HOME",
  "T3CODE_THREAD_ID",
  "PASEO_AGENT_ID",
  "FORK_RELEASE_HOST",
  "FORK_RELEASE_ARCHIVE_HOST",
  "T3_RELEASE_PEER_HOSTS",
  "REMOTE_RUN_PRIORITY",
];

// True once the unit has begun publishing: from the first public release
// operation on, an abandoned launcher must let the unit finish instead of
// stopping it between uploads.
function publicationBegun(logText) {
  const markers = [
    "with gh release create",
    "Reusing published",
    "Publishing Android assets",
    "Publishing SHA256SUMS",
  ];
  return markers.some((marker) => String(logText ?? "").includes(marker));
}

// Pending lane ticket ids of one revision, for withdrawal when a release
// is abandoned before publication.
function pendingForkLaneIds(jobs, rev7) {
  if (!Array.isArray(jobs) || typeof rev7 !== "string") return [];
  const label = new RegExp(`^fork-(?:checks|archive|browser|android|validation)-${rev7}$`);
  return jobs
    .filter((job) => job?.state === "pending" && label.test(job.label ?? ""))
    .map((job) => job.id)
    .filter((id) => typeof id === "string" && /^[a-z0-9]+$/.test(id));
}

// Workspace reclamation needs a dead owner pid AND a quiet window with no
// file change: the pid can sit in another namespace this /proc never shows
// (container, PrivatePIDs), so pid absence alone deleted live siblings'
// workspaces under a running install. Unknown newest-mtime fails closed.
const WORKSPACE_QUIET_MS = 30 * 60 * 1000;
function workspaceReapable(fields) {
  const { pidAlive, newestMtimeMs, nowMs } = fields ?? {};
  if (pidAlive) return false;
  if (typeof newestMtimeMs !== "number" || !Number.isFinite(newestMtimeMs)) return false;
  if (typeof nowMs !== "number" || !Number.isFinite(nowMs)) return false;
  return newestMtimeMs <= nowMs - WORKSPACE_QUIET_MS;
}

module.exports = {
  WORKSPACE_QUIET_MS,
  workspaceReapable,
  DETACHED_ENV_NAMES,
  publicationBegun,
  pendingForkLaneIds,
  parseMigrationEntries,
  parseLaneProbe,
  laneEligibleHosts,
  laneSubmission,
  laneQueueMinutes,
  laneActualHost,
  archiveDownloadHosts,
  parseLiveMigrationEntries,
  archiveCacheKeyParts,
  migrationHistoryViolations,
  pairIpv6FailureIndexes,
  RELEASER_SERIALIZER_VERSION,
  serializerCapabilityReason,
  cardsAdmissionReason,
  androidAttachPlan,
  attachAndroidAssets,
  mergeSumsEntries,
  androidDeliveryPending,
  androidInputsChanged,
  askCeiling,
  checksCpuAsk,
  cpuAskCeiling,
  archiveFromReceipts,
  classifyGateFailure,
  isStaleReleaseStarter,
  lastGateFailure,
  latestAndroidReleaseBase,
  matchingReleaseImage,
  pendingReleaseJobsToCancel,
  publicationKey,
  publishedCliCheckBase,
  releasePriority,
  releaseUnitCollision,
  releaseProfile,
  androidReceiptCandidates,
  androidReceiptIdentity,
  reusableAndroid,
  selectSuites,
  stepMem,
  checksMemAsk,
  checksWorkerMem,
  systemdJobsForUnits,
  systemdUnitFromCgroup,
  validationSuites,
  releaseUnitRev,
  shouldCancelSupersededRelease,
  shouldPreemptPendingReleaseJob,
  smallValidationKey,
  validationKeyMem,
};
