import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { test } from "vite-plus/test";
import receipts from "./receipts.cjs";

const { runStage } = receipts;
const root = NodePath.resolve(import.meta.dirname, "../..");

test("a stage over one passing, one failing and one skipped case leaves one receipt per run", async () => {
  const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "receipt-test-"));
  try {
    const project = NodePath.join(scratch, "project");
    NodeFS.mkdirSync(project);
    // An empty config keeps the run off the repository's own test projects.
    NodeFS.writeFileSync(NodePath.join(project, "vitest.config.mjs"), "export default {};");
    NodeFS.writeFileSync(
      NodePath.join(project, "small.test.mjs"),
      [
        'import { describe, expect, test } from "vite-plus/test";',
        'describe("small", () => {',
        '  test("adds", () => expect(1 + 1).toBe(2));',
        '  test("breaks", () => expect(1).toBe(2));',
        '  test.skip("waits", () => {});',
        "});",
      ].join("\n"),
    );
    const receiptsDir = NodePath.join(scratch, "receipts", "fork-v1-abc1234");
    const stage = () =>
      runStage({
        stage: "@t3tools/small",
        command: NodePath.join(root, "node_modules/.bin/vp"),
        args: [
          "test",
          "run",
          "--config",
          NodePath.join(project, "vitest.config.mjs"),
          "--dir",
          project,
        ],
        cwd: root,
        env: { ...process.env, CI: "true" },
        log: NodePath.join(scratch, "stage.log"),
        root: project,
        receiptsDir,
        meta: {
          tag: "fork-v1-abc1234",
          sha: "a".repeat(40),
          mode: "gate",
          worker: "host",
          lease: "0::/lease",
          control: null,
          inputFingerprint: "f".repeat(64),
        },
        reportArgs: (file) => [
          "--reporter=default",
          "--reporter=json",
          `--outputFile.json=${file}`,
        ],
      });

    NodeAssert.equal(await stage(), 1);
    const first = NodeFS.readdirSync(receiptsDir);
    NodeAssert.equal(first.length, 1);
    const receipt = JSON.parse(NodeFS.readFileSync(NodePath.join(receiptsDir, first[0]), "utf8"));
    NodeAssert.deepEqual(receipt.cases.map(({ id, outcome }) => [id, outcome]).sort(), [
      ["small.test.mjs::small adds", "pass"],
      ["small.test.mjs::small breaks", "fail"],
      ["small.test.mjs::small waits", "skip"],
    ]);
    NodeAssert.ok(receipt.cases.every(({ durationMs }) => Number.isInteger(durationMs)));
    NodeAssert.deepEqual(receipt.counts, { pass: 1, fail: 1, skip: 1 });
    NodeAssert.equal(receipt.reused, false);
    NodeAssert.equal(receipt.stage, "@t3tools/small");
    NodeAssert.equal(receipt.sha, "a".repeat(40));
    NodeAssert.equal(receipt.inputFingerprint, "f".repeat(64));
    NodeAssert.equal(receipt.control, null);
    NodeAssert.ok(!JSON.stringify(receipt).includes("AssertionError"));
    NodeAssert.equal(receipt.files.length, 1);
    NodeAssert.equal(receipt.files[0].file, "small.test.mjs");
    NodeAssert.equal(receipt.files[0].status, "fail");
    NodeAssert.equal(receipt.files[0].pass, 1);
    NodeAssert.equal(receipt.files[0].fail, 1);
    NodeAssert.equal(receipt.files[0].skip, 1);
    NodeAssert.ok(Number.isInteger(receipt.files[0].durationMs));

    const timingPath = NodePath.join(scratch, "logs", "test-timings.json");
    const report = receipts.writeTimingReport(timingPath, {
      meta: { tag: "fork-v1-abc1234", sha: "a".repeat(40) },
      stage: "check:changed",
      exitCode: 1,
      durationMs: 1234,
      cpus: 12,
      files: [
        { file: "fast.test.ts", durationMs: 50, status: "pass", pass: 1, fail: 0, skip: 0 },
        { file: "slow.test.ts", durationMs: 5000, status: "pass", pass: 2, fail: 0, skip: 0 },
      ],
    });
    const written = JSON.parse(NodeFS.readFileSync(timingPath, "utf8"));
    NodeAssert.equal(report.totalFiles, 2);
    NodeAssert.equal(written.cpus, 12);
    NodeAssert.equal(written.totalFileDurationMs, 5050);
    NodeAssert.deepEqual(
      written.slowestFiles.map((entry) => entry.file),
      ["slow.test.ts", "fast.test.ts"],
    );

    await runStage({
      stage: "@t3tools/small",
      command: process.execPath,
      args: ["-e", ""],
      cwd: root,
      env: process.env,
      log: NodePath.join(scratch, "again.log"),
      root,
      receiptsDir,
      meta: { tag: "fork-v1-abc1234" },
    });
    NodeAssert.equal(NodeFS.readdirSync(receiptsDir).length, 2);
  } finally {
    NodeFS.rmSync(scratch, { recursive: true, force: true });
  }
});

