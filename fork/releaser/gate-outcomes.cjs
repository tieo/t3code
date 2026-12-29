// Per-SHA gate outcomes beside full-suite-evidence.json in the release cache:
// a classified safe failure refuses a re-gate of (sha, imageId, checkBase), a
// recorded fast pass is reused for the same key. Writes are atomic (rename).
const NodeCrypto = require("node:crypto");
const NodeFS = require("node:fs");
const NodePath = require("node:path");

const GATE_OUTCOMES_FILE = "gate-outcomes.json";

function normalizeImageId(imageId) {
  return typeof imageId === "string" ? imageId.replace(/^sha256:/, "") : undefined;
}

function parseGateOutcomes(text) {
  try {
    const parsed = JSON.parse(String(text ?? ""));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry) =>
        entry &&
        typeof entry.sha === "string" &&
        typeof entry.profile === "string" &&
        (entry.outcome === "pass" || entry.outcome === "fail"),
    );
  } catch {
    return [];
  }
}

function readGateOutcomes(file) {
  try {
    return parseGateOutcomes(NodeFS.readFileSync(file, "utf8"));
  } catch {
    return [];
  }
}

function writeGateOutcomes(file, outcomes) {
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  const tmp = `${file}.${NodeCrypto.randomUUID().slice(0, 8)}.tmp`;
  NodeFS.writeFileSync(tmp, `${JSON.stringify(outcomes, null, 2)}\n`);
  NodeFS.renameSync(tmp, file);
}

function sameOutcomeKey(entry, query) {
  return (
    entry.sha === query.sha &&
    entry.profile === query.profile &&
    normalizeImageId(entry.imageId) === normalizeImageId(query.imageId) &&
    (entry.checkBase ?? undefined) === (query.checkBase ?? undefined)
  );
}

function findGateOutcome(outcomes, query) {
  if (!Array.isArray(outcomes) || typeof query.sha !== "string") return undefined;
  return outcomes.find((entry) => sameOutcomeKey(entry, query) && entry.outcome === query.outcome);
}

/** Records one outcome, replacing any earlier entry for the same key. */
function recordGateOutcome(outcomes, entry) {
  const kept = (Array.isArray(outcomes) ? [...outcomes] : []).filter(
    (existing) => !sameOutcomeKey(existing, entry),
  );
  kept.push(entry);
  return kept;
}

function recordGateOutcomeFile(file, entry) {
  const outcomes = recordGateOutcome(readGateOutcomes(file), entry);
  writeGateOutcomes(file, outcomes);
  return entry;
}

/**
 * True only for an explicitly classified deterministic red: timeouts,
 * transport failures and unknown outcomes stay retryable and never record.
 */
function isDeterministicRed(taxonomy) {
  return taxonomy?.kind === "red" && taxonomy.retry !== true;
}

/** The recorded safe failure of this (sha, imageId, checkBase), unless forced. */
function refusedSafeGate(outcomes, { sha, imageId, checkBase, forceRegate = false } = {}) {
  if (forceRegate) return undefined;
  return findGateOutcome(outcomes, { sha, profile: "safe", outcome: "fail", imageId, checkBase });
}

/** The recorded fast pass of this exact (sha, imageId, checkBase), unless forced. */
function reusableFastPass(outcomes, { sha, imageId, checkBase, forceRegate = false } = {}) {
  if (forceRegate) return undefined;
  return findGateOutcome(outcomes, {
    sha,
    profile: "fast",
    outcome: "pass",
    imageId,
    checkBase,
  });
}

module.exports = {
  GATE_OUTCOMES_FILE,
  findGateOutcome,
  isDeterministicRed,
  normalizeImageId,
  parseGateOutcomes,
  readGateOutcomes,
  recordGateOutcome,
  recordGateOutcomeFile,
  reusableFastPass,
  refusedSafeGate,
  writeGateOutcomes,
};
