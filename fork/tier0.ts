// Tier 0 strictly mechanical, lossless 3-way conflict resolver for git merges and rebases.
// Usage: node fork/tier0.ts [--repo <dir>] [--dry-run] [--json]
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

export interface MergeJsonDictOptions {
  readonly allowMaxNumbers?: boolean;
  readonly preferTheirsOnConflict?: boolean;
  readonly sortKeys?: boolean;
  readonly workingText?: string;
}

export type MergeResult<T> =
  | { readonly ok: true; readonly value: T; readonly text: string }
  | { readonly ok: false; readonly reason: string };

export interface ResolvedFile {
  readonly path: string;
  readonly strategy: string;
}

export interface RemainingFile {
  readonly path: string;
  readonly reason: string;
}

export interface Tier0Summary {
  readonly dryRun: boolean;
  readonly resolved: ReadonlyArray<string>;
  readonly remaining: ReadonlyArray<string>;
  readonly details: {
    readonly resolved: ReadonlyArray<ResolvedFile>;
    readonly remaining: ReadonlyArray<RemainingFile>;
  };
}

const I18N_CATALOG_PATTERN = /^apps\/[^/]+\/(?:src\/)?i18n\/(?:translations\/)?[^/]+\.json$/;
const ZDIFF3_HUNK_PATTERN =
  /^<<<<<<< [^\n]*\n(.*?)^\|\|\|\|\|\|\| [^\n]*\n(.*?)^=======\n(.*?)^>>>>>>> [^\n]*\n/gms;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Returns true if a valid JSON string contains duplicate keys within the same object.
 * JSON.parse silently keeps the last key, so this scanner checks raw syntax before accepting it.
 */
export function hasDuplicateJsonKeys(text: string): boolean {
  const stack: Array<{
    readonly kind: "object" | "array";
    keys?: Set<string>;
    expectKey: boolean;
  }> = [];
  let i = 0;
  const len = text.length;

  const skipWhitespace = () => {
    while (i < len) {
      const ch = text.charCodeAt(i);
      if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) i += 1;
      else break;
    }
  };

  const readString = (): string => {
    const start = i;
    i += 1; // opening quote
    while (i < len) {
      const ch = text[i];
      if (ch === "\\") {
        i += 2;
      } else if (ch === '"') {
        i += 1;
        return JSON.parse(text.slice(start, i)) as string;
      } else {
        i += 1;
      }
    }
    throw new SyntaxError("unterminated string");
  };

  while (i < len) {
    skipWhitespace();
    if (i >= len) break;
    const ch = text[i]!;
    const top = stack[stack.length - 1];

    if (ch === "{") {
      if (top?.kind === "object") top.expectKey = false;
      stack.push({ kind: "object", keys: new Set(), expectKey: true });
      i += 1;
    } else if (ch === "[") {
      if (top?.kind === "object") top.expectKey = false;
      stack.push({ kind: "array", expectKey: false });
      i += 1;
    } else if (ch === "}" || ch === "]") {
      stack.pop();
      i += 1;
    } else if (ch === ":") {
      if (top?.kind === "object") top.expectKey = false;
      i += 1;
    } else if (ch === ",") {
      if (top?.kind === "object") top.expectKey = true;
      i += 1;
    } else if (ch === '"') {
      const str = readString();
      if (top?.kind === "object" && top.expectKey) {
        if (top.keys!.has(str)) return true;
        top.keys!.add(str);
        top.expectKey = false;
      }
    } else {
      if (top?.kind === "object") top.expectKey = false;
      i += 1;
    }
  }
  return false;
}

function parseJsonStrict(
  text: string,
): { ok: true; value: unknown } | { ok: false; reason: string } {
  try {
    const value: unknown = JSON.parse(text);
    if (hasDuplicateJsonKeys(text)) {
      return { ok: false, reason: "duplicate key" };
    }
    return { ok: true, value };
  } catch {
    return { ok: false, reason: "invalid json" };
  }
}

