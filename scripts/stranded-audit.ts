// Audit for work that sessions finished but never landed: branches whose tip is not an
// ancestor of origin/main, leftover worktrees, and stashes. A fix counts as shipped only
// when its commits are ancestors of origin/main — pushing a thread branch or an
// integration branch does not ship it, because builds and deploys track main.
//
// Run daily (timer/cron) or before a release. Exit 1 when anything is stranded past the
// age threshold so the pile-up surfaces the same day instead of at the next regression.
// One ancestry pass plus one ref listing; ahead/behind counts are computed only for the
// oldest `--limit` stranded tips (deduplicated by tip sha — local and remote refs for the
// same session branch are one piece of stranded work, not two).
// Usage: node scripts/stranded-audit.ts [--max-age-days=<n>] [--limit=<n>] [--json]
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date -- a one-shot audit; synchronous Node APIs keep it small.
import * as NodeChildProcess from "node:child_process";

function git(args: ReadonlyArray<string>): string {
  try {
    return NodeChildProcess.execFileSync("git", [...args], {
      encoding: "utf8",
      timeout: 300_000,
      // Branch listings on a busy fork run to tens of thousands of refs.
      maxBuffer: 64 * 1024 * 1024,
    }).trim();
  } catch {
    return "";
  }
}

const args = process.argv.slice(2);
const json = args.includes("--json");
const valueOf = (flag: string, fallback: number) => {
  const arg = args.find((entry) => entry.startsWith(`${flag}=`));
  const value = arg ? Number(arg.split("=")[1]) : fallback;
  return Number.isFinite(value) && value >= 0 ? value : fallback;
};
const maxAgeDays = valueOf("--max-age-days", 2);
const limit = valueOf("--limit", 100);

const now = Date.now();
const unmerged = new Set(
  git(["branch", "-a", "--no-merged", "origin/main"])
    .split("\n")
    .map((line) => line.replace(/^[\s*+]+/, "").trim())
    .filter((name) => name !== "" && name !== "main" && !name.includes("->")),
);

interface BranchTip {
  readonly name: string;
  readonly sha: string;
  readonly tipUnix: number;
  readonly subject: string;
}

const tips = new Map<string, BranchTip>();
for (const line of git([
  "for-each-ref",
  "--format=%(refname:short)%09%(objectname)%09%(committerdate:unix)%09%(*subject)%09%(subject)",
  "refs/heads",
  "refs/remotes/origin",
]).split("\n")) {
  const [name, sha, unix, annotatedSubject, subject] = line.split("\t");
  if (!name || !sha || !unmerged.has(name)) continue;
  const existing = tips.get(sha);
  // Prefer the local name over its origin/ twin for the same tip.
  if (existing && !existing.name.startsWith("origin/")) continue;
  tips.set(sha, {
    name,
    sha,
    tipUnix: Number(unix || 0),
    subject: (annotatedSubject || subject || "").slice(0, 80),
  });
}

const stranded = [...tips.values()]
  .filter((tip) => now - tip.tipUnix * 1000 > maxAgeDays * 86_400_000)
  .sort((a, b) => a.tipUnix - b.tipUnix);

interface StrandedBranch extends BranchTip {
  readonly ahead: number | null;
  readonly behind: number | null;
  readonly tipAgeDays: number;
}

const branches: Array<StrandedBranch> = stranded.map((tip, index) => ({
  ...tip,
  ahead:
    index < limit ? Number(git(["rev-list", "--count", `origin/main..${tip.sha}`]) || 0) : null,
  behind:
    index < limit ? Number(git(["rev-list", "--count", `${tip.sha}..origin/main`]) || 0) : null,
  tipAgeDays: Math.round(((now - tip.tipUnix * 1000) / 86_400_000) * 10) / 10,
}));

const mainWorktree = git(["rev-parse", "--show-toplevel"]);
const worktrees: Array<{ readonly path: string; readonly branch: string }> = [];
for (const block of git(["worktree", "list", "--porcelain"]).split("\n\n")) {
  const lines = block.split("\n");
  const path = lines.find((line) => line.startsWith("worktree "))?.slice("worktree ".length);
  if (!path || path === mainWorktree) continue;
  worktrees.push({
    path,
    branch:
      lines.find((line) => line.startsWith("branch "))?.slice("branch ".length) ?? "(detached)",
  });
}

const stash = git(["stash", "list"]).split("\n").filter(Boolean);
const report = {
  main: git(["log", "-1", "--format=%h %s", "origin/main"]),
  maxAgeDays,
  unmergedBranchRefs: unmerged.size,
  strandedBranchTips: branches.length,
  strandedBranchesSampled: branches.slice(0, limit),
  leftoverWorktrees: worktrees.length,
  worktrees: worktrees.slice(0, limit),
  stashes: stash,
};

if (json) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(`origin/main: ${report.main}`);
  console.log(
    `\nStranded branch tips (${branches.length} unique tips behind ${unmerged.size} unmerged refs, tip older than ${maxAgeDays}d):`,
  );
  for (const item of branches.slice(0, limit)) {
    console.log(
      `  ${item.name}  ahead=${item.ahead ?? "?"} behind=${item.behind ?? "?"} tipAge=${item.tipAgeDays}d  ${item.subject}`,
    );
  }
  if (branches.length > limit) console.log(`  …and ${branches.length - limit} more`);
  console.log(`\nLeftover worktrees (${worktrees.length}):`);
  for (const item of worktrees.slice(0, limit)) console.log(`  ${item.path}  ${item.branch}`);
  if (worktrees.length > limit) console.log(`  …and ${worktrees.length - limit} more`);
  console.log(`\nStashes (${stash.length}):`);
  for (const entry of stash) console.log(`  ${entry}`);
}

if (branches.length > 0 || worktrees.length > 0 || stash.length > 0) {
  process.exit(1);
}
