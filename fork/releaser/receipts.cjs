// Per-test receipts of the release gate: one file per stage run, kept next to the
// release's logs so the cost and catch rate of each test can be measured later.
// A receipt holds case ids, outcomes and durations only, never output or payloads.
const NodeCrypto = require("node:crypto");
const NodeChildProcess = require("node:child_process");
const NodeFS = require("node:fs");
const NodeOS = require("node:os");
const NodePath = require("node:path");

const SCHEMA = 1;
const DAY_MS = 24 * 60 * 60 * 1000;
const OUTCOMES = { passed: "pass", failed: "fail" };

/** Vitest's JSON reporter output as cases: id is "<file relative to root>::<full test name>". */
function casesFromVitestJson(text, root) {
  const report = JSON.parse(text);
  if (!report || !Array.isArray(report.testResults)) throw new Error("not a vitest JSON report");
  return report.testResults.flatMap((file) => {
    const path = NodePath.relative(root, file.name).split(NodePath.sep).join("/");
    const results = Array.isArray(file.assertionResults) ? file.assertionResults : [];
    if (results.length === 0 && file.status === "failed") {
      // The file failed before any case ran (import or setup error).
      return [{ id: `${path}::(file)`, outcome: "fail", durationMs: 0 }];
    }
    return results.map((test) => ({
      id: `${path}::${test.fullName ?? [...(test.ancestorTitles ?? []), test.title].join(" ")}`,
      outcome: OUTCOMES[test.status] ?? "skip",
      durationMs: Math.round(test.duration ?? 0),
    }));
  });
}

/** Vitest's JSON reporter output as per-file timings, sorted slowest-first. */
function filesFromVitestJson(text, root) {
  const report = JSON.parse(text);
  if (!report || !Array.isArray(report.testResults)) throw new Error("not a vitest JSON report");
  return report.testResults.map((file) => {
    const path = NodePath.relative(root, file.name).split(NodePath.sep).join("/");
    const results = Array.isArray(file.assertionResults) ? file.assertionResults : [];
    const span =
      typeof file.startTime === "number" && typeof file.endTime === "number"
        ? Math.max(0, Math.round(file.endTime - file.startTime))
        : 0;
    const sum = results.reduce((total, test) => total + Math.round(test.duration ?? 0), 0);
    let pass = 0;
    let fail = 0;
    let skip = 0;
    for (const test of results) {
      const outcome = OUTCOMES[test.status] ?? "skip";
      if (outcome === "pass") pass++;
      else if (outcome === "fail") fail++;
      else skip++;
    }
    const status = file.status === "passed" ? "pass" : file.status === "failed" ? "fail" : "skip";
    return {
      file: path,
      durationMs: span > 0 ? span : sum,
      status,
      pass,
      fail,
      skip,
    };
  });
}

/** Reads every report a stage's vitest processes wrote into `dir`. */
function collectResults(dir, root) {
  const files = NodeFS.existsSync(dir)
    ? NodeFS.readdirSync(dir)
        .filter((name) => name.endsWith(".json"))
        .sort()
    : [];
  const cases = [];
  const fileTimings = [];
  const unreadable = [];
  for (const name of files) {
    try {
      const raw = NodeFS.readFileSync(NodePath.join(dir, name), "utf8");
      cases.push(...casesFromVitestJson(raw, root));
      fileTimings.push(...filesFromVitestJson(raw, root));
    } catch {
      unreadable.push(name);
    }
  }
  fileTimings.sort((a, b) => b.durationMs - a.durationMs || a.file.localeCompare(b.file));
  return { cases, files: fileTimings, unreadable };
}

/** Reads every report a stage's vitest processes wrote into `dir`. */
function collectCases(dir, root) {
  const { cases, unreadable } = collectResults(dir, root);
  return { cases, unreadable };
}

