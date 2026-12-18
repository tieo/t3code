import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";

import {
  formatOverlapReport,
  parseGitLog,
  scanOverlaps,
  type ForkChangeEntry,
  type OverlapReport,
} from "./overlap.ts";

const OVERLAP_SCRIPT = NodeURL.fileURLToPath(new URL("./overlap.ts", import.meta.url));

function makeLog(records: ReadonlyArray<{ sha: string; subject: string; body?: string }>): string {
  return records
    .map((r) => `${r.sha}\x1f${r.sha.slice(0, 7)}\x1f${r.subject}\x1f${r.body ?? ""}\x1e`)
    .join("\n");
}

const SAMPLE_ENTRIES: ReadonlyArray<ForkChangeEntry> = [
  {
    id: "web-push",
    summary: "Server pushes thread alerts over Web Push with its own VAPID key",
    terms: ["web push", "vapid"],
    upstream: ["https://github.com/pingdotgg/t3code/pull/6308"],
  },
  {
    id: "limited-thread-fallback",
    summary: "Ordered cross-provider model fallback list when hitting a usage limit",
    terms: ["usage limit fallback model", "modelChain"],
    upstream: {
      plan: "comment once ready",
      issue: "https://github.com/pingdotgg/t3code/discussions/48846",
    },
  },
  {
    id: "sidebar-virtual-list",
    summary: "Sidebar thread list virtualized so only rows near the viewport mount",
    terms: ["virtualize sidebar", "sidebar virtual list"],
    upstream: ["https://github.com/pingdotgg/t3code/pull/10136"],
  },
];

NodeTest.test("matches exact PR/issue numbers including object upstream and chore commits", () => {
  const commits = parseGitLog(
    makeLog([
      { sha: "1111111aaaa", subject: "chore: cherry-pick discussion notes (#48846)" },
      { sha: "2222222bbbb", subject: "feat(web): add browser push notifications (#6308)" },
      { sha: "3333333cccc", subject: "chore: bump unrelated dependency (#99999)" },
    ]),
  );
  const overlaps = scanOverlaps(commits, SAMPLE_ENTRIES);
  NodeAssert.equal(overlaps.length, 2);
  NodeAssert.equal(overlaps[0]!.hasPrMatch, true);
  NodeAssert.equal(overlaps[1]!.hasPrMatch, true);
  NodeAssert.deepEqual(overlaps.map((o) => o.id).sort(), ["limited-thread-fallback", "web-push"]);
});

NodeTest.test("flags revert commits on PR matches", () => {
  const commits = parseGitLog(
    makeLog([{ sha: "aaaa1112222", subject: 'Revert "feat: add web push (#6308)"' }]),
  );
  const overlaps = scanOverlaps(commits, SAMPLE_ENTRIES);
  NodeAssert.equal(overlaps.length, 1);
  NodeAssert.equal(overlaps[0]!.matches[0]!.isRevert, true);
  NodeAssert.deepEqual(overlaps[0]!.matches[0]!.prMatches, [6308]);
  const text = formatOverlapReport({
    base: "v1",
    target: "v2",
    commitCount: 1,
    overlaps,
  });
  NodeAssert.match(text, /REVERT/);
  NodeAssert.match(text, /PR #6308/);
});

NodeTest.test("ranks exact PR matches above keyword/phrase matches and ignores noise", () => {
  const commits = parseGitLog(
    makeLog([
      { sha: "11111111111", subject: "perf(sidebar): virtualize sidebar rows for speed" },
      { sha: "22222222222", subject: "feat(server): add vapid key rotation" },
      { sha: "33333333333", subject: "docs: mention sidebar virtual list in guide" },
      { sha: "44444444444", subject: "fix(ui): adjust sidebar padding" },
      { sha: "55555555555", subject: "feat(server): land web push (#6308)" },
    ]),
  );
  const overlaps = scanOverlaps(commits, SAMPLE_ENTRIES);
  NodeAssert.deepEqual(
    overlaps.map((o) => o.id),
    ["web-push", "sidebar-virtual-list"],
  );
  NodeAssert.equal(overlaps[0]!.matches[0]!.prMatches[0], 6308);
  NodeAssert.equal(overlaps[0]!.matches[1]!.shortSha, "2222222");
  NodeAssert.ok(overlaps[0]!.matches[1]!.matchedPhrases.includes("vapid"));
  NodeAssert.equal(overlaps[1]!.matches.length, 1);
  NodeAssert.equal(overlaps[1]!.matches[0]!.shortSha, "1111111");
});

NodeTest.test("CLI scans a temp git repo and emits JSON with exit code 0", (t) => {
  const repo = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-fork-overlap-"));
  t.after(() => NodeFS.rmSync(repo, { force: true, recursive: true }));

  const git = (...args: string[]) =>
    NodeChildProcess.execFileSync(
      "git",
      ["-c", "user.name=Fork test", "-c", "user.email=test@example.test", ...args],
      { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();

  git("init", "--initial-branch=main");
  NodeFS.mkdirSync(NodePath.join(repo, "fork"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(repo, "fork", "changes.json"),
    JSON.stringify({ changes: SAMPLE_ENTRIES }, null, 2),
  );
  git("add", ".");
  git("commit", "-m", "base");
  git("tag", "v1.0.0");

  git("commit", "--allow-empty", "-m", "feat: add web push (#6308)");
  git("commit", "--allow-empty", "-m", "fix: unrelated typo");
  git("tag", "v1.1.0");

  const run = NodeChildProcess.spawnSync(
    process.execPath,
    [OVERLAP_SCRIPT, "v1.0.0", "v1.1.0", "--repo", repo, "--json"],
    { encoding: "utf8" },
  );
  NodeAssert.equal(run.status, 0, run.stderr);
  const report = JSON.parse(run.stdout) as OverlapReport;
  NodeAssert.equal(report.commitCount, 2);
  NodeAssert.equal(report.overlaps.length, 1);
  NodeAssert.equal(report.overlaps[0]!.id, "web-push");
  NodeAssert.deepEqual(report.overlaps[0]!.matches[0]!.prMatches, [6308]);
});