function sortObjectKeys(obj: Record<string, unknown>): Record<string, unknown> {
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    sorted[key] = obj[key];
  }
  return sorted;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * Lossless 3-way merge of top-level JSON objects.
 * Returns { ok: false } when any key has a true conflict unless an option resolves it.
 */
export function mergeJsonDict(
  baseText: string,
  oursText: string,
  theirsText: string,
  options: MergeJsonDictOptions = {},
): MergeResult<Record<string, unknown>> {
  const baseParsed = parseJsonStrict(baseText);
  const oursParsed = parseJsonStrict(oursText);
  const theirsParsed = parseJsonStrict(theirsText);
  if (!baseParsed.ok || !oursParsed.ok || !theirsParsed.ok) {
    const reason = !baseParsed.ok
      ? `base: ${baseParsed.reason}`
      : !oursParsed.ok
        ? `ours: ${oursParsed.reason}`
        : `theirs: ${theirsParsed.reason}`;
    return { ok: false, reason };
  }
  if (
    !isPlainObject(baseParsed.value) ||
    !isPlainObject(oursParsed.value) ||
    !isPlainObject(theirsParsed.value)
  ) {
    return { ok: false, reason: "expected JSON objects" };
  }

  const base = baseParsed.value;
  const ours = oursParsed.value;
  const theirs = theirsParsed.value;
  const allowMaxNumbers = options.allowMaxNumbers ?? false;
  const preferTheirsOnConflict = options.preferTheirsOnConflict ?? false;
  const sortKeys = options.sortKeys ?? false;

  // Fast path: preserve exact formatting when all zdiff3 hunks have empty base and no key collides.
  if (!sortKeys && options.workingText !== undefined) {
    ZDIFF3_HUNK_PATTERN.lastIndex = 0;
    const matches = [...options.workingText.matchAll(ZDIFF3_HUNK_PATTERN)];
    if (matches.length > 0 && matches.every((m) => m[2] === "")) {
      ZDIFF3_HUNK_PATTERN.lastIndex = 0;
      const candidate = options.workingText.replace(
        ZDIFF3_HUNK_PATTERN,
        (_full, oursPart: string, _basePart: string, theirsPart: string) => oursPart + theirsPart,
      );
      if (!candidate.includes("<<<<<<< ")) {
        const parsed = parseJsonStrict(candidate);
        if (parsed.ok && isPlainObject(parsed.value)) {
          return { ok: true, value: parsed.value, text: candidate };
        }
      }
    }
  }

  const merged: Record<string, unknown> = { ...ours };
  const allKeys = new Set([...Object.keys(base), ...Object.keys(ours), ...Object.keys(theirs)]);

  for (const key of allKeys) {
    const inBase = Object.hasOwn(base, key);
    const inOurs = Object.hasOwn(ours, key);
    const inTheirs = Object.hasOwn(theirs, key);
    const bv = base[key];
    const ov = ours[key];
    const tv = theirs[key];

    if (inBase) {
      if (!inTheirs) {
        if (inOurs && NodeUtil.isDeepStrictEqual(ov, bv)) {
          delete merged[key];
        } else if (inOurs && !NodeUtil.isDeepStrictEqual(ov, bv)) {
          return { ok: false, reason: `delete-vs-modified on "${key}"` };
        }
      } else if (!NodeUtil.isDeepStrictEqual(tv, bv)) {
        if (!inOurs) {
          return { ok: false, reason: `delete-vs-modified on "${key}"` };
        }
        if (NodeUtil.isDeepStrictEqual(ov, bv) || NodeUtil.isDeepStrictEqual(ov, tv)) {
          merged[key] = tv;
        } else if (allowMaxNumbers && isFiniteNumber(ov) && isFiniteNumber(tv)) {
          merged[key] = Math.max(ov, tv);
        } else if (preferTheirsOnConflict) {
          merged[key] = tv;
        } else {
          return { ok: false, reason: `conflicting edit on "${key}"` };
        }
      }
    } else if (inTheirs) {
      if (!inOurs) {
        merged[key] = tv;
      } else if (!NodeUtil.isDeepStrictEqual(ov, tv)) {
        if (allowMaxNumbers && isFiniteNumber(ov) && isFiniteNumber(tv)) {
          merged[key] = Math.max(ov, tv);
        } else if (preferTheirsOnConflict) {
          merged[key] = tv;
        } else {
          return { ok: false, reason: `conflicting addition on "${key}"` };
        }
      }
    }
  }

  const output = sortKeys ? sortObjectKeys(merged) : merged;
  return { ok: true, value: output, text: `${JSON.stringify(output, null, 2)}\n` };
}

