// state:outcome=pass,fail
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { test } from "vite-plus/test";
import gateOutcomes from "./gate-outcomes.cjs";
import selection from "./selection.cjs";

const {
  isDeterministicRed,
  parseGateOutcomes,
  readGateOutcomes,
  recordGateOutcome,
  recordGateOutcomeFile,
} = gateOutcomes;
const { reusableFastPass, refusedSafeGate } = gateOutcomes;
const { classifyGateFailure } = selection;

const sha = "a".repeat(40);
const otherSha = "b".repeat(40);
const imageId = "c".repeat(64);
const otherImageId = "d".repeat(64);
const checkBase = "e".repeat(40);
const otherCheckBase = "f".repeat(40);

const safeFailure = {
  sha,
  profile: "safe",
  outcome: "fail",
  imageId,
  checkBase,
  recordedAt: "2026-12-29T00:00:00.000Z",
  reason: "check:changed: lint: FAIL 1m00s",
};
const fastPass = {
  sha,
  profile: "fast",
  outcome: "pass",
  imageId,
  checkBase,
  recordedAt: "2026-12-29T00:01:00.000Z",
};

test("a known-red safe sha is refused locally only for the same sha, image and check base", () => {
  const outcomes = [safeFailure];
  NodeAssert.equal(refusedSafeGate(outcomes, { sha, imageId, checkBase }), safeFailure);
  // The sha256: prefix spellings of one image id are the same image.
  NodeAssert.equal(
    refusedSafeGate(outcomes, { sha, imageId: `sha256:${imageId}`, checkBase }),
    safeFailure,
  );
  NodeAssert.equal(refusedSafeGate(outcomes, { sha: otherSha, imageId, checkBase }), undefined);
  NodeAssert.equal(refusedSafeGate(outcomes, { sha, imageId: otherImageId, checkBase }), undefined);
  // A changed affected-check range on the same sha and image stays runnable.
  NodeAssert.equal(
    refusedSafeGate(outcomes, { sha, imageId, checkBase: otherCheckBase }),
    undefined,
  );
  NodeAssert.equal(refusedSafeGate(outcomes, { sha, imageId }), undefined);
  NodeAssert.equal(
    refusedSafeGate(outcomes, { sha, imageId, checkBase, forceRegate: true }),
    undefined,
  );
  // A fast pass and a safe pass never refuse a safe gate.
  NodeAssert.equal(
    refusedSafeGate([fastPass, { ...safeFailure, outcome: "pass" }], { sha, imageId, checkBase }),
    undefined,
  );
  NodeAssert.equal(refusedSafeGate([], { sha, imageId, checkBase }), undefined);
});

// state:taxonomy=red,flake,unknown
test("only a classified deterministic red records a refusal; timeout and transport stay retryable", () => {
  const recordIfRed = (taxonomy) =>
    isDeterministicRed(taxonomy)
      ? recordGateOutcome([], { ...safeFailure, reason: taxonomy.reason })
      : [];
  const timeout = classifyGateFailure({
    exitCode: 1,
    logText: "check:changed summary\n  TIMEOUT  lint  10m00s\n",
  });
  NodeAssert.equal(timeout.kind, "flake");
  NodeAssert.deepEqual(recordIfRed(timeout), []);
  const transport = classifyGateFailure({
    exitCode: 1,
    logText: "Error: fetch failed ETIMEDOUT connect ETIMEDOUT\n",
  });
  NodeAssert.equal(transport.kind, "flake");
  NodeAssert.deepEqual(recordIfRed(transport), []);
  const unknown = classifyGateFailure({ exitCode: 1, logText: "exited mysteriously\n" });
  NodeAssert.equal(unknown.kind, "unknown");
  NodeAssert.deepEqual(recordIfRed(unknown), []);
  NodeAssert.deepEqual(recordIfRed(undefined), []);

  const red = classifyGateFailure({
    exitCode: 1,
    logText:
      "check:changed summary\n  FAIL  lint  1m00s\n  FAIL  apps/server/src/x.test.ts > breaks\n",
  });
  NodeAssert.equal(red.kind, "red");
  NodeAssert.equal(isDeterministicRed(red), true);
  const recorded = recordIfRed(red);
  NodeAssert.equal(refusedSafeGate(recorded, { sha, imageId, checkBase })?.outcome, "fail");
  // The identical run is stopped; a changed check base on the same sha stays runnable.
  NodeAssert.equal(
    refusedSafeGate(recorded, { sha, imageId, checkBase: otherCheckBase }),
    undefined,
  );
});

