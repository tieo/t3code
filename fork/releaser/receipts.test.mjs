import * as NodeAssert from "node:assert/strict";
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
          runtime: { kind: "container", imageId: "d".repeat(64) },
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
    NodeAssert.deepEqual(receipt.runtime, {
      kind: "container",
      imageId: "d".repeat(64),
      ci: true,
    });
    NodeAssert.ok(!JSON.stringify(receipt).includes("AssertionError"));

    await runStage({
      stage: "@t3tools/small",
      command: process.execPath,
      args: ["-e", ""],
      cwd: root,
      env: { ...process.env, CI: "false" },
      log: NodePath.join(scratch, "again.log"),
      root,
      receiptsDir,
      meta: { tag: "fork-v1-abc1234" },
    });
    const files = NodeFS.readdirSync(receiptsDir);
    NodeAssert.equal(files.length, 2);
    const second = files.find((file) => file !== first[0]);
    const raw = JSON.parse(NodeFS.readFileSync(NodePath.join(receiptsDir, second), "utf8"));
    NodeAssert.deepEqual(raw.runtime, { kind: "unknown", imageId: null, ci: false });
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
    NodeAssert.deepEqual(receipt.runtime, { kind: "unknown", imageId: null, ci: null });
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
