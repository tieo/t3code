// Pre-merge overlap scan comparing incoming upstream commits against fork/changes.json.
// Usage: node fork/overlap.ts <base> <target> [--repo <dir>] [--json]
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { parseUpstreamUrl } from "./sync.ts";

export interface ForkChangeEntry {
  readonly id: string;
  readonly summary: string;
  readonly terms: ReadonlyArray<string>;
  readonly upstream?:
    | ReadonlyArray<string>
    | { readonly plan?: string; readonly issue?: string | null };
}

export interface IncomingCommit {
  readonly sha: string;
  readonly shortSha: string;
  readonly subject: string;
  readonly body: string;
  readonly isRevert: boolean;
  readonly isRelevantType: boolean;
  readonly prNumbers: ReadonlyArray<number>;
}

export interface CommitOverlap {
  readonly sha: string;
  readonly shortSha: string;
  readonly subject: string;
  readonly isRevert: boolean;
  readonly score: number;
  readonly prMatches: ReadonlyArray<number>;
  readonly matchedPhrases: ReadonlyArray<string>;
  readonly matchedTerms: ReadonlyArray<string>;
}

export interface EntryOverlap {
  readonly id: string;
  readonly summary: string;
  readonly hasPrMatch: boolean;
  readonly maxScore: number;
  readonly matches: ReadonlyArray<CommitOverlap>;
}

export interface OverlapReport {
  readonly base: string;
  readonly target: string;
  readonly commitCount: number;
  readonly overlaps: ReadonlyArray<EntryOverlap>;
}