test("a stage standing in for a run is a receipt without cases, marked reused", () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "receipt-reuse-"));
  try {
    const file = receipts.writeReusedReceipt(dir, {
      stage: "@t3tools/web",
      meta: { tag: "t", sha: "b".repeat(40) },
      reusedFromSha: "c".repeat(40),
    });
    const receipt = JSON.parse(NodeFS.readFileSync(file, "utf8"));
    NodeAssert.equal(receipt.reused, true);
    NodeAssert.equal(receipt.reusedFromSha, "c".repeat(40));
    NodeAssert.deepEqual(receipt.cases, []);
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

test("receipt folders older than the retention are removed", () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "receipt-prune-"));
  try {
    NodeFS.mkdirSync(NodePath.join(dir, "old"));
    NodeFS.mkdirSync(NodePath.join(dir, "new"));
    const past = new Date(0);
    NodeFS.utimesSync(NodePath.join(dir, "old"), past, past);
    receipts.pruneReceipts(dir, 180, 200 * 24 * 60 * 60 * 1000);
    NodeAssert.deepEqual(NodeFS.readdirSync(dir), ["new"]);
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

test("archive reuse requires a completed recipe and the original staged bytes", () => {
  const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "archive-receipt-"));
  try {
    const tag = "fork-v1.2.3-abcdef0";
    const run = tag + "-test-archive";
    const name = "t3-1.2.3-linux-x64.tar.gz";
    const dir = NodePath.join(scratch, "out", run);
    const archive = NodePath.join(dir, name);
    const sums = NodePath.join(dir, "SHA256SUMS");
    NodeFS.mkdirSync(dir, { recursive: true });
    NodeFS.mkdirSync(NodePath.join(scratch, "logs", run), { recursive: true });
    const write = (bytes) => {
      NodeFS.writeFileSync(archive, bytes);
      NodeFS.writeFileSync(
        sums,
        NodeCrypto.createHash("sha256").update(bytes).digest("hex") + "  " + name + "\n",
      );
    };
    const errors = [];
    const reuse = (key = "recipe") =>
      receipts.reusableArchive(scratch, key, name, (error) => errors.push(error));
    write("original");
    NodeAssert.equal(reuse(), undefined);
    receipts.recordArchive(scratch, run, "recipe", name);
    NodeAssert.equal(reuse(), dir);
    NodeAssert.equal(reuse("other-image"), undefined);
    NodeAssert.deepEqual(errors, []);
    // A later revision with the same build inputs reuses an earlier revision's archive
    // (the receipt and staged-byte re-hash, not the tag, are what make that reuse safe):
    // record a second run under a different tag, remove the first, and reuse finds it.
    const laterRun = "fork-v1.2.3-9999999-test-archive";
    const laterDir = NodePath.join(scratch, "out", laterRun);
    NodeFS.mkdirSync(laterDir, { recursive: true });
    NodeFS.mkdirSync(NodePath.join(scratch, "logs", laterRun), { recursive: true });
    NodeFS.copyFileSync(archive, NodePath.join(laterDir, name));
    NodeFS.copyFileSync(sums, NodePath.join(laterDir, "SHA256SUMS"));
    receipts.recordArchive(scratch, laterRun, "recipe", name);
    NodeFS.rmSync(dir, { recursive: true, force: true });
    NodeFS.rmSync(NodePath.join(scratch, "logs", run), { recursive: true, force: true });
    NodeAssert.equal(reuse(), laterDir);
    const laterArchive = NodePath.join(laterDir, name);
    const laterSums = NodePath.join(laterDir, "SHA256SUMS");
    NodeFS.writeFileSync(laterArchive, "modified");
    NodeAssert.equal(reuse(), undefined);
    const other = "other archive and matching checksum";
    NodeFS.writeFileSync(laterArchive, other);
    NodeFS.writeFileSync(
      laterSums,
      NodeCrypto.createHash("sha256").update(other).digest("hex") + "  " + name + "\n",
    );
    NodeAssert.equal(reuse(), undefined);
    NodeFS.unlinkSync(laterSums);
    NodeAssert.equal(reuse(), undefined);
    NodeAssert.equal(errors.length, 3);
  } finally {
    NodeFS.rmSync(scratch, { recursive: true, force: true });
  }
});