/** 3-way merge of a JSON array of unique strings, preserving sorted code-unit order. */
export function mergeJsonListSet(
  baseText: string,
  oursText: string,
  theirsText: string,
): MergeResult<string[]> {
  let base: unknown;
  let ours: unknown;
  let theirs: unknown;
  try {
    base = JSON.parse(baseText);
    ours = JSON.parse(oursText);
    theirs = JSON.parse(theirsText);
  } catch {
    return { ok: false, reason: "invalid json" };
  }
  if (!Array.isArray(base) || !Array.isArray(ours) || !Array.isArray(theirs)) {
    return { ok: false, reason: "expected JSON arrays" };
  }
  const all = [...base, ...ours, ...theirs];
  if (!all.every((item): item is string => typeof item === "string")) {
    return { ok: false, reason: "expected string array elements" };
  }
  const sb = new Set(base);
  const st = new Set(theirs);
  const merged = new Set(ours);
  for (const item of st) {
    if (!sb.has(item)) merged.add(item);
  }
  for (const item of sb) {
    if (!st.has(item)) merged.delete(item);
  }
  const sorted = [...merged].sort();
  return { ok: true, value: sorted, text: `${JSON.stringify(sorted, null, 2)}\n` };
}

export function isI18nCatalog(filePath: string): boolean {
  return (
    (filePath.includes("/i18n/translations/") && filePath.endsWith(".json")) ||
    I18N_CATALOG_PATTERN.test(filePath)
  );
}