const RELEVANT_COMMIT_PATTERN =
  /^(?:revert(?::|\s+")|(?:feat|fix|refactor|perf)(?:\([^)]+\))?!?:\s*)/i;
const REVERT_COMMIT_PATTERN = /^revert(?::|\s+")/i;
const SUBJECT_PR_PATTERN = /#(\d+)\b/g;
const BODY_CLOSES_PR_PATTERN = /\b(?:closes|fixes|resolves)\s+#(\d+)\b/gi;

const MIN_KEYWORD_SCORE = 16;

const STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "that",
  "this",
  "into",
  "onto",
  "when",
  "only",
  "not",
  "are",
  "was",
  "were",
  "has",
  "have",
  "had",
  "been",
  "will",
  "can",
  "all",
  "any",
  "its",
  "via",
  "per",
  "after",
  "before",
  "still",
  "more",
  "instead",
  "without",
  "since",
  "same",
  "both",
  "each",
  "once",
  "also",
  "than",
  "then",
  "just",
  "over",
  "under",
  "out",
  "off",
  "use",
  "uses",
  "used",
  "using",
  "add",
  "adds",
  "added",
  "fix",
  "fixes",
  "fixed",
  "feat",
  "refactor",
  "perf",
  "revert",
  "chore",
  "docs",
  "style",
  "build",
  "update",
  "updates",
  "updated",
  "remove",
  "removes",
  "removed",
  "change",
  "changes",
  "changed",
  "support",
  "allow",
  "allows",
  "make",
  "makes",
  "keep",
  "keeps",
  "show",
  "shows",
  "list",
  "read",
  "reads",
  "run",
  "runs",
  "set",
  "get",
  "new",
  "old",
  "own",
  "one",
  "two",
  "non",
  "but",
  "they",
  "them",
  "their",
  "your",
  "our",
  "ours",
  "theirs",
  "first",
  "last",
  "next",
  "back",
  "top",
  "end",
  "way",
  "now",
  "here",
  "there",
  "where",
  "what",
  "why",
  "how",
  "who",
  "does",
  "did",
  "should",
  "would",
  "could",
  "never",
  "always",
  "every",
  "other",
  "such",
  "like",
  "even",
  "too",
  "very",
  "much",
  "most",
  "some",
  "many",
  "few",
  "true",
  "false",
  "null",
  "none",
  "plus",
  "longer",
  "whether",
  "already",
  "while",
]);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeWhitespace(value: string): string {
  return value.toLowerCase().replace(/\s+/g, " ").trim();
}

export function tokenize(value: string, minLength = 3): string[] {
  const tokens = new Set<string>();
  const normalized = value.toLowerCase();
  for (const part of normalized.split(/[^a-z0-9_]+/)) {
    if (part.length >= minLength && !STOP_WORDS.has(part) && !/^\d+$/.test(part)) {
      tokens.add(part);
    }
    if (part.includes("_")) {
      for (const sub of part.split("_")) {
        if (sub.length >= minLength && !STOP_WORDS.has(sub) && !/^\d+$/.test(sub)) {
          tokens.add(sub);
        }
      }
    }
  }
  return [...tokens];
}

function hasWholePhrase(haystackLower: string, phraseLower: string): boolean {
  const escaped = escapeRegExp(phraseLower);
  const pattern = new RegExp(`(?<![a-z0-9_])${escaped}(?![a-z0-9_])`, "i");
  return pattern.test(haystackLower);
}

export function extractPrNumbers(subject: string, body: string): number[] {
  const numbers = new Set<number>();
  for (const match of subject.matchAll(SUBJECT_PR_PATTERN)) {
    numbers.add(Number(match[1]));
  }
  for (const match of body.matchAll(BODY_CLOSES_PR_PATTERN)) {
    numbers.add(Number(match[1]));
  }
  return [...numbers].sort((a, b) => a - b);
}

export function parseGitLog(output: string): IncomingCommit[] {
  const commits: IncomingCommit[] = [];
  for (const rawRecord of output.split("\x1e")) {
    const record = rawRecord.replace(/^\n+/, "");
    if (record.trim().length === 0) continue;
    const fields = record.split("\x1f");
    if (fields.length < 3) continue;
    const sha = fields[0]!.trim();
    const shortSha = fields[1]!.trim();
    const subject = fields[2]!.trim();
    const body = (fields[3] ?? "").trim();
    commits.push({
      sha,
      shortSha,
      subject,
      body,
      isRevert: REVERT_COMMIT_PATTERN.test(subject),
      isRelevantType: RELEVANT_COMMIT_PATTERN.test(subject),
      prNumbers: extractPrNumbers(subject, body),
    });
  }
  return commits;
}

function entryUpstreamNumbers(entry: ForkChangeEntry): Set<number> {
  const upstream = entry.upstream;
  const urls = Array.isArray(upstream)
    ? upstream
    : upstream && "issue" in upstream && upstream.issue
      ? [upstream.issue]
      : [];
  const numbers = new Set<number>();
  for (const url of urls) {
    const parsed = parseUpstreamUrl(url);
    if (parsed !== null) numbers.add(parsed.number);
  }
  return numbers;
}

/** Matches incoming commits against fork change entries, scoring exact PR hits above term hits. */
export function scanOverlaps(
  commits: ReadonlyArray<IncomingCommit>,
  entries: ReadonlyArray<ForkChangeEntry>,
): EntryOverlap[] {
  const results: EntryOverlap[] = [];

  for (const entry of entries) {
    const upstreamNumbers = entryUpstreamNumbers(entry);
    const phrases = entry.terms.map(normalizeWhitespace).filter((p) => p.length > 0);
    const primaryTokens = new Set<string>([
      ...tokenize(entry.id, 3),
      ...entry.terms.flatMap((term) => tokenize(term, 3)),
    ]);
    const summaryTokens = new Set<string>(
      tokenize(entry.summary, 4).filter((token) => !primaryTokens.has(token)),
    );

    const matches: CommitOverlap[] = [];

    for (const commit of commits) {
      const prMatches = commit.prNumbers.filter((num) => upstreamNumbers.has(num));
      let score = prMatches.length * 100;
      const matchedPhrases: string[] = [];
      const matchedTerms: string[] = [];

      if (commit.isRelevantType) {
        const subjectLower = normalizeWhitespace(commit.subject);
        const subjectTokens = new Set(tokenize(commit.subject, 3));

        for (const phrase of phrases) {
          const isMultiWord = phrase.includes(" ");
          const isStrongSingle = !isMultiWord && phrase.length >= 5 && !STOP_WORDS.has(phrase);
          if ((isMultiWord || isStrongSingle) && hasWholePhrase(subjectLower, phrase)) {
            matchedPhrases.push(phrase);
            score += isMultiWord ? 40 : 30;
          }
        }

        const matchedPrimary: string[] = [];
        for (const token of primaryTokens) {
          if (subjectTokens.has(token)) matchedPrimary.push(token);
        }
        const matchedSummary: string[] = [];
        for (const token of summaryTokens) {
          if (subjectTokens.has(token)) matchedSummary.push(token);
        }

        score += matchedPrimary.length * 8 + matchedSummary.length * 4;
        matchedTerms.push(...matchedPrimary.sort(), ...matchedSummary.sort());
      }

      if (prMatches.length > 0 || score >= MIN_KEYWORD_SCORE) {
        matches.push({
          sha: commit.sha,
          shortSha: commit.shortSha,
          subject: commit.subject,
          isRevert: commit.isRevert,
          score,
          prMatches,
          matchedPhrases,
          matchedTerms,
        });
      }
    }

    if (matches.length > 0) {
      matches.sort((a, b) => {
        const aPr = a.prMatches.length > 0 ? 1 : 0;
        const bPr = b.prMatches.length > 0 ? 1 : 0;
        if (aPr !== bPr) return bPr - aPr;
        return b.score - a.score;
      });
      const hasPrMatch = matches.some((m) => m.prMatches.length > 0);
      const maxScore = matches[0]!.score;
      results.push({
        id: entry.id,
        summary: entry.summary,
        hasPrMatch,
        maxScore,
        matches,
      });
    }
  }

  results.sort((a, b) => {
    if (a.hasPrMatch !== b.hasPrMatch) return a.hasPrMatch ? -1 : 1;
    if (a.maxScore !== b.maxScore) return b.maxScore - a.maxScore;
    return a.id.localeCompare(b.id);
  });

  return results;
}

export function runOverlapScan(options: {
  readonly repo: string;
  readonly base: string;
  readonly target: string;
}): OverlapReport {
  const changesPath = NodePath.join(options.repo, "fork", "changes.json");
  const parsed = JSON.parse(NodeFS.readFileSync(changesPath, "utf8")) as {
    readonly changes: ReadonlyArray<ForkChangeEntry>;
  };
  const logOutput = NodeChildProcess.execFileSync(
    "git",
    ["log", "--format=%H%x1f%h%x1f%s%x1f%b%x1e", `${options.base}..${options.target}`],
    {
      cwd: options.repo,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  const commits = parseGitLog(logOutput);
  const overlaps = scanOverlaps(commits, parsed.changes);
  return {
    base: options.base,
    target: options.target,
    commitCount: commits.length,
    overlaps,
  };
}

export function formatOverlapReport(report: OverlapReport): string {
  const lines: string[] = [];
  if (report.overlaps.length === 0) {
    lines.push(
      `No overlaps found across ${report.commitCount} commit(s) in ${report.base}..${report.target}.`,
    );
    return lines.join("\n");
  }
  lines.push(
    `Found ${report.overlaps.length} potentially overlapping fork change(s) across ${report.commitCount} commit(s) in ${report.base}..${report.target}:`,
  );
  for (const entry of report.overlaps) {
    lines.push("");
    lines.push(`${entry.id} (max score ${entry.maxScore}${entry.hasPrMatch ? ", PR match" : ""})`);
    for (const match of entry.matches) {
      const tags: string[] = [];
      for (const num of match.prMatches) tags.push(`PR #${num}`);
      if (match.isRevert) tags.push("REVERT");
      if (match.matchedPhrases.length > 0) {
        tags.push(`phrases: ${match.matchedPhrases.join(", ")}`);
      }
      if (match.matchedTerms.length > 0) {
        tags.push(`terms: ${match.matchedTerms.slice(0, 6).join(", ")}`);
      }
      lines.push(`  [${match.score}] ${match.shortSha} ${match.subject}`);
      lines.push(`    -> ${tags.join(" | ")}`);
    }
  }
  return lines.join("\n");
}

function parseArgs(argv: ReadonlyArray<string>): {
  readonly base: string;
  readonly target: string;
  readonly repo: string;
  readonly json: boolean;
} {
  let repo = process.cwd();
  let json = false;
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--json") {
      json = true;
    } else if (arg === "--repo") {
      const next = argv[i + 1];
      if (!next) throw new Error("--repo requires a directory");
      repo = NodePath.resolve(next);
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      console.log("Usage: node fork/overlap.ts <base> <target> [--repo <dir>] [--json]");
      process.exit(0);
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown argument: ${arg}`);
    } else {
      positional.push(arg);
    }
  }

  if (positional.length !== 2) {
    throw new Error("Usage: node fork/overlap.ts <base> <target> [--repo <dir>] [--json]");
  }

  return { base: positional[0]!, target: positional[1]!, repo, json };
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const report = runOverlapScan({ repo: args.repo, base: args.base, target: args.target });
  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatOverlapReport(report));
  }
}

if (
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodeURL.fileURLToPath(import.meta.url)
) {
  main();
}
