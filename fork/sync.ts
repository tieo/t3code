// Daily upstream sync; fork/README.md has the policy, usage and environment.
// Exits 1 when the rebase stops or any step fails, so the timer's failure alert fires.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const RELEASE_TAG = /^v\d+\.\d+\.\d+(-nightly\.\d+\.\d+)?$/;
const UPSTREAM_REPO = "pingdotgg/t3code";
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export interface SeenTag {
  readonly sha: string;
  readonly firstSeen: string;
}
export type SeenTags = Readonly<Record<string, SeenTag>>;

export interface TagRef {
  readonly tag: string;
  readonly sha: string;
}

export interface TagInfo extends TagRef {
  readonly commitTime: number;
}

/** Parses `git ls-remote --tags` output, preferring peeled `^{}` commit SHAs. */
export function parseLsRemoteTags(output: string): TagRef[] {
  const tags = new Map<string, string>();
  for (const line of output.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab === -1) continue;
    const sha = line.slice(0, tab).trim();
    const ref = line.slice(tab + 1).trim();
    if (!ref.startsWith("refs/tags/")) continue;
    const peeled = ref.endsWith("^{}");
    const tag = peeled ? ref.slice("refs/tags/".length, -3) : ref.slice("refs/tags/".length);
    if (!RELEASE_TAG.test(tag)) continue;
    if (peeled || !tags.has(tag)) tags.set(tag, sha);
  }
  return [...tags].map(([tag, sha]) => ({ tag, sha }));
}

/** Adds tags not seen before, and restarts the wait for a tag that now points elsewhere. */
export function recordSeen(seen: SeenTags, tags: ReadonlyArray<TagRef>, now: Date): SeenTags {
  const next: Record<string, SeenTag> = { ...seen };
  for (const { tag, sha } of tags) {
    if (next[tag]?.sha !== sha) next[tag] = { sha, firstSeen: now.toISOString() };
  }
  return next;
}

/**
 * The newest tag that has waited long enough and descends from the current base,
 * or null when main is already on the newest due tag.
 */
export function pickBase(input: {
  readonly seen: SeenTags;
  readonly tags: ReadonlyArray<TagInfo>;
  readonly base: string;
  readonly baseSha: string;
  readonly now: Date;
  readonly waitDays: number;
  readonly descendsFromBase: (sha: string) => boolean;
}): TagInfo | null {
  const due = input.now.getTime() - input.waitDays * DAY_MS;
  const candidates = input.tags
    .filter((t) => t.tag !== input.base && t.sha !== input.baseSha)
    .filter((t) => {
      const seen = input.seen[t.tag];
      return seen !== undefined && seen.sha === t.sha && Date.parse(seen.firstSeen) <= due;
    })
    .slice()
    .sort((a, b) => b.commitTime - a.commitTime);
  return candidates.find((t) => input.descendsFromBase(t.sha)) ?? null;
}

/** A rebase failure the sync reported and main has not moved past since. */
export interface OpenFailure {
  readonly base: string;
  readonly tag: string;
  readonly firstReported: string;
  /** Last time this failure was reported or escalated, so frequent ticks stay quiet. */
  readonly lastReported?: string;
  /** `origin/main` SHA when the failure happened, so a new push retries immediately. */
  readonly mainSha?: string;
  /** The thread started for it once the owner left it a day, so later nights reuse it. */
  readonly escalatedThread: string | null;
}

/** Returns true when a known open failure should be retried (new target/main or cooldown elapsed). */
export function shouldRetryFailure(
  open: OpenFailure | null,
  current: { readonly base: string; readonly tag: string; readonly mainSha: string },
  now: Date,
  cooldownMs: number,
): boolean {
  if (open === null) return true;
  if (open.base !== current.base || open.tag !== current.tag) return true;
  if (open.mainSha !== undefined && open.mainSha !== current.mainSha) return true;
  const last = Date.parse(open.lastReported ?? open.firstReported);
  return Number.isNaN(last) || now.getTime() - last >= cooldownMs;
}

/**
 * What a failed rebase does: a new failure goes to the owner; one still open on main's same base
 * a later night means nobody acted, so it goes to a thread that can.
 */
export function failureStep(
  open: OpenFailure | null,
  failure: { readonly base: string; readonly tag: string },
  now: Date,
): { readonly open: OpenFailure; readonly escalate: boolean } {
  if (open === null || open.base !== failure.base) {
    return {
      open: { ...failure, firstReported: now.toISOString(), escalatedThread: null },
      escalate: false,
    };
  }
  return { open: { ...open, tag: failure.tag }, escalate: true };
}

