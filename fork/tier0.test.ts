import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";

import { hasDuplicateJsonKeys, isI18nCatalog, mergeJsonDict, mergeJsonListSet } from "./tier0.ts";

const TIER0_SCRIPT = NodeURL.fileURLToPath(new URL("./tier0.ts", import.meta.url));

NodeTest.test("mergeJsonDict merges disjoint key additions", () => {
  const base = JSON.stringify({ a: "1" });
  const ours = JSON.stringify({ a: "1", b: "2" });
  const theirs = JSON.stringify({ a: "1", c: "3" });
  const result = mergeJsonDict(base, ours, theirs, { sortKeys: true });
  NodeAssert.equal(result.ok, true);
  if (result.ok) {
    NodeAssert.deepEqual(result.value, { a: "1", b: "2", c: "3" });
    NodeAssert.equal(result.text, '{\n  "a": "1",\n  "b": "2",\n  "c": "3"\n}\n');
  }
});

NodeTest.test(
  "mergeJsonDict accepts identical edits on both sides including nested objects",
  () => {
    const base = JSON.stringify({ a: { count: 1 } });
    const ours = JSON.stringify({ a: { count: 2 } });
    const theirs = JSON.stringify({ a: { count: 2 } });
    const result = mergeJsonDict(base, ours, theirs);
    NodeAssert.equal(result.ok, true);
    if (result.ok) {
      NodeAssert.deepEqual(result.value, { a: { count: 2 } });
    }
  },
);

NodeTest.test("mergeJsonDict handles delete-vs-unchanged on either side", () => {
  const base = JSON.stringify({ keep: "x", dropTheirs: "1", dropOurs: "2" });
  const ours = JSON.stringify({ keep: "x", dropTheirs: "1" });
  const theirs = JSON.stringify({ keep: "x", dropOurs: "2" });
  const result = mergeJsonDict(base, ours, theirs);
  NodeAssert.equal(result.ok, true);
  if (result.ok) {
    NodeAssert.deepEqual(result.value, { keep: "x" });
  }
});

NodeTest.test("mergeJsonDict refuses delete-vs-modified in both directions", () => {
  const base = JSON.stringify({ a: "1" });
  const theirsDeleted = mergeJsonDict(base, JSON.stringify({ a: "edited" }), JSON.stringify({}));
  NodeAssert.equal(theirsDeleted.ok, false);

  const oursDeleted = mergeJsonDict(base, JSON.stringify({}), JSON.stringify({ a: "edited" }));
  NodeAssert.equal(oursDeleted.ok, false);
});

NodeTest.test("mergeJsonDict rejects duplicate keys in stages and zdiff3 candidate", () => {
  NodeAssert.equal(hasDuplicateJsonKeys('{"a": 1, "a": 2}'), true);
  NodeAssert.equal(hasDuplicateJsonKeys('{"a": {"b": 1}, "b": 2}'), false);
  NodeAssert.equal(hasDuplicateJsonKeys('{"a": "x\\"a\\"", "b": 2}'), false);

  const dupStage = mergeJsonDict('{"a": "1"}', '{"a": "1", "a": "2"}', '{"a": "1"}');
  NodeAssert.equal(dupStage.ok, false);

  const workingText = [
    "{",
    "<<<<<<< HEAD",
    '  "dup": "ours"',
    "||||||| base",
    "=======",
    '  "dup": "theirs"',
    ">>>>>>> branch",
    "}",
  ].join("\n");
  const dupConflict = mergeJsonDict("{}", '{"dup": "ours"}', '{"dup": "theirs"}', { workingText });
  NodeAssert.equal(dupConflict.ok, false);
});

NodeTest.test("mergeJsonDict resolves conflicting numbers when allowMaxNumbers is true", () => {
  const base = JSON.stringify({ budget: 100 });
  const ours = JSON.stringify({ budget: 250 });
  const theirs = JSON.stringify({ budget: 180 });
  NodeAssert.equal(mergeJsonDict(base, ours, theirs).ok, false);

  const result = mergeJsonDict(base, ours, theirs, { allowMaxNumbers: true });
  NodeAssert.equal(result.ok, true);
  if (result.ok) {
    NodeAssert.deepEqual(result.value, { budget: 250 });
  }

  const boolConflict = mergeJsonDict(
    JSON.stringify({ flag: false }),
    JSON.stringify({ flag: true }),
    JSON.stringify({ flag: 2 }),
    { allowMaxNumbers: true },
  );
  NodeAssert.equal(boolConflict.ok, false);
});

NodeTest.test(
  "mergeJsonDict resolves conflicting values when preferTheirsOnConflict is true",
  () => {
    const base = JSON.stringify({ shard: 1.0 });
    const ours = JSON.stringify({ shard: 2.5 });
    const theirs = JSON.stringify({ shard: 1.8 });
    const result = mergeJsonDict(base, ours, theirs, { preferTheirsOnConflict: true });
    NodeAssert.equal(result.ok, true);
    if (result.ok) {
      NodeAssert.deepEqual(result.value, { shard: 1.8 });
    }
  },
);

NodeTest.test("mergeJsonListSet merges additions and removals sorted", () => {
  const base = JSON.stringify(["b", "c"]);
  const ours = JSON.stringify(["a", "b", "c"]);
  const theirs = JSON.stringify(["b", "d"]);
  const result = mergeJsonListSet(base, ours, theirs);
  NodeAssert.equal(result.ok, true);
  if (result.ok) {
    NodeAssert.deepEqual(result.value, ["a", "b", "d"]);
  }
  NodeAssert.equal(mergeJsonListSet('["a"]', "[1]", '["a"]').ok, false);
});

