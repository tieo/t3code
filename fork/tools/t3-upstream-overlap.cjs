#!/usr/bin/env node
// Lists every fork-only commit on main with what upstream already has or is building for it,
// whether it could go upstream, and the draft text that exists for it (README.md).
"use strict";
const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const UPSTREAM_REPO = "pingdotgg/t3code";
const UPSTREAM_URL = `https://github.com/${UPSTREAM_REPO}`;
const RELEASE_TAG = "v[0-9]*.[0-9]*.[0-9]*";
const SEARCH_BATCH = 20;
const SEARCH_HITS = 6;
const SEARCH_WORDS = 3;
// A bug fix this small goes upstream as a pull request; a larger one starts as an issue.
const SMALL_FIX = { files: 4, lines: 150 };

const ACTIONS = ["drop ours", "keep", "upstream as PR", "upstream as issue", "discussion"];

const STOP = new Set(
  (
    "a an the and or of to in on at by for from with without into onto as is are be was were it its " +
    "this that these those no not now when while after before once again only every each any all " +
    "own one two new old more less than then so but if else via per out up down off over under " +
    "keep keeps kept stay stays stayed show shows shown make makes made let lets use uses used get gets " +
    "still also just same other others instead whole first last their them they there here what which who " +
    "fix fixes fixed add adds added remove removes removed handle handles support supports allow allows " +
    "can cannot does doesn don won isn aren never always longer"
  ).split(" "),
);

// Paths only the fork has a use for: its tooling, release and Nix packaging.
const FORK_INFRA = [/^fork\//, /^\.github\/workflows\/fork-/, /^docs\/fork/];
// Words that name the owner's hosts, accounts or private tools, read from --private (one per
// line), since a public repository must not carry them. Text carrying one is not upstream's.
let privateWords = null;
function setPrivateWords(words) {
  const list = words.map((w) => w.trim()).filter(Boolean);
  privateWords = list.length
    ? new RegExp(
        `(?<![\\w/])(${list.map((w) => w.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")).join("|")})(?![\\w])`,
        "i",
      )
    : null;
}
const TEST_FILE = /(\.test\.|\.spec\.|__tests__\/|(^|\/)tests?\/)/;
const REBASE_GLUE = /\b(rebase|rebased|carry fork changes|settle .* base|onto upstream)\b/i;

function conventional(subject) {
  const m = /^([a-z]+)(?:\(([^)]*)\))?!?:\s*(.*)$/.exec(subject);
  return m ? { type: m[1], scope: m[2] ?? "", text: m[3] } : { type: "", scope: "", text: subject };
}