/** Writes a per-file JSON timing report for a gate stage so slow test files are always visible. */
function writeTimingReport(
  file,
  { meta, stage, exitCode, durationMs, cpus, files, unreadableReports },
) {
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  const sorted = [...files].sort(
    (a, b) => b.durationMs - a.durationMs || a.file.localeCompare(b.file),
  );
  const totalFileDurationMs = sorted.reduce((sum, entry) => sum + entry.durationMs, 0);
  const payload = {
    schema: SCHEMA,
    ...meta,
    stage,
    exitCode,
    cpus,
    durationMs,
    totalFiles: sorted.length,
    totalFileDurationMs,
    ...(unreadableReports ? { unreadableReports } : {}),
    slowestFiles: sorted.slice(0, 30),
    files: sorted,
  };
  const tmp = `${file}.${NodeCrypto.randomUUID().slice(0, 8)}.tmp`;
  NodeFS.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`);
  NodeFS.renameSync(tmp, file);
  return payload;
}

function tally(cases) {
  const count = (outcome) => cases.filter((item) => item.outcome === outcome).length;
  return { pass: count("pass"), fail: count("fail"), skip: count("skip") };
}

/** Writes the receipt under a name no other run shares, so repeated runs of one tag all stay. */
function writeReceipt(receiptsDir, receipt) {
  NodeFS.mkdirSync(receiptsDir, { recursive: true });
  const stage = receipt.stage.replace(/[^\w.-]+/g, "_");
  const name = `${receipt.finishedAt.replace(/[:.]/g, "-")}-${stage}-${NodeCrypto.randomUUID().slice(0, 8)}.json`;
  const file = NodePath.join(receiptsDir, name);
  const tmp = `${file}.tmp`;
  NodeFS.writeFileSync(
    tmp,
    JSON.stringify({ schema: SCHEMA, ...receipt, counts: tally(receipt.cases) }),
  );
  NodeFS.renameSync(tmp, file);
  return file;
}

/** Removes the receipt folders of releases older than `days`. */
function pruneReceipts(root, days, now = Date.now()) {
  if (!NodeFS.existsSync(root)) return;
  for (const name of NodeFS.readdirSync(root)) {
    const dir = NodePath.join(root, name);
    if (now - NodeFS.statSync(dir).mtimeMs > days * DAY_MS) {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  }
}

/**
 * Runs one gate stage with its output in `log` and a receipt of its cases in `receiptsDir`.
 * `reportArgs(file)` gives the extra arguments that make the command's vitest write its JSON report
 * to `file`; `reportEnv(dir)` gives the same through the environment for commands that spawn
 * many vitest processes. Answers the exit code.
 */
async function runStage({
  stage,
  command,
  args,
  cwd,
  env,
  log,
  receiptsDir,
  root,
  meta,
  reportArgs,
  reportEnv,
}) {
  const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "stage-receipt-"));
  const started = new Date();
  try {
    const out = NodeFS.openSync(log, "w");
    const code = await new Promise((resolve, reject) => {
      const child = NodeChildProcess.spawn(
        command,
        [...args, ...(reportArgs ? reportArgs(NodePath.join(scratch, "report.json")) : [])],
        {
          cwd,
          env: { ...env, ...(reportEnv ? reportEnv(scratch) : {}) },
          stdio: ["ignore", out, out],
        },
      );
      child.on("error", reject);
      child.on("exit", (status) => resolve(status ?? 1));
    }).finally(() => NodeFS.closeSync(out));
    const { cases, files, unreadable } = collectResults(scratch, root);
    writeReceipt(receiptsDir, {
      ...meta,
      stage,
      reused: false,
      exitCode: code,
      startedAt: started.toISOString(),
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - started.getTime(),
      ...(unreadable.length > 0 ? { unreadableReports: unreadable.length } : {}),
      files,
      cases,
    });
    return code;
  } finally {
    NodeFS.rmSync(scratch, { recursive: true, force: true });
  }
}

/** A stage whose last passing result stood in for a run: no cases, marked as reused. */
function writeReusedReceipt(receiptsDir, { stage, meta, reusedFromSha }) {
  const now = new Date().toISOString();
  return writeReceipt(receiptsDir, {
    ...meta,
    stage,
    reused: true,
    reusedFromSha,
    exitCode: null,
    startedAt: now,
    finishedAt: now,
    durationMs: 0,
    cases: [],
  });
}

// Only the worker that completed the smoke and compression stages writes this receipt.
function recordArchive(root, run, key, name) {
  const sums = NodeFS.readFileSync(NodePath.join(root, "out", run, "SHA256SUMS"), "utf8");
  if (!/^[a-f0-9]{64}$/.test(sums.slice(0, 64)) || sums.slice(64) !== `  ${name}\n`) {
    throw new Error("Invalid staged archive checksum");
  }
  const receipt = NodePath.join(root, "logs", run, "archive.json");
  NodeFS.writeFileSync(receipt + ".tmp", JSON.stringify({ key, sums }), { flag: "wx" });
  NodeFS.renameSync(receipt + ".tmp", receipt);
}

function reusableArchive(root, key, name, report) {
  const outputs = NodePath.join(root, "out");
  if (!NodeFS.existsSync(outputs)) return;
  for (const run of NodeFS.readdirSync(outputs, { withFileTypes: true })) {
    // Any revision's run may serve: the key digests the archive's build inputs, and the
    // receipt plus staged-byte re-hash below are what makes reuse safe, not the tag.
    if (!run.isDirectory() || !run.name.endsWith("-archive")) continue;
    const receipt = NodePath.join(root, "logs", run.name, "archive.json");
    if (!NodeFS.existsSync(receipt)) continue;
    try {
      const { key: recorded, sums } = JSON.parse(NodeFS.readFileSync(receipt, "utf8"));
      if (recorded !== key) continue;
      const dir = NodePath.join(outputs, run.name);
      const files = NodeFS.readdirSync(dir, { withFileTypes: true });
      if (
        files.length !== 2 ||
        !files.every((file) => file.isFile() && [name, "SHA256SUMS"].includes(file.name))
      ) {
        throw new Error("Incomplete archive directory");
      }
      if (NodeFS.readFileSync(NodePath.join(dir, "SHA256SUMS"), "utf8") !== sums) {
        throw new Error("Staged checksum changed");
      }
      const digest = NodeCrypto.createHash("sha256");
      const fd = NodeFS.openSync(NodePath.join(dir, name), "r");
      try {
        const buffer = Buffer.allocUnsafe(1024 * 1024);
        let count;
        while ((count = NodeFS.readSync(fd, buffer)) > 0) digest.update(buffer.subarray(0, count));
      } finally {
        NodeFS.closeSync(fd);
      }
      if (sums !== `${digest.digest("hex")}  ${name}\n`) throw new Error("Staged archive changed");
      return dir;
    } catch (error) {
      report(`Discarding archive candidate ${run.name}: ${error.message}`);
    }
  }
}

module.exports = {
  recordArchive,
  reusableArchive,
  casesFromVitestJson,
  collectCases,
  collectResults,
  filesFromVitestJson,
  pruneReceipts,
  runStage,
  writeReceipt,
  writeReusedReceipt,
  writeTimingReport,
};