NodeTest.test("isI18nCatalog matches translation catalogs across app layouts", () => {
  NodeAssert.equal(isI18nCatalog("apps/web/src/i18n/translations/en.json"), true);
  NodeAssert.equal(isI18nCatalog("apps/mobile/src/i18n/translations/de.json"), true);
  NodeAssert.equal(isI18nCatalog("apps/desktop/src/i18n/translations/en.json"), true);
  NodeAssert.equal(isI18nCatalog("apps/marketing/i18n/en.json"), true);
  NodeAssert.equal(isI18nCatalog("apps/web/src/other.json"), false);
});

NodeTest.test("CLI resolves eligible conflicts in a temp git repo and honors --dry-run", (t) => {
  const repo = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-fork-tier0-"));
  t.after(() => NodeFS.rmSync(repo, { force: true, recursive: true }));

  const git = (...args: string[]) =>
    NodeChildProcess.execFileSync(
      "git",
      ["-c", "user.name=Fork test", "-c", "user.email=test@example.test", ...args],
      { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();

  const i18nPath = "apps/web/src/i18n/translations/en.json";
  const allowlistPath = "oxlint-plugin-t3code/legacy-mock-soup-allowlist.json";
  const codePath = "apps/web/src/index.ts";

  const write = (rel: string, content: string) => {
    const abs = NodePath.join(repo, rel);
    NodeFS.mkdirSync(NodePath.dirname(abs), { recursive: true });
    NodeFS.writeFileSync(abs, content, "utf8");
  };

  git("init", "--initial-branch=main");
  write(i18nPath, '{\n  "m": "mid"\n}\n');
  write(allowlistPath, '[\n  "b"\n]\n');
  write(codePath, "export const v = 1;\n");
  git("add", ".");
  git("commit", "-m", "base");

  git("checkout", "-b", "theirs");
  write(i18nPath, '{\n  "a": "alpha",\n  "m": "mid"\n}\n');
  write(allowlistPath, '[\n  "a",\n  "b"\n]\n');
  write(codePath, "export const v = 2;\n");
  git("commit", "-am", "theirs");

  git("checkout", "main");
  write(i18nPath, '{\n  "m": "mid",\n  "z": "omega"\n}\n');
  write(allowlistPath, '[\n  "b",\n  "c"\n]\n');
  write(codePath, "export const v = 3;\n");
  git("commit", "-am", "ours");

  const merge = NodeChildProcess.spawnSync(
    "git",
    ["-c", "user.name=Fork test", "-c", "user.email=test@example.test", "merge", "theirs"],
    { cwd: repo, encoding: "utf8" },
  );
  NodeAssert.notEqual(merge.status, 0);

  const i18nBefore = NodeFS.readFileSync(NodePath.join(repo, i18nPath), "utf8");
  const dryRun = NodeChildProcess.spawnSync(
    process.execPath,
    [TIER0_SCRIPT, "--repo", repo, "--dry-run", "--json"],
    { encoding: "utf8" },
  );
  NodeAssert.equal(dryRun.status, 1, dryRun.stderr);
  const drySummary = JSON.parse(dryRun.stdout) as {
    dryRun: boolean;
    resolved: string[];
    remaining: string[];
  };
  NodeAssert.equal(drySummary.dryRun, true);
  NodeAssert.deepEqual(drySummary.resolved, [i18nPath, allowlistPath]);
  NodeAssert.deepEqual(drySummary.remaining, [codePath]);
  NodeAssert.equal(NodeFS.readFileSync(NodePath.join(repo, i18nPath), "utf8"), i18nBefore);
  NodeAssert.equal(
    git("diff", "--name-only", "--diff-filter=U").split("\n").length,
    3,
    "dry-run must leave index untouched",
  );

  const apply = NodeChildProcess.spawnSync(
    process.execPath,
    [TIER0_SCRIPT, "--repo", repo, "--json"],
    { encoding: "utf8" },
  );
  NodeAssert.equal(apply.status, 1, apply.stderr);
  const applySummary = JSON.parse(apply.stdout) as {
    dryRun: boolean;
    resolved: string[];
    remaining: string[];
  };
  NodeAssert.equal(applySummary.dryRun, false);
  NodeAssert.deepEqual(applySummary.resolved, [i18nPath, allowlistPath]);
  NodeAssert.deepEqual(applySummary.remaining, [codePath]);
  NodeAssert.equal(
    NodeFS.readFileSync(NodePath.join(repo, i18nPath), "utf8"),
    '{\n  "a": "alpha",\n  "m": "mid",\n  "z": "omega"\n}\n',
  );
  NodeAssert.equal(
    NodeFS.readFileSync(NodePath.join(repo, allowlistPath), "utf8"),
    '[\n  "a",\n  "b",\n  "c"\n]\n',
  );
  NodeAssert.equal(git("diff", "--name-only", "--diff-filter=U"), codePath);

  write(codePath, "export const v = 4;\n");
  git("add", codePath);
  const clean = NodeChildProcess.spawnSync(
    process.execPath,
    [TIER0_SCRIPT, "--repo", repo, "--json"],
    { encoding: "utf8" },
  );
  NodeAssert.equal(clean.status, 0, clean.stderr);
  NodeAssert.deepEqual(JSON.parse(clean.stdout).remaining, []);
});