test("a fast pass is reused only for the identical sha, image and check base", () => {
  const outcomes = [fastPass];
  NodeAssert.equal(reusableFastPass(outcomes, { sha, imageId, checkBase }), fastPass);
  NodeAssert.equal(reusableFastPass(outcomes, { sha: otherSha, imageId, checkBase }), undefined);
  NodeAssert.equal(
    reusableFastPass(outcomes, { sha, imageId: otherImageId, checkBase }),
    undefined,
  );
  NodeAssert.equal(
    reusableFastPass(outcomes, { sha, imageId, checkBase: otherCheckBase }),
    undefined,
  );
  NodeAssert.equal(reusableFastPass(outcomes, { sha, imageId }), undefined);
  NodeAssert.equal(
    reusableFastPass(outcomes, { sha, imageId, checkBase, forceRegate: true }),
    undefined,
  );
  // A safe failure and a fast failure are not a pass to reuse.
  NodeAssert.equal(
    reusableFastPass([safeFailure, { ...fastPass, outcome: "fail" }], {
      sha,
      imageId,
      checkBase,
    }),
    undefined,
  );
});

test("outcomes record atomically, replace their own key and survive corrupt reads", () => {
  const replaced = recordGateOutcome([safeFailure], { ...safeFailure, reason: "second failure" });
  NodeAssert.equal(replaced.length, 1);
  NodeAssert.equal(replaced[0].reason, "second failure");
  // A different outcome for the same key replaces too: keys carry no outcome.
  NodeAssert.equal(recordGateOutcome([safeFailure], { ...safeFailure, outcome: "pass" }).length, 1);
  NodeAssert.deepEqual(recordGateOutcome(undefined, fastPass), [fastPass]);

  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "gate-outcomes-"));
  try {
    const file = NodePath.join(dir, "cache", "gate-outcomes.json");
    NodeAssert.deepEqual(readGateOutcomes(file), []);
    recordGateOutcomeFile(file, safeFailure);
    recordGateOutcomeFile(file, fastPass);
    NodeAssert.deepEqual(readGateOutcomes(file), [safeFailure, fastPass]);
    // The temp file was renamed away, never left beside the outcome file.
    NodeAssert.deepEqual(NodeFS.readdirSync(NodePath.dirname(file)), ["gate-outcomes.json"]);
    NodeFS.writeFileSync(file, "not json");
    NodeAssert.deepEqual(readGateOutcomes(file), []);
    NodeAssert.deepEqual(parseGateOutcomes("{}"), []);
    NodeAssert.deepEqual(parseGateOutcomes('[{"sha":1}]'), []);
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

test("release.ts installs offline-first and asks BUILD_CPUS for fast checks", () => {
  const source = NodeFS.readFileSync(NodePath.join(import.meta.dirname, "release.ts"), "utf8");
  const install = source.slice(source.indexOf('step("Install dependencies"'));
  const installArgs = install.slice(0, install.indexOf("]);"));
  NodeAssert.ok(installArgs.includes('"--frozen-lockfile"'), "frozen lockfile kept");
  NodeAssert.ok(installArgs.includes('"--prefer-offline"'), "--prefer-offline present");
  NodeAssert.ok(
    /workerCpuAsk\(\{\s*kind,\s*profile,\s*checksCpu: asks\.checksCpu,\s*buildCpus: BUILD_CPUS/.test(
      source,
    ),
    "worker CPU ask passes BUILD_CPUS",
  );
  NodeAssert.ok(source.includes("workerLabel({"), "worker label comes from workerLabel");
  NodeAssert.ok(source.includes("refusedSafeGate"), "safe refusal wired in release.ts");
  NodeAssert.ok(source.includes("isDeterministicRed(taxonomy)"), "recording gated on taxonomy");
  NodeAssert.ok(
    !/if \(failures\.length > 0\) \{\s*recordGateOutcome/.test(source),
    "workspace-suite failures are not recorded unclassified",
  );
  NodeAssert.ok(
    source.includes("refusedSafeGate(outcomes, { sha, imageId, checkBase, forceRegate })"),
    "refusal requires the matching check base",
  );
  NodeAssert.ok(source.includes("reusableFastPass"), "fast reuse wired in release.ts");
  NodeAssert.ok(source.includes('"--force-regate"') || source.includes('has("force-regate")'));
});