/**
 * Lines that only record upstream state or a clean rebase. They belong in
 * upstream-report.log; waking a thread for them adds noise without action.
 */
export function isInformationalReportLine(line: string): boolean {
  return /^(?:Upstream (?:merged|closed|open) for |Rebased main from |Would rebase main from )/.test(
    line,
  );
}

/** Send only for escalations or actionable lines (conflict, failure, overlap, unreadable, reply). */
export function shouldSendReport(report: readonly string[], escalated: boolean): boolean {
  return escalated || report.some((line) => !isInformationalReportLine(line));
}

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

/**
 * Spawn buffer for gh and git output. Node's 1 MiB default truncates the watch
 * GraphQL answer (full comment bodies for every watched URL), so its JSON no
 * longer parses.
 */
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

/** Runs gh, once more after a failure: a single dropped request must not become a report. */
function gh(args: string[]): string {
  const run = () =>
    NodeChildProcess.execFileSync("gh", args, {
      encoding: "utf8",
      maxBuffer: MAX_OUTPUT_BYTES,
      stdio: ["ignore", "pipe", "pipe"],
    });
  try {
    return run();
  } catch {
    return run();
  }
}

/**
 * "open", "closed", "merged <sha>" or "closed by <PR url> (merged)" for an upstream issue or PR
 * URL, or null when gh cannot read it.
 */
export function upstreamState(url: string): string | null {
  const match = /\/(issues|pull|discussions)\/(\d+)$/.exec(url);
  if (!match) return null;
  try {
    if (match[1] === "discussions") {
      const discussion = JSON.parse(
        gh(["api", `repos/${UPSTREAM_REPO}/discussions/${match[2]}`]),
      ) as { state: string; state_reason?: string | null };
      return discussion.state_reason
        ? `${discussion.state} (${discussion.state_reason})`
        : discussion.state;
    }
    if (match[1] === "pull") {
      const pr = JSON.parse(
        gh(["pr", "view", match[2], "--repo", UPSTREAM_REPO, "--json", "state,mergeCommit"]),
      ) as { state: string; mergeCommit: { oid: string } | null };
      return pr.state === "MERGED"
        ? `merged ${pr.mergeCommit?.oid ?? ""}`.trim()
        : pr.state.toLowerCase();
    }
    const issue = JSON.parse(
      gh([
        "issue",
        "view",
        match[2],
        "--repo",
        UPSTREAM_REPO,
        "--json",
        "state,closedByPullRequestsReferences",
      ]),
    ) as { state: string; closedByPullRequestsReferences: { url: string }[] };
    const fixes = issue.closedByPullRequestsReferences.map((pr) => pr.url);
    return issue.state === "CLOSED" && fixes.length > 0
      ? `closed by ${fixes.join(", ")}`
      : issue.state.toLowerCase();
  } catch (error) {
    const detail = String((error as { stderr?: unknown }).stderr ?? error).trim();
    console.error(`fork sync: cannot read ${url}: ${detail.split("\n")[0]}`);
    return null;
  }
}

const SELF_LOGIN = process.env.FORK_SELF_LOGIN ?? "tieo";
const [UPSTREAM_OWNER, UPSTREAM_NAME] = UPSTREAM_REPO.split("/") as [string, string];
const SEEN_IDS_KEPT = 200;
const REPORT_LINES_MAX = 8;
const OVERLAP_LINES_MAX = 3;
const OVERLAP_SEARCH_KEY = "_search";
const OVERLAP_SEARCH_VERSION = "title-phrase-1";

export interface WatchEntry {
  readonly id: string;
  readonly author: string;
  readonly bot: boolean;
  readonly url: string;
  readonly text: string;
}
export interface WatchSnapshot {
  readonly labels: ReadonlyArray<string>;
  readonly entries: ReadonlyArray<WatchEntry>;
}
export interface WatchMarker {
  readonly labels: ReadonlyArray<string>;
  readonly seen: ReadonlyArray<string>;
}