function gitShowStage(repo: string, stage: 1 | 2 | 3, filePath: string): Buffer | null {
  const res = NodeChildProcess.spawnSync("git", ["show", `:${stage}:${filePath}`], {
    cwd: repo,
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.status !== 0) return null;
  return res.stdout;
}

function tryResolveFile(
  repo: string,
  filePath: string,
  dryRun: boolean,
):
  | { readonly ok: true; readonly strategy: string }
  | { readonly ok: false; readonly reason: string } {
  const fullPath = NodePath.join(repo, filePath);

  const runJsonDict = (strategy: string, options: MergeJsonDictOptions) => {
    const baseB = gitShowStage(repo, 1, filePath);
    const oursB = gitShowStage(repo, 2, filePath);
    const theirsB = gitShowStage(repo, 3, filePath);
    if (baseB === null || oursB === null || theirsB === null) {
      return { ok: false as const, reason: "missing merge stage" };
    }
    const workingText = NodeFS.existsSync(fullPath)
      ? NodeFS.readFileSync(fullPath, "utf8")
      : undefined;
    const merged = mergeJsonDict(
      baseB.toString("utf8"),
      oursB.toString("utf8"),
      theirsB.toString("utf8"),
      { ...options, workingText },
    );
    if (!merged.ok) return merged;
    if (!dryRun) NodeFS.writeFileSync(fullPath, merged.text, "utf8");
    return { ok: true as const, strategy };
  };

  if (isI18nCatalog(filePath)) {
    return runJsonDict("json-dict-sorted", { sortKeys: true });
  }
  if (filePath === "apps/server/src/provider/agentContextBudget.json") {
    return runJsonDict("json-dict-max-numbers", { allowMaxNumbers: true });
  }
  if (filePath === "apps/server/src/testUtils/shardWeights.json") {
    return runJsonDict("json-dict-prefer-theirs", { preferTheirsOnConflict: true });
  }
  if (filePath === "oxlint-plugin-t3code/legacy-mock-soup-allowlist.json") {
    const baseB = gitShowStage(repo, 1, filePath);
    const oursB = gitShowStage(repo, 2, filePath);
    const theirsB = gitShowStage(repo, 3, filePath);
    if (baseB === null || oursB === null || theirsB === null) {
      return { ok: false, reason: "missing merge stage" };
    }
    const merged = mergeJsonListSet(
      baseB.toString("utf8"),
      oursB.toString("utf8"),
      theirsB.toString("utf8"),
    );
    if (!merged.ok) return merged;
    if (!dryRun) NodeFS.writeFileSync(fullPath, merged.text, "utf8");
    return { ok: true, strategy: "json-list-set" };
  }
  if (filePath === "pnpm-lock.yaml") {
    const oursB = gitShowStage(repo, 2, filePath);
    if (oursB === null) return { ok: false, reason: "missing ours stage" };
    if (!dryRun) {
      NodeChildProcess.execFileSync("git", ["checkout", "--ours", "--", filePath], {
        cwd: repo,
        stdio: ["ignore", "pipe", "pipe"],
      });
    }
    return { ok: true, strategy: "ours-lockfile" };
  }
  if (filePath.startsWith("apps/mobile-nitro/src/ui/icons/") && filePath.endsWith(".svg")) {
    const oursB = gitShowStage(repo, 2, filePath);
    const theirsB = gitShowStage(repo, 3, filePath);
    if (oursB === null || theirsB === null || !oursB.equals(theirsB)) {
      return { ok: false, reason: "svg contents differ" };
    }
    if (!dryRun) NodeFS.writeFileSync(fullPath, oursB);
    return { ok: true, strategy: "identical-svg" };
  }

  return { ok: false, reason: "not eligible for tier 0" };
}

export function runTier0(options: {
  readonly repo: string;
  readonly dryRun: boolean;
}): Tier0Summary {
  const out = NodeChildProcess.execFileSync("git", ["diff", "--name-only", "--diff-filter=U"], {
    cwd: options.repo,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const unmerged = out
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const resolvedDetails: ResolvedFile[] = [];
  const remainingDetails: RemainingFile[] = [];

  for (const filePath of unmerged) {
    const result = tryResolveFile(options.repo, filePath, options.dryRun);
    if (result.ok) {
      resolvedDetails.push({ path: filePath, strategy: result.strategy });
    } else {
      remainingDetails.push({ path: filePath, reason: result.reason });
    }
  }

  const resolved = resolvedDetails.map((item) => item.path);
  const remaining = remainingDetails.map((item) => item.path);

  if (!options.dryRun && resolved.length > 0) {
    NodeChildProcess.execFileSync("git", ["add", "--", ...resolved], {
      cwd: options.repo,
      stdio: ["ignore", "pipe", "pipe"],
    });
  }

  return {
    dryRun: options.dryRun,
    resolved,
    remaining,
    details: {
      resolved: resolvedDetails,
      remaining: remainingDetails,
    },
  };
}

function parseArgs(argv: ReadonlyArray<string>): {
  readonly repo: string;
  readonly dryRun: boolean;
  readonly json: boolean;
} {
  let repo = process.cwd();
  let dryRun = false;
  let json = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--repo") {
      const next = argv[i + 1];
      if (!next) throw new Error("--repo requires a directory");
      repo = NodePath.resolve(next);
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      console.log("Usage: node fork/tier0.ts [--repo <dir>] [--dry-run] [--json]");
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { repo, dryRun, json };
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const summary = runTier0({ repo: args.repo, dryRun: args.dryRun });

  if (args.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else if (summary.resolved.length === 0 && summary.remaining.length === 0) {
    console.log("No unmerged files.");
  } else {
    const verb = summary.dryRun ? "Would resolve" : "Resolved";
    console.log(`${verb} ${summary.resolved.length} file(s):`);
    for (const item of summary.details.resolved) {
      console.log(`  + ${item.path} (${item.strategy})`);
    }
    console.log(`Remaining ${summary.remaining.length} file(s):`);
    for (const item of summary.details.remaining) {
      console.log(`  - ${item.path} (${item.reason})`);
    }
  }

  if (summary.remaining.length > 0) {
    process.exitCode = 1;
  }
}

if (
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodeURL.fileURLToPath(import.meta.url)
) {
  main();
}