function tokens(text) {
  return [
    ...new Set(
      text
        .toLowerCase()
        .replace(/\(#\d+\)/g, " ")
        .split(/[^a-z0-9]+/)
        .filter((w) => w.length >= 3 && !STOP.has(w))
        .map((w) => (w.length > 4 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w)),
    ),
  ];
}

// Word weights from how many titles carry each word, so "thread" or "server" alone makes no match.
let weights = null;
function setWeights(titles) {
  const df = new Map();
  for (const t of titles) for (const w of tokens(t)) df.set(w, (df.get(w) ?? 0) + 1);
  weights = { n: titles.length, df };
}
function weight(w) {
  return weights ? Math.log((weights.n + 1) / ((weights.df.get(w) ?? 0) + 1)) : 1;
}

function similarity(a, b) {
  const x = new Set(tokens(a));
  const y = new Set(tokens(b));
  if (x.size === 0 || y.size === 0) return 0;
  let shared = 0;
  let all = 0;
  for (const w of new Set([...x, ...y])) {
    all += weight(w);
    if (x.has(w) && y.has(w)) shared += weight(w);
  }
  return all > 0 ? shared / all : 0;
}

function fileOverlap(ours, theirs) {
  if (ours.length === 0 || theirs.length === 0) return 0;
  const set = new Set(theirs);
  return ours.filter((f) => set.has(f)).length / ours.length;
}

// The longest words of a title stand in for its most distinctive ones.
function searchWords(subject) {
  return tokens(conventional(subject).text)
    .sort((a, b) => b.length - a.length)
    .slice(0, SEARCH_WORDS);
}

// A candidate matches on a close title, or a looser title over the same files.
function matchStrength(subject, files, candidate) {
  const titleSim = similarity(conventional(subject).text, conventional(candidate.title).text);
  const files_ = candidate.files ? fileOverlap(files, candidate.files) : 0;
  const score = titleSim + 0.5 * files_;
  const matched =
    titleSim >= 0.6 || (titleSim >= 0.4 && files_ >= 0.34) || (titleSim >= 0.25 && files_ >= 0.75);
  return { matched, score, titleSim, files: files_ };
}

function upstreamability(commit, upstreamFiles) {
  const { type } = conventional(commit.subject);
  if (commit.files.length > 0 && commit.files.every((f) => FORK_INFRA.some((re) => re.test(f))))
    return { ok: false, reason: "fork-only tooling" };
  if (REBASE_GLUE.test(commit.subject)) return { ok: false, reason: "rebase follow-up" };
  if (type === "fork" || /\bfork\b/i.test(commit.subject))
    return { ok: false, reason: "fork-only tooling" };
  const privateHit =
    privateWords && (privateWords.exec(commit.subject) ?? privateWords.exec(commit.added));
  if (privateHit) return { ok: false, reason: `names our own setup ("${privateHit[0]}")` };
  if (commit.files.every((f) => TEST_FILE.test(f))) return { ok: false, reason: "tests only" };
  const forkOnly = commit.files.filter(
    (f) =>
      !upstreamFiles.has(f) && !commit.createdFiles.has(f) && !FORK_INFRA.some((re) => re.test(f)),
  );
  if (forkOnly.length > 0)
    return { ok: false, reason: `builds on fork-only code (${forkOnly[0]})` };
  if (commit.appliesUpstream === false)
    return { ok: false, reason: "builds on fork changes (does not apply to upstream main)" };
  if (type === "fix" || type === "perf")
    return { ok: true, reason: type === "perf" ? "performance fix" : "bug fix" };
  if (type === "feat") return { ok: true, reason: "general feature" };
  return { ok: false, reason: `internal change (${type || "no type"})` };
}

// Upstream's CONTRIBUTING.md: a small fix for an obvious bug is a PR with no issue, a larger fix
// links an issue that shows the bug, a behaviour change is a feature and goes to Ideas discussions,
// and an open PR that covers ours gets a +1 or a test comment instead of a second PR.
function decide(commit, verdicts = {}) {
  const m = commit.match;
  if (commit.samePatch) return { action: "drop ours", why: "upstream has the same patch" };
  if (m && (m.kind === "commit" || (m.kind === "pr" && m.state === "MERGED")))
    return { action: "drop ours", why: "upstream merged a match: verify, then drop" };
  if (m && m.kind === "pr" && m.state === "OPEN")
    return {
      action: "keep",
      why: "upstream PR open: +1 or a test comment there, drop ours once it merges",
    };
  if (!commit.upstreamable.ok) return { action: "keep", why: commit.upstreamable.reason };
  if (m && m.kind === "pr" && m.state === "CLOSED")
    return { action: "keep", why: "upstream closed a matching PR unmerged" };
  // A person's reading of the change, by title, since "fix" in a title does not make a bug.
  const verdict = verdicts[commit.subject];
  if (verdict) return { action: verdict.action, why: verdict.why };
  const { type } = conventional(commit.subject);
  if (type === "feat") return { action: "discussion", why: "a feature goes to Ideas discussions" };
  const issue = m && m.kind === "issue" && m.state === "OPEN" ? `, linking #${m.number}` : "";
  const small = commit.files.length <= SMALL_FIX.files && commit.lines <= SMALL_FIX.lines;
  return small
    ? {
        action: "upstream as PR",
        why: `small bug fix${issue}; unchecked: a behaviour change is a feature`,
      }
    : {
        action: "upstream as issue",
        why: `larger fix: an issue that shows the bug, then a PR linking it${issue}`,
      };
}

// Sections of the draft files: a heading with its text, the commits and paths it names.
function parseDrafts(dir) {
  if (!dir || !fs.existsSync(dir)) return [];
  const sections = [];
  for (const name of fs
    .readdirSync(dir)
    .filter((n) => n.endsWith(".md"))
    .sort()) {
    const file = path.join(dir, name);
    let current = null;
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      const h = /^#{2,4}\s+(.*)$/.exec(line);
      if (h) {
        current = { file, heading: h[1].trim(), text: "" };
        sections.push(current);
      } else if (current) current.text += `${line}\n`;
    }
  }
  return sections.map((s) => ({
    ...s,
    shas: [...new Set(s.text.match(/\b[0-9a-f]{10,40}\b/g) ?? [])],
    paths: [...new Set(s.text.match(/\b(?:apps|packages)\/[\w./-]+\.[a-z]+/g) ?? [])],
  }));
}

function draftFor(commit, drafts, subjectOf) {
  for (const d of drafts) {
    if (d.shas.some((sha) => sha && commit.sha.startsWith(sha))) return d;
    if (d.shas.some((sha) => subjectOf(sha) === commit.subject)) return d;
    if (
      d.paths.some((p) => commit.files.includes(p)) &&
      similarity(d.heading, commit.subject) >= 0.15
    )
      return d;
  }
  return null;
}

function cell(text) {
  return String(text).replace(/\|/g, "\\|").replace(/\n/g, " ");
}

function matchCell(commit) {
  if (commit.samePatch) return "same patch upstream";
  if (commit.searchFailed) return "search failed";
  const m = commit.match;
  if (!m) return "none found";
  const label =
    m.kind === "commit"
      ? `commit ${m.ref}`
      : `${m.kind === "pr" ? "PR" : "issue"} #${m.number} ${m.state.toLowerCase()}`;
  return `[${cell(label)}](${m.url}) ${cell(m.title)}`;
}

function renderReport({ generated, lag, commits, reportDir }) {
  const counts = Object.fromEntries(ACTIONS.map((a) => [a, 0]));
  for (const c of commits) counts[c.decision.action]++;
  const row = (c) => {
    const draft = c.draft
      ? `[${cell(c.draft.heading)}](${path.relative(reportDir, c.draft.file)})`
      : "";
    return `| [${c.short}](https://github.com/tieo/t3code/commit/${c.sha}) | ${cell(c.subject)} | ${matchCell(c)} | ${
      c.upstreamable.ok ? "yes" : "no"
    }: ${cell(c.upstreamable.reason)} | **${c.decision.action}**: ${cell(c.decision.why)} | ${draft} |`;
  };
  const head =
    "| ours | title | upstream match | upstreamable | action | draft |\n|---|---|---|---|---|---|";
  const group = (action) => commits.filter((c) => c.decision.action === action);
  const lines = [
    "# Fork changes against upstream",
    "",
    `Generated ${generated} by \`fork/tools/t3-upstream-overlap.cjs\` in tieo/t3code. Upstream issues, PRs and discussions are posted only after the user's go per item.`,
    "",
    "## Fork lag",
    "",
    `| | |\n|---|---|\n| main | \`${lag.main}\` on \`${lag.base}\` (${lag.baseDate}) |\n| fork-only commits | ${lag.ours} |\n| upstream/main | \`${lag.upstream}\` (${lag.upstreamDate}) |\n| behind upstream/main | ${lag.behind} commits |\n| newest upstream tag | \`${lag.newestTag}\` (${lag.newestTagBehind} commits ahead of our base) |`,
    "",
    "## Suggested actions",
    "",
    "| action | commits |\n|---|---|",
    ...ACTIONS.map((a) => `| ${a} | ${counts[a]} |`),
    "",
  ];
  for (const action of ["upstream as PR", "upstream as issue", "discussion", "drop ours"]) {
    const rows = group(action).sort((a, b) => (b.draft ? 1 : 0) - (a.draft ? 1 : 0));
    lines.push(
      `## ${action} (${rows.length})`,
      "",
      rows.length ? head : "None.",
      ...rows.map(row),
      "",
    );
  }
  const kept = group("keep");
  lines.push(
    `## keep (${kept.length})`,
    "",
    "<details><summary>Show</summary>",
    "",
    head,
    ...kept.map(row),
    "",
    "</details>",
    "",
  );
  return { text: lines.join("\n"), counts };
}

function gitRunner(repo) {
  return (...args) =>
    execFileSync("git", args, {
      cwd: repo,
      encoding: "utf8",
      maxBuffer: 1 << 30,
      stdio: ["ignore", "pipe", "pipe"],
    }).replace(/\n$/, "");
}

function readCommits(git, range) {
  const commits = new Map();
  const log = git(
    "log",
    "--reverse",
    "--no-merges",
    "--format=%x1e%H%x1f%h%x1f%s",
    "--numstat",
    range,
  );
  for (const chunk of log.split("\x1e").filter(Boolean)) {
    const [header, ...rest] = chunk.split("\n");
    const [sha, short, subject] = header.split("\x1f");
    const files = [];
    let lines = 0;
    for (const l of rest.filter(Boolean)) {
      const [add, del, file] = l.split("\t");
      files.push(file);
      lines += (Number(add) || 0) + (Number(del) || 0);
    }
    commits.set(sha, { sha, short, subject, files, lines, added: "", createdFiles: new Set() });
  }
  // Added lines, and files each commit creates, for the private-name and fork-only-code checks.
  const patch = git("log", "--no-merges", "--format=%x1e%H", "-p", "-U0", "--no-color", range);
  for (const chunk of patch.split("\x1e").filter(Boolean)) {
    const nl = chunk.indexOf("\n");
    const c = commits.get(chunk.slice(0, nl));
    if (!c) continue;
    const body = chunk.slice(nl + 1);
    c.added = body
      .split("\n")
      .filter((l) => l.startsWith("+") && !l.startsWith("+++"))
      .join("\n");
    for (const m of body.matchAll(
      /^new file mode .*\n(?:index .*\n)?--- \/dev\/null\n\+\+\+ b\/(.*)$/gm,
    ))
      c.createdFiles.add(m[1]);
  }
  return [...commits.values()];
}

// Whether each commit's patch applies to upstream's tree alone: one that needs fork lines around it
// cannot go upstream before the fork change it builds on.
function markApplies(repo, git, commits, upstreamRef) {
  const index = path.join(fs.mkdtempSync(path.join(require("os").tmpdir(), "overlap-")), "index");
  const env = { ...process.env, GIT_INDEX_FILE: index };
  try {
    execFileSync("git", ["read-tree", upstreamRef], { cwd: repo, env, stdio: "ignore" });
    for (const c of commits) {
      const patch = git("show", "--format=", "--binary", "--no-color", c.sha);
      if (!patch.trim()) continue;
      try {
        execFileSync("git", ["apply", "--cached", "--check"], {
          cwd: repo,
          env,
          input: `${patch}\n`,
          stdio: ["pipe", "ignore", "ignore"],
        });
        c.appliesUpstream = true;
      } catch {
        c.appliesUpstream = false;
      }
    }
  } finally {
    fs.rmSync(path.dirname(index), { recursive: true, force: true });
  }
}

function readUpstreamCommits(git, range) {
  const out = [];
  for (const chunk of git("log", "--no-merges", "--format=%x1e%H%x1f%s", "--name-only", range)
    .split("\x1e")
    .filter(Boolean)) {
    const [header, ...files] = chunk.split("\n");
    const [sha, title] = header.split("\x1f");
    const pr = /\(#(\d+)\)\s*$/.exec(title);
    out.push({
      kind: "commit",
      ref: sha.slice(0, 10),
      title,
      files: files.filter(Boolean),
      url: pr ? `${UPSTREAM_URL}/pull/${pr[1]}` : `${UPSTREAM_URL}/commit/${sha}`,
      state: "MERGED",
    });
  }
  return out;
}

function graphql(query) {
  const out = execFileSync("gh", ["api", "graphql", "-f", `query=${query}`], {
    encoding: "utf8",
    maxBuffer: 1 << 28,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return JSON.parse(out);
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// One GraphQL request carries a batch of searches; a rate-limited batch waits and is tried again.
function searchUpstream(queries, run = graphql, wait = sleep) {
  const results = new Map();
  const failed = new Set();
  for (let i = 0; i < queries.length; i += SEARCH_BATCH) {
    const batch = queries.slice(i, i + SEARCH_BATCH);
    const body = batch
      .map(
        (q, j) =>
          `q${j}: search(type: ISSUE, first: ${SEARCH_HITS}, query: ${JSON.stringify(`repo:${UPSTREAM_REPO} ${q}`)}) { nodes { __typename ` +
          `... on PullRequest { number title url state files(first: 60) { nodes { path } } } ` +
          `... on Issue { number title url state } } }`,
      )
      .join("\n");
    let data = null;
    for (let attempt = 0; attempt < 4 && data === null; attempt++) {
      try {
        const answer = run(`{ ${body} }`);
        if (answer.errors?.length && !answer.data) throw new Error(answer.errors[0].message);
        data = answer.data;
      } catch (error) {
        const text = String(error.stderr ?? error.message ?? error);
        if (attempt === 3 || !/rate limit|abuse|secondary|timeout|502|503/i.test(text)) {
          process.stderr.write(`upstream search failed: ${text.split("\n")[0]}\n`);
          break;
        }
        wait(60_000 * (attempt + 1));
      }
    }
    batch.forEach((q, j) => {
      const nodes = data?.[`q${j}`]?.nodes;
      if (!nodes) return failed.add(q);
      results.set(
        q,
        nodes
          .filter((n) => n.number)
          .map((n) => ({
            kind: n.__typename === "PullRequest" ? "pr" : "issue",
            number: n.number,
            title: n.title,
            url: n.url,
            state: n.state,
            files: n.files?.nodes?.map((f) => f.path) ?? null,
          })),
      );
    });
  }
  return { results, failed };
}

function best(subject, files, candidates) {
  let top = null;
  for (const candidate of candidates) {
    const s = matchStrength(subject, files, candidate);
    if (s.matched && (!top || s.score > top.score)) top = { ...candidate, score: s.score };
  }
  return top;
}

function parseArgs(argv) {
  const opts = { main: "origin/main", upstream: "upstream/main", fetch: true, commit: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      if (argv[i + 1] === undefined) throw new Error(`${a} needs a value`);
      return argv[++i];
    };
    if (a === "--repo") opts.repo = value();
    else if (a === "--out") opts.out = value();
    else if (a === "--drafts") opts.drafts = value();
    else if (a === "--private") opts.private = value();
    else if (a === "--verdicts") opts.verdicts = value();
    else if (a === "--main") opts.main = value();
    else if (a === "--upstream") opts.upstream = value();
    else if (a === "--base") opts.base = value();
    else if (a === "--no-fetch") opts.fetch = false;
    else if (a === "--commit") opts.commit = true;
    else throw new Error(`unknown argument ${a}`);
  }
  if (!opts.repo || !opts.out)
    throw new Error(
      "usage: t3-upstream-overlap --repo <clone> --out <report.md> [--drafts <dir>] [--private <words file>] [--verdicts <verdicts.json>] [--commit]",
    );
  return opts;
}

function main(argv) {
  const opts = parseArgs(argv);
  const git = gitRunner(opts.repo);
  if (opts.private) setPrivateWords(fs.readFileSync(opts.private, "utf8").split("\n"));
  if (opts.fetch) {
    git("fetch", "--quiet", "origin", "main");
    git("fetch", "--quiet", "--tags", "upstream", "main");
  }
  const mainSha = git("rev-parse", opts.main);
  const base =
    opts.base ??
    git(
      "describe",
      "--tags",
      "--abbrev=0",
      "--match",
      RELEASE_TAG,
      "--exclude",
      "*-preview*",
      mainSha,
    );
  const newestTag = git(
    "for-each-ref",
    "--sort=-creatordate",
    "--count=1",
    "--format=%(refname:short)",
    `refs/tags/${RELEASE_TAG}`,
  );
  const lag = {
    main: mainSha.slice(0, 10),
    base,
    baseDate: git("log", "-1", "--format=%cs", base),
    ours: Number(git("rev-list", "--count", "--no-merges", `${base}..${mainSha}`)),
    upstream: git("rev-parse", "--short=10", opts.upstream),
    upstreamDate: git("log", "-1", "--format=%cs", opts.upstream),
    behind: Number(git("rev-list", "--count", `${mainSha}..${opts.upstream}`)),
    newestTag,
    newestTagBehind: Number(git("rev-list", "--count", `${base}..${newestTag}`)),
  };

  const commits = readCommits(git, `${base}..${mainSha}`);
  const samePatch = new Set(
    git("cherry", opts.upstream, mainSha, base)
      .split("\n")
      .filter((l) => l.startsWith("- "))
      .map((l) => l.slice(2)),
  );
  const upstreamFiles = new Set(git("ls-tree", "-r", "--name-only", opts.upstream).split("\n"));
  const upstreamCommits = readUpstreamCommits(git, `${base}..${opts.upstream}`);
  setWeights([
    ...commits.map((c) => conventional(c.subject).text),
    ...upstreamCommits.map((u) => conventional(u.title).text),
  ]);
  markApplies(
    opts.repo,
    git,
    commits.filter(
      (c) => !samePatch.has(c.sha) && !c.files.every((f) => FORK_INFRA.some((re) => re.test(f))),
    ),
    opts.upstream,
  );
  for (const c of commits) {
    c.samePatch = samePatch.has(c.sha);
    c.upstreamable = upstreamability(c, upstreamFiles);
    c.match = c.samePatch ? null : best(c.subject, c.files, upstreamCommits);
  }

  const searchable = commits.filter(
    (c) =>
      !c.samePatch && !c.match && !/fork-only tooling|rebase follow-up/.test(c.upstreamable.reason),
  );
  const queryOf = new Map(searchable.map((c) => [c.sha, searchWords(c.subject).join(" ")]));
  const queries = [...new Set([...queryOf.values()].filter(Boolean))];
  const { results, failed } = searchUpstream(queries);
  for (const c of searchable) {
    const q = queryOf.get(c.sha);
    if (!q) continue;
    if (failed.has(q)) c.searchFailed = true;
    else c.match = best(c.subject, c.files, results.get(q) ?? []);
  }

  const drafts = parseDrafts(opts.drafts);
  const verdicts = opts.verdicts ? JSON.parse(fs.readFileSync(opts.verdicts, "utf8")) : {};
  const subjects = new Map();
  const subjectOf = (sha) => {
    if (!subjects.has(sha)) {
      try {
        subjects.set(sha, git("log", "-1", "--format=%s", sha));
      } catch {
        // A draft can name a commit this clone never fetched; it then matches by path and words only.
        subjects.set(sha, null);
      }
    }
    return subjects.get(sha);
  };
  for (const c of commits) {
    c.draft = draftFor(c, drafts, subjectOf);
    c.decision = decide(c, verdicts);
  }

  const { text, counts } = renderReport({
    generated: new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC",
    lag,
    commits,
    reportDir: path.dirname(path.resolve(opts.out)),
  });
  fs.mkdirSync(path.dirname(opts.out), { recursive: true });
  fs.writeFileSync(opts.out, text);
  process.stdout.write(
    `${commits.length} fork commits, ${lag.behind} behind upstream/main: ${ACTIONS.map((a) => `${a} ${counts[a]}`).join(", ")}\n`,
  );
  if (opts.commit) {
    const dir = path.dirname(path.resolve(opts.out));
    const gitOut = (...args) =>
      execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    gitOut("add", path.basename(opts.out));
    if (gitOut("status", "--porcelain", "--", path.basename(opts.out)).trim()) {
      gitOut("commit", "--quiet", "-m", "upstream overlap report", "--", path.basename(opts.out));
      gitOut("pull", "--quiet", "--rebase");
      gitOut("push", "--quiet");
    }
  }
  const failedCount = searchable.filter((c) => c.searchFailed).length;
  if (failedCount > 0) {
    process.stderr.write(
      `${failedCount} commits could not be searched upstream; the report marks them.\n`,
    );
    return 1;
  }
  return 0;
}

module.exports = {
  conventional,
  tokens,
  similarity,
  setWeights,
  setPrivateWords,
  searchWords,
  matchStrength,
  upstreamability,
  decide,
  parseDrafts,
  draftFor,
  searchUpstream,
  renderReport,
  parseArgs,
};

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`t3-upstream-overlap: ${error.message}\n`);
    process.exitCode = 2;
  }
}