const ENTRY_FIELDS = "id url author { __typename login } body";
const COMMENT_FIELDS = `comments(last: 30) { nodes { ${ENTRY_FIELDS} } }`;
const WATCH_SELECTION: Record<string, string> = {
  issues: `... on Issue { labels(first: 30) { nodes { name } } ${COMMENT_FIELDS} }`,
  pull: `... on PullRequest {
    labels(first: 30) { nodes { name } } ${COMMENT_FIELDS}
    reviews(last: 30) { nodes { ${ENTRY_FIELDS} state } }
    reviewThreads(last: 30) { nodes { comments(last: 10) { nodes { ${ENTRY_FIELDS} } } } }
  }`,
  discussions: `... on Discussion {
    labels(first: 30) { nodes { name } }
    comments(last: 30) { nodes { ${ENTRY_FIELDS} replies(last: 10) { nodes { ${ENTRY_FIELDS} } } } }
  }`,
};
const WATCH_ROOT: Record<string, string> = {
  issues: "issue",
  pull: "pullRequest",
  discussions: "discussion",
};

export function parseUpstreamUrl(url: string): { kind: string; number: number } | null {
  const match = /\/(issues|pull|discussions)\/(\d+)$/.exec(url);
  return match ? { kind: match[1]!, number: Number(match[2]) } : null;
}

/** One GraphQL request for the labels and the newest comments, reviews and replies of every URL. */
export function buildWatchQuery(urls: ReadonlyArray<string>): string {
  const fields = urls.flatMap((url, index) => {
    const item = parseUpstreamUrl(url);
    return item
      ? [
          `u${index}: ${WATCH_ROOT[item.kind]}(number: ${item.number}) { ${WATCH_SELECTION[item.kind]} }`,
        ]
      : [];
  });
  return `query { repository(owner: "${UPSTREAM_OWNER}", name: "${UPSTREAM_NAME}") { ${fields.join(" ")} } }`;
}

interface RawNode {
  id?: string;
  url?: string;
  author?: { __typename: string; login: string } | null;
  body?: string;
  state?: string;
  comments?: { nodes: RawNode[] };
  replies?: { nodes: RawNode[] };
}
interface RawItem {
  labels: { nodes: { name: string }[] };
  comments?: { nodes: RawNode[] };
  reviews?: { nodes: RawNode[] };
  reviewThreads?: { nodes: { comments: { nodes: RawNode[] } }[] };
}

/**
 * The first sentence of the first line that says something: skips HTML comments (also across
 * lines), `> [!NOTE]` tags and agent banners such as "🤖 X responding on behalf of Y".
 */
