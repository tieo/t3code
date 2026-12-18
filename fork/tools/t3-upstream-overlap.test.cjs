"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("fs");
const os = require("os");
const path = require("path");
const o = require("./t3-upstream-overlap.cjs");

const commit = (subject, files, extra = {}) => ({
  sha: "aa9239a707ffff",
  short: "aa9239a707",
  subject,
  files,
  lines: 40,
  added: "",
  createdFiles: new Set(),
  ...extra,
});
const upstreamFiles = new Set(["apps/server/src/thread.ts", "apps/web/src/Sidebar.tsx"]);

test("an upstream title close to ours over the same files is a match, an unrelated one is not", () => {
  const ours = "fix(web): sidebar thread menu gets more room";
  const files = ["apps/web/src/Sidebar.tsx"];
  assert.equal(
    o.matchStrength(ours, files, {
      title: "fix(web): give the sidebar thread menu more room (#58526)",
      files,
    }).matched,
    true,
  );
  assert.equal(
    o.matchStrength(ours, files, {
      title: "feat(codex): reasoning picker",
      files: ["apps/codex.ts"],
    }).matched,
    false,
  );
});

test("fork tooling, rebase follow-ups, private names and fork-only files are not upstreamable", () => {
  assert.equal(
    o.upstreamability(commit("fix(fork): sync", ["fork/sync.ts"]), upstreamFiles).ok,
    false,
  );
  assert.equal(
    o.upstreamability(
      commit("chore: carry fork changes into code the 6133 rebase moved", [
        "apps/server/src/thread.ts",
      ]),
      upstreamFiles,
    ).ok,
    false,
  );
  assert.match(
    o.upstreamability(
      commit("fix(server): x", ["apps/server/src/thread.ts"], { appliesUpstream: false }),
      upstreamFiles,
    ).reason,
    /fork changes/,
  );
  assert.equal(
    o.upstreamability(commit("fix(server): x", ["apps/server/src/thread.test.ts"]), upstreamFiles)
      .reason,
    "tests only",
  );
  o.setPrivateWords(["homebox", "/home/someone"]);
  assert.match(
    o.upstreamability(
      commit("fix(server): x", ["apps/server/src/thread.ts"], { added: "+host = homebox.lan" }),
      upstreamFiles,
    ).reason,
    /homebox/,
  );
  assert.equal(
    o.upstreamability(
      commit("fix(server): x", ["apps/server/src/thread.ts"], { added: "+a homeboxes" }),
      upstreamFiles,
    ).ok,
    true,
  );
  o.setPrivateWords([]);
  assert.match(
    o.upstreamability(commit("fix(server): agenda", ["apps/server/src/agenda.ts"]), upstreamFiles)
      .reason,
    /fork-only code/,
  );
  assert.equal(
    o.upstreamability(
      commit("fix(server): new file", ["apps/server/src/new.ts"], {
        createdFiles: new Set(["apps/server/src/new.ts"]),
      }),
      upstreamFiles,
    ).ok,
    true,
  );
});

test("each case gets its action: same patch, merged or open match, fix size, feature", () => {
  const fix = commit("fix(server): a snoozed thread stays snoozed", ["apps/server/src/thread.ts"]);
  fix.upstreamable = o.upstreamability(fix, upstreamFiles);
  assert.equal(o.decide({ ...fix, samePatch: true }).action, "drop ours");
  assert.equal(o.decide({ ...fix, match: { kind: "pr", state: "MERGED" } }).action, "drop ours");
  assert.equal(o.decide({ ...fix, match: { kind: "pr", state: "OPEN" } }).action, "keep");
  assert.equal(o.decide(fix).action, "upstream as PR");
  assert.equal(o.decide({ ...fix, lines: 900 }).action, "upstream as issue");
  const feat = commit("feat(web): host filter", ["apps/web/src/Sidebar.tsx"]);
  feat.upstreamable = o.upstreamability(feat, upstreamFiles);
  assert.equal(o.decide(feat).action, "discussion");
});

test("a recorded verdict by title outranks the type in the title", () => {
  const fix = commit("fix(web): name the saved machine", ["apps/web/src/Sidebar.tsx"]);
  fix.upstreamable = o.upstreamability(fix, upstreamFiles);
  const verdicts = { [fix.subject]: { action: "discussion", why: "behaviour change" } };
  assert.equal(o.decide(fix, verdicts).action, "discussion");
  assert.equal(o.decide({ ...fix, match: { kind: "pr", state: "OPEN" } }, verdicts).action, "keep");
});

test("a draft section matches the commit it names, or one touching a path it names", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "overlap-"));
  fs.writeFileSync(
    path.join(dir, "drafts.md"),
    '## Upstream\n### Issue 2 (bug): Environments map labels localhost "This device"\n- Where: `apps/web/src/Sidebar.tsx`, routeKindLabel\n- Fix we run (fork 0fc67f43be).\n',
  );
  const drafts = o.parseDrafts(dir);
  const none = () => null;
  assert.equal(
    o
      .draftFor(
        commit("fix(web): label a localhost route localhost", ["apps/web/src/Sidebar.tsx"]),
        drafts,
        none,
      )
      ?.heading.startsWith("Issue 2"),
    true,
  );
  assert.equal(
    o
      .draftFor(commit("fix(web): renamed", ["x.ts"]), drafts, (sha) =>
        sha === "0fc67f43be" ? "fix(web): renamed" : null,
      )
      ?.heading.startsWith("Issue 2"),
    true,
  );
  assert.equal(
    o.draftFor(commit("fix(server): other", ["apps/server/src/thread.ts"]), drafts, none),
    null,
  );
  fs.rmSync(dir, { recursive: true });
});

test("a search batch that keeps failing marks its queries failed instead of answering none", () => {
  const calls = [];
  const { results, failed } = o.searchUpstream(
    ["a b", "c d"],
    () => {
      calls.push(1);
      throw Object.assign(new Error("x"), { stderr: "API rate limit exceeded" });
    },
    () => {},
  );
  assert.equal(calls.length, 4);
  assert.deepEqual([...failed], ["a b", "c d"]);
  assert.equal(results.size, 0);
  const ok = o.searchUpstream(["a b"], () => ({
    data: {
      q0: { nodes: [{ __typename: "Issue", number: 5, title: "t", url: "u", state: "OPEN" }] },
    },
  }));
  assert.equal(ok.results.get("a b")[0].number, 5);
});