export function firstLine(body: string): string {
  const line = body
    .replace(/<!--[\s\S]*?(-->|$)/g, "")
    .split("\n")
    .map((l) =>
      l
        .replace(/<[^>]*>/g, "")
        .replace(/\*\*/g, "")
        .replace(/^[\s>#]+/, "")
        .trim(),
    )
    .find((l) => l !== "" && !/^\[![A-Z]+\]$/.test(l) && !/^🤖.*\bon behalf of\b/i.test(l));
  const text = line ?? "";
  return (/^.*?[.!?](?=\s|$)/.exec(text)?.[0] ?? text).slice(0, 160);
}

/** Flattens an item's comments, discussion replies, reviews and inline review comments. */
export function toSnapshot(item: RawItem): WatchSnapshot {
  const nodes: RawNode[] = [
    ...(item.comments?.nodes ?? []).flatMap((c) => [c, ...(c.replies?.nodes ?? [])]),
    ...(item.reviews?.nodes ?? []),
    ...(item.reviewThreads?.nodes ?? []).flatMap((t) => t.comments.nodes),
  ];
  return {
    labels: item.labels.nodes.map((l) => l.name),
    entries: nodes.map((n) => ({
      id: n.id ?? "",
      author: n.author?.login ?? "ghost",
      bot: n.author?.__typename === "Bot" || (n.author?.login ?? "").endsWith("[bot]"),
      url: n.url ?? "",
      text: firstLine(n.body ?? "") || (n.state ?? "").toLowerCase(),
    })),
  };
}

/**
 * What changed since the marker: labels added or removed and comments by anyone but us.
 * A URL with no marker yet is a baseline: everything on it counts as seen, nothing is reported.
 */
export function diffWatch(
  marker: WatchMarker | undefined,
  snapshot: WatchSnapshot,
  self: string,
  itemUrl: string,
): { lines: string[]; marker: WatchMarker } {
  const ids = snapshot.entries.map((e) => e.id);
  const next: WatchMarker = {
    labels: snapshot.labels,
    seen: [...new Set([...(marker?.seen ?? []), ...ids])].slice(-SEEN_IDS_KEPT),
  };
  if (marker === undefined) return { lines: [], marker: next };
  const lines: string[] = [];
  const added = snapshot.labels.filter((l) => !marker.labels.includes(l)).map((l) => `+${l}`);
  const removed = marker.labels.filter((l) => !snapshot.labels.includes(l)).map((l) => `-${l}`);
  if (added.length + removed.length > 0)
    lines.push(`labels ${[...added, ...removed].join(" ")} ${itemUrl}`);
  const seen = new Set(marker.seen);
  for (const entry of snapshot.entries) {
    if (seen.has(entry.id) || entry.author === self || entry.bot) continue;
    lines.push(`${entry.author}: ${entry.text} ${entry.url}`);
  }
  return { lines, marker: next };
}

/** Runs one GraphQL request; a partly failed answer (an item gone) still carries data. */
function graphql(query: string, variables: Record<string, string> = {}): { data?: unknown } {
  const args = ["api", "graphql", "-f", `query=${query}`];
  for (const [name, value] of Object.entries(variables)) args.push("-f", `${name}=${value}`);
  try {
    return JSON.parse(gh(args));
  } catch (error) {
    const out = (error as { stdout?: string }).stdout;
    if (out) return JSON.parse(out);
    throw error;
  }
}

/**
 * Snapshots keyed by URL; an unreadable item is absent from the result.
 * Five URLs per request: one answer for every URL carries each item's full
 * comment bodies and outgrows the spawn buffer as the watch list grows.
 */
export function fetchWatchSnapshots(urls: ReadonlyArray<string>): Map<string, WatchSnapshot> {
  const result = new Map<string, WatchSnapshot>();
  const readable = urls.filter((url) => parseUpstreamUrl(url) !== null);
  const CHUNK = 5;
  for (let from = 0; from < readable.length; from += CHUNK) {
    const chunk = readable.slice(from, from + CHUNK);
    const answer = graphql(buildWatchQuery(chunk)) as {
      data?: { repository?: Record<string, RawItem | null> };
    };
    chunk.forEach((url, index) => {
      const item = answer.data?.repository?.[`u${index}`];
      if (item) result.set(url, toSnapshot(item));
    });
  }
  return result;
}

/** GitHub's search ranks by words anywhere; a match counts only with the term as a phrase in the title. */
export function titleHasPhrase(title: string, term: string): boolean {
  return title.toLowerCase().includes(term.toLowerCase());
}

/**
 * Pull request, issue and discussion hits for each term, in one GraphQL request per 15 terms:
 * `gh search` calls per term pass GitHub's search limit of 30 requests a minute.
 */
export function searchUpstream(
  terms: ReadonlyArray<string>,
): Map<string, { url: string; title: string }[]> {
  const result = new Map<string, { url: string; title: string }[]>();
  const unique = [...new Set(terms)];
  const CHUNK = 15;
  for (let from = 0; from < unique.length; from += CHUNK) {
    const chunk = unique.slice(from, from + CHUNK);
    const declarations = chunk.map((_, i) => `$q${i}: String!`).join(", ");
    const fields = chunk
      .flatMap((_, i) =>
        ["ISSUE", "DISCUSSION"].map(
          (type) =>
            `${type[0]!.toLowerCase()}${i}: search(query: $q${i}, type: ${type}, first: 20) { nodes { ... on Issue { url title } ... on PullRequest { url title } ... on Discussion { url title } } }`,
        ),
      )
      .join(" ");
    const variables = Object.fromEntries(
      chunk.map((term, i) => [`q${i}`, `repo:${UPSTREAM_REPO} in:title "${term}"`]),
    );
    const answer = graphql(`query(${declarations}) { ${fields} }`, variables) as {
      data?: Record<string, { nodes: { url?: string; title?: string }[] }>;
    };
    if (answer.data === undefined) throw new Error("upstream search answered without data");
    chunk.forEach((term, i) => {
      const nodes = [
        ...(answer.data?.[`i${i}`]?.nodes ?? []),
        ...(answer.data?.[`d${i}`]?.nodes ?? []),
      ];
      result.set(
        term,
        nodes.flatMap((n) =>
          n.url && n.title && titleHasPhrase(n.title, term) ? [{ url: n.url, title: n.title }] : [],
        ),
      );
    });
  }
  return result;
}

export const UNREADABLE_AFTER = 3;

/** Consecutive failed reads per key; a failure reaches the report once, on the run it becomes persistent. */
export class UnreadableRuns {
  readonly counts: Record<string, number>;
  constructor(counts: Record<string, number>) {
    this.counts = { ...counts };
  }
  note(key: string, failed: boolean): boolean {
    if (!failed) {
      delete this.counts[key];
      return false;
    }
    this.counts[key] = (this.counts[key] ?? 0) + 1;
    return this.counts[key] === UNREADABLE_AFTER;
  }
}

function readJson<T>(path: string, fallback: T): T {
  try {
    return JSON.parse(NodeFS.readFileSync(path, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw error;
  }
}

function writeJson(path: string, value: unknown): void {
  NodeFS.writeFileSync(`${path}.tmp`, `${JSON.stringify(value, null, 2)}\n`);
  NodeFS.renameSync(`${path}.tmp`, path);
}

function main(): void {
  const dryRun = process.argv.includes("--dry-run");
  const forceWatch = process.argv.includes("--watch");
  const forceRebase = process.argv.includes("--rebase");
  const repo = env("FORK_REPO_DIR");
  const stateDir = env("FORK_STATE_DIR");
  const owner = env("FORK_OWNER_THREAD");
  const waitDays = Number(process.env.FORK_WAIT_DAYS ?? "1");
  const rebaseHours = Number(process.env.FORK_REBASE_HOURS ?? "24");
  const watchHours = Number(process.env.FORK_WATCH_HOURS ?? "6");
  const escalateHours = Number(process.env.FORK_ESCALATE_HOURS ?? "24");
  NodeFS.mkdirSync(stateDir, { recursive: true });
  const now = new Date();

  const git = (...args: string[]) =>
    NodeChildProcess.execFileSync("git", args, {
      cwd: repo,
      encoding: "utf8",
      maxBuffer: MAX_OUTPUT_BYTES,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const gitOk = (...args: string[]) => {
    try {
      git(...args);
      return true;
    } catch {
      return false;
    }
  };
  const report: string[] = [];
  // State is saved only once the report is delivered, so a failed send repeats it next run.
  const commits: (() => void)[] = [];

  // Fetch origin/main only when its remote tip moved (the timer wrapper usually fetched it).
  const remoteMainLine = git("ls-remote", "--heads", "origin", "main").split("\n")[0] ?? "";
  const remoteMainSha = remoteMainLine.split("\t")[0]?.trim() ?? "";
  const localOriginMain = gitOk("rev-parse", "--verify", "refs/remotes/origin/main")
    ? git("rev-parse", "refs/remotes/origin/main")
    : "";
  if (remoteMainSha !== "" && remoteMainSha !== localOriginMain) {
    git("fetch", "--quiet", "--no-tags", "origin", "+refs/heads/main:refs/remotes/origin/main");
  }

  // The timer runs the clone's copy of this file, checked out by the previous night. Main's
  // newer changes.json or state can need main's newer script, so that one runs instead.
  const self = NodeURL.fileURLToPath(import.meta.url);
  const clonedSelf = NodePath.join(repo, "fork/sync.ts");
  if (
    process.env.FORK_SYNC_REEXEC === undefined &&
    NodeFS.existsSync(clonedSelf) &&
    NodeFS.realpathSync(self) === NodeFS.realpathSync(clonedSelf) &&
    git("show", "origin/main:fork/sync.ts") !== NodeFS.readFileSync(self, "utf8").trim()
  ) {
    git("checkout", "--quiet", "--force", "-B", "fork-sync", "origin/main");
    const rerun = NodeChildProcess.spawnSync(process.execPath, [self, ...process.argv.slice(2)], {
      stdio: "inherit",
      env: { ...process.env, FORK_SYNC_REEXEC: "1" },
    });
    process.exitCode = rerun.status ?? 1;
    return;
  }

  // Sight new upstream release tags via ls-remote (no object fetch) so firstSeen is accurate.
  const remoteTags = parseLsRemoteTags(git("ls-remote", "--tags", "upstream"));
  const seenPath = NodePath.join(stateDir, "upstream-seen.json");
  const prevSeen = readJson<SeenTags>(seenPath, {});
  const seen = recordSeen(prevSeen, remoteTags, now);
  const seenChanged =
    Object.keys(seen).length !== Object.keys(prevSeen).length ||
    remoteTags.some(({ tag, sha }) => prevSeen[tag]?.sha !== sha);
  if (!dryRun && seenChanged) writeJson(seenPath, seen);

  const mainSha = git("rev-parse", "origin/main");
  const describeBase = () =>
    git(
      "describe",
      "--tags",
      "--abbrev=0",
      "--match",
      "v[0-9]*.[0-9]*.[0-9]*",
      "--exclude",
      "*-preview*",
      mainSha,
    );
  let base: string;
  try {
    base = describeBase();
  } catch {
    git("fetch", "--quiet", "--force", "origin", "--tags");
    base = describeBase();
  }
  const baseSha = git("rev-parse", `${base}^{commit}`);
  const baseCommitTime = Number(git("show", "-s", "--format=%ct", baseSha)) * 1000;

  const readLocalTags = (): Map<string, TagInfo> => {
    const out = git(
      "for-each-ref",
      "refs/tags",
      "--format=%(refname:short) %(*objectname) %(objectname) %(*committerdate:unix) %(committerdate:unix)",
    );
    const map = new Map<string, TagInfo>();
    for (const line of out.split("\n")) {
      if (!line) continue;
      const [tag, peeled, direct, peeledTime, directTime] = line.split(" ");
      if (!tag || !RELEASE_TAG.test(tag)) continue;
      const sha = peeled || direct!;
      const commitTime = Number(peeledTime || directTime || "0") * 1000;
      map.set(tag, { tag, sha, commitTime });
    }
    return map;
  };

  let localTags = readLocalTags();
  const due = now.getTime() - waitDays * DAY_MS;
  const dueMissing = remoteTags.filter(({ tag, sha }) => {
    if (tag === base || sha === baseSha) return false;
    const entry = seen[tag];
    if (entry === undefined || entry.sha !== sha || Date.parse(entry.firstSeen) > due) return false;
    return localTags.get(tag)?.sha !== sha;
  });
  if (dueMissing.length > 0) {
    git(
      "fetch",
      "--quiet",
      "--force",
      "--no-tags",
      "upstream",
      ...dueMissing.map(({ tag }) => `refs/tags/${tag}:refs/tags/${tag}`),
    );
    localTags = readLocalTags();
  }

  const tags = [...localTags.values()].filter((t) => t.commitTime >= baseCommitTime);
  const next = pickBase({
    seen,
    tags,
    base,
    baseSha,
    now,
    waitDays,
    descendsFromBase: (sha) => gitOk("merge-base", "--is-ancestor", base, sha),
  });

  if (dryRun) {
    console.log(
      `base ${base}, ${remoteTags.length} upstream release tags (${dueMissing.length} fetched), next ${next?.tag ?? "none"}`,
    );
  }
  let failed = false;
  const failurePath = NodePath.join(stateDir, "rebase-failure.json");
  const openFailure = readJson<OpenFailure | null>(failurePath, null);
  let escalation: OpenFailure | null = null;
  const rebaseLastPath = NodePath.join(stateDir, "rebase-last-run.json");
  const rebaseLast = readJson<{ readonly lastRun?: string }>(rebaseLastPath, {});
  const lastRebaseMs = rebaseLast.lastRun ? Date.parse(rebaseLast.lastRun) : 0;
  const rebaseDue =
    forceRebase ||
    rebaseHours <= 0 ||
    Number.isNaN(lastRebaseMs) ||
    now.getTime() - lastRebaseMs >= rebaseHours * HOUR_MS;
  if (next === null && openFailure !== null) commits.push(() => NodeFS.rmSync(failurePath));
  if (
    next !== null &&
    rebaseDue &&
    shouldRetryFailure(openFailure, { base, tag: next.tag, mainSha }, now, escalateHours * HOUR_MS)
  ) {
    if (!dryRun) writeJson(rebaseLastPath, { lastRun: now.toISOString() });
    const subjects = (range: string) =>
      git("log", "--format=%s", range).split("\n").filter(Boolean);
    const before = subjects(`${base}..${mainSha}`);
    git("checkout", "--quiet", "-B", "fork-sync", mainSha);
    let rebaseError = "";
    try {
      git("rebase", "--quiet", "--empty=drop", "--onto", next.tag, base, "fork-sync");
    } catch (error) {
      rebaseError = String((error as { stderr?: unknown }).stderr ?? error).trim();
    }
    if (rebaseError !== "") {
      const conflictAt = gitOk("rev-parse", "--verify", "REBASE_HEAD")
        ? git("log", "-1", "--format=%h %s", "REBASE_HEAD")
        : null;
      gitOk("rebase", "--abort");
      const lastLines = rebaseError.split("\n").slice(-3).join(" / ");
      report.push(
        conflictAt === null
          ? `Rebase of main onto ${next.tag} failed without a conflict: ${lastLines}. main stays on ${base}.`
          : `Rebase of main onto ${next.tag} conflicts at ${conflictAt}. main stays on ${base}.`,
      );
      failed = true;
      const step = failureStep(openFailure, { base, tag: next.tag }, now);
      const recorded: OpenFailure = {
        ...step.open,
        lastReported: now.toISOString(),
        mainSha,
      };
      if (!dryRun) writeJson(failurePath, recorded);
      if (step.escalate) escalation = recorded;
    } else {
      if (openFailure !== null) commits.push(() => NodeFS.rmSync(failurePath, { force: true }));
      const after = new Set(subjects(`${next.tag}..fork-sync`));
      const dropped = before.filter((s) => !after.has(s));
      if (!dryRun) {
        git("push", "--quiet", "origin", `refs/tags/${next.tag}`);
        git("push", "--quiet", `--force-with-lease=main:${mainSha}`, "origin", "fork-sync:main");
      }
      report.push(
        `${dryRun ? "Would rebase" : "Rebased"} main from ${base} onto ${next.tag}.` +
          (dropped.length > 0 ? ` Dropped, upstream has them: ${dropped.join("; ")}.` : ""),
      );
    }
  }

  const watchLastPath = NodePath.join(stateDir, "watch-last-run.json");
  const watchLast = readJson<{ readonly lastRun?: string }>(watchLastPath, {});
  const lastWatchMs = watchLast.lastRun ? Date.parse(watchLast.lastRun) : 0;
  const runWatch =
    forceWatch ||
    watchHours <= 0 ||
    Number.isNaN(lastWatchMs) ||
    now.getTime() - lastWatchMs >= watchHours * HOUR_MS;

  if (runWatch) {
    // Overlap watch: new upstream PRs, issues and discussions matching a change's words.
    const watchPathOnMain = "fork/changes.json";
    const changes = git("ls-tree", "--name-only", mainSha, "--", watchPathOnMain)
      ? (
          JSON.parse(git("show", `${mainSha}:${watchPathOnMain}`)) as {
            changes: {
              id: string;
              terms: string[];
              upstream?: string[] | { plan: string; issue: string | null };
            }[];
          }
        ).changes
      : [];
    const linkedChanges = changes.map((change) => ({
      id: change.id,
      upstream: Array.isArray(change.upstream)
        ? change.upstream
        : change.upstream?.issue
          ? [change.upstream.issue]
          : [],
    }));
    const overlapPath = NodePath.join(stateDir, "overlap-reported.json");
    const reported = readJson<Record<string, string[]>>(overlapPath, {});
    // A state written by another search is recorded again without a report.
    const baseline = reported[OVERLAP_SEARCH_KEY]?.[0] !== OVERLAP_SEARCH_VERSION;
    const nextReported: Record<string, string[]> = {
      [OVERLAP_SEARCH_KEY]: [OVERLAP_SEARCH_VERSION],
    };
    const hits = searchUpstream(changes.flatMap((change) => change.terms));
    for (const change of changes) {
      const known = new Set(reported[change.id] ?? []);
      const found: string[] = [];
      for (const term of change.terms) {
        for (const hit of hits.get(term) ?? []) {
          if (known.has(hit.url)) continue;
          known.add(hit.url);
          found.push(`${hit.title} ${hit.url}`);
        }
      }
      nextReported[change.id] = [...known];
      if (!baseline && found.length > 0) {
        const more =
          found.length > OVERLAP_LINES_MAX ? ` | +${found.length - OVERLAP_LINES_MAX} more` : "";
        report.push(
          `Upstream overlap for ${change.id}: ${found.slice(0, OVERLAP_LINES_MAX).join(" | ")}${more}`,
        );
      }
    }
    commits.push(() => writeJson(overlapPath, nextReported));

    // Linked upstream items: an issue closed by a merged PR, or a linked PR merged, means
    // upstream main has the change and our commit should give way to theirs.
    const unreadablePath = NodePath.join(stateDir, "upstream-unreadable.json");
    const unreadable = new UnreadableRuns(readJson<Record<string, number>>(unreadablePath, {}));
    const statesPath = NodePath.join(stateDir, "upstream-states.json");
    const states = readJson<Record<string, string>>(statesPath, {});
    for (const change of linkedChanges) {
      for (const url of change.upstream) {
        const state = upstreamState(url);
        if (unreadable.note(`state ${url}`, state === null)) {
          report.push(
            `Could not read upstream ${url} for ${change.id} on ${UNREADABLE_AFTER} runs.`,
          );
        }
        if (state === null) continue;
        if (states[url] === state) continue;
        if (states[url] !== undefined || state !== "open") {
          report.push(`Upstream ${state} for ${change.id}: ${url}`);
        }
        states[url] = state;
      }
    }
    commits.push(() => writeJson(statesPath, states));

    // Replies and labels on every linked item: a maintainer asking for information, declining,
    // or proposing another fix is reported once, whoever else already saw it.
    const owners = new Map<string, string[]>();
    for (const change of linkedChanges) {
      for (const url of change.upstream) owners.set(url, [...(owners.get(url) ?? []), change.id]);
    }
    const watchPath = NodePath.join(stateDir, "upstream-watch.json");
    const markers = readJson<Record<string, WatchMarker>>(watchPath, {});
    const snapshots = fetchWatchSnapshots([...owners.keys()]);
    for (const [url, ids] of owners) {
      const snapshot = snapshots.get(url);
      if (unreadable.note(`replies ${url}`, snapshot === undefined)) {
        report.push(
          `Could not read replies on upstream ${url} for ${ids.join(", ")} on ${UNREADABLE_AFTER} runs.`,
        );
      }
      if (snapshot === undefined) continue;
      const diff = diffWatch(markers[url], snapshot, SELF_LOGIN, url);
      markers[url] = diff.marker;
      for (const line of diff.lines) report.push(`Upstream ${ids.join(", ")}: ${line}`);
    }
    commits.push(() => writeJson(watchPath, markers));
    commits.push(() => writeJson(unreadablePath, unreadable.counts));
    commits.push(() => writeJson(watchLastPath, { lastRun: now.toISOString() }));
  }

  if (report.length > 0) {
    const logPath = NodePath.join(stateDir, "upstream-report.log");
    const shown = report.slice(0, REPORT_LINES_MAX);
    const hidden = report.length - shown.length;
    const project = process.env.FORK_ESCALATE_PROJECT?.trim();
    const prefix =
      escalation && !project
        ? `fork sync, failing since ${escalation.firstReported}: `
        : "fork sync: ";
    const message = `${prefix}${shown.join("\n")}${hidden > 0 ? `\n+${hidden} more, see ${logPath}` : ""}`;
    if (dryRun) console.log(message);
    else {
      NodeFS.appendFileSync(logPath, `${now.toISOString()}\n${report.join("\n")}\n`);
      if (escalation && project) {
        const brief =
          `The fork sync has failed since ${escalation.firstReported}. Its latest target is ${escalation.tag}. ` +
          `Rebase main onto ${escalation.tag} as fork/README.md describes: resolve every conflict ` +
          `keeping both sides' intent, prove every fork commit is on the result or covered upstream, ` +
          `run check:changed, then push with --force-with-lease against the main you read.\n${message}`;
        // A project with no default model rejects thread start without an explicit selection.
        const provider = process.env.FORK_ESCALATE_PROVIDER?.trim();
        const model = process.env.FORK_ESCALATE_MODEL?.trim();
        const option = process.env.FORK_ESCALATE_OPTION?.trim();
        const startArgs = [
          "thread",
          "start",
          project,
          "-",
          "--title",
          `Fork sync onto ${escalation.tag}`,
          ...(provider && model ? ["--provider", provider, "--model", model] : []),
          ...(provider && model && option ? ["--option", option] : []),
        ];
        if (escalation.escalatedThread === null) {
          try {
            const thread = NodeChildProcess.execFileSync("t3", startArgs, {
              input: brief,
              encoding: "utf8",
            }).trim();
            if (!thread) throw new Error("The fork sync escalation returned no thread ID.");
            writeJson(failurePath, { ...escalation, escalatedThread: thread });
          } catch (error) {
            console.error(
              `fork sync escalation thread could not be started: ${error instanceof Error ? error.message : String(error)}`,
            );
            NodeChildProcess.execFileSync("t3", ["thread", "send", owner, "-"], { input: brief });
          }
        } else {
          NodeChildProcess.execFileSync("t3", ["thread", "send", escalation.escalatedThread, "-"], {
            input: brief,
          });
        }
      } else if (shouldSendReport(report, escalation !== null)) {
        NodeChildProcess.execFileSync("t3", ["thread", "send", owner, "-"], { input: message });
      }
    }
  }
  if (!dryRun) for (const commit of commits) commit();
  if (failed) process.exitCode = 1;
}

if (
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodeURL.fileURLToPath(import.meta.url)
) {
  main();
}
