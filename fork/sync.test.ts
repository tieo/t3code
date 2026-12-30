import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";

import {
  failureStep,
  isInformationalReportLine,
  parseLsRemoteTags,
  shouldRetryFailure,
  shouldSendReport,
} from "./sync.ts";

const now = new Date("2026-12-15T00:00:00.000Z");

NodeTest.test("a first failure is reported to the owner only", () => {
  const step = failureStep(null, { base: "v1", tag: "v2" }, now);
  NodeAssert.equal(step.escalate, false);
  NodeAssert.deepEqual(step.open, {
    base: "v1",
    tag: "v2",
    firstReported: now.toISOString(),
    escalatedThread: null,
  });
});

NodeTest.test("a failure on the same base a later night escalates and keeps its start", () => {
  const open = {
    base: "v1",
    tag: "v2",
    firstReported: "2026-12-14T00:00:00.000Z",
    escalatedThread: "t",
  };
  const step = failureStep(open, { base: "v1", tag: "v3" }, now);
  NodeAssert.equal(step.escalate, true);
  NodeAssert.deepEqual(step.open, { ...open, tag: "v3" });
});

NodeTest.test("main moved since the last failure starts over", () => {
  const open = {
    base: "v1",
    tag: "v2",
    firstReported: "2026-12-14T00:00:00.000Z",
    escalatedThread: "t",
  };
  const step = failureStep(open, { base: "v2", tag: "v3" }, now);
  NodeAssert.equal(step.escalate, false);
  NodeAssert.equal(step.open.escalatedThread, null);
});

NodeTest.test("informational-only reports stay in the log without a thread send", () => {
  const informational = [
    "Upstream merged for linked-thread-decisions: https://example.test/pr/1",
    "Upstream closed for linked-thread-decisions: https://example.test/pr/2",
    "Upstream open for linked-thread-decisions: https://example.test/pr/3",
    "Rebased main from abc onto v1. Dropped, upstream has them: x.",
    "Would rebase main from abc onto v1.",
  ];
  for (const line of informational) NodeAssert.equal(isInformationalReportLine(line), true, line);
  NodeAssert.equal(shouldSendReport(informational, false), false);
  NodeAssert.equal(shouldSendReport([], false), false);
});

NodeTest.test("actionable lines and escalations still send", () => {
  const actionable = [
    "Rebase of main onto v2 conflicts at abc. main stays on v1.",
    "Rebase of main onto v2 failed without a conflict: boom. main stays on v1.",
    "Upstream overlap for thing: Title https://example.test/pr/9",
    "Could not read upstream https://example.test/pr/9 for thing on 3 runs.",
    "Could not read replies on upstream https://example.test/pr/9 for thing on 3 runs.",
    "Upstream thing: maintainer replied asking for more information.",
  ];
  for (const line of actionable) NodeAssert.equal(isInformationalReportLine(line), false, line);
  NodeAssert.equal(shouldSendReport(["Upstream merged for x: u", actionable[0]], false), true);
  NodeAssert.equal(shouldSendReport(["Upstream merged for x: u"], true), true);
});

NodeTest.test(
  "a refused owner send still counts toward escalation on the next failed rebase",
  (t) => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-fork-sync-"));
    t.after(() => NodeFS.rmSync(root, { force: true, recursive: true }));
    const upstream = NodePath.join(root, "upstream");
    const fork = NodePath.join(root, "origin");
    const checkout = NodePath.join(root, "checkout");
    const sendsPath = NodePath.join(root, "sends.jsonl");
    const statePath = NodePath.join(root, "rebase-failure.json");
    const git = (...args: string[]) =>
      NodeChildProcess.execFileSync(
        "git",
        ["-c", "user.name=Fork test", "-c", "user.email=test@example.test", ...args],
        { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      ).trim();

    git("init", "--initial-branch=main", upstream);
    NodeFS.writeFileSync(NodePath.join(upstream, "overlap"), "base\n");
    git("-C", upstream, "add", "overlap");
    git("-C", upstream, "commit", "-m", "Base");
    git("-C", upstream, "tag", "v1.0.0");
    git("clone", upstream, fork);
    NodeFS.writeFileSync(NodePath.join(upstream, "overlap"), "upstream\n");
    git("-C", upstream, "commit", "-am", "Upstream change");
    git("-C", upstream, "tag", "v1.1.0");
    NodeFS.writeFileSync(NodePath.join(fork, "overlap"), "fork\n");
    git("-C", fork, "commit", "-am", "Fork change");
    git("clone", fork, checkout);
    git("-C", checkout, "remote", "add", "upstream", upstream);

    NodeFS.writeFileSync(
      NodePath.join(root, "t3"),
      `#!${process.execPath}
const fs = require("node:fs");
const action = process.argv.slice(2);
fs.appendFileSync(process.env.TEST_FORK_SENDS, JSON.stringify({
  action, text: fs.readFileSync(0, "utf8"),
}) + "\\n");
if (action[1] === "send" && action[2] === "owner") process.exit(1);
if (action[1] === "start") console.log("recovery-thread");
`,
      { mode: 0o700 },
    );
    NodeFS.writeFileSync(NodePath.join(root, "gh"), `#!${process.execPath}\nconsole.log("{}");\n`, {
      mode: 0o700,
    });
    const sync = () =>
      NodeChildProcess.spawnSync(
        process.execPath,
        [NodeURL.fileURLToPath(new URL("./sync.ts", import.meta.url))],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: root + NodePath.delimiter + process.env.PATH,
            GIT_COMMITTER_NAME: "Fork test",
            GIT_COMMITTER_EMAIL: "test@example.test",
            FORK_REPO_DIR: checkout,
            FORK_STATE_DIR: root,
            FORK_OWNER_THREAD: "owner",
            FORK_ESCALATE_PROJECT: "project",
            FORK_ESCALATE_PROVIDER: "muse",
            FORK_ESCALATE_MODEL: "muse-ember-1.1",
            FORK_ESCALATE_HOURS: "0",
            FORK_REBASE_HOURS: "0",
            FORK_WAIT_DAYS: "0",
            TEST_FORK_SENDS: sendsPath,
          },
        },
      );

    NodeAssert.equal(sync().status, 1);
    NodeAssert.equal(JSON.parse(NodeFS.readFileSync(statePath, "utf8")).tag, "v1.1.0");
    NodeAssert.equal(sync().status, 1);
    NodeAssert.equal(
      JSON.parse(NodeFS.readFileSync(statePath, "utf8")).escalatedThread,
      "recovery-thread",
    );
    NodeAssert.equal(sync().status, 1);
    const sends = NodeFS.readFileSync(sendsPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    NodeAssert.deepEqual(
      sends.map(({ action }) => action.slice(0, 3)),
      [
        ["thread", "send", "owner"],
        ["thread", "start", "project"],
        ["thread", "send", "recovery-thread"],
      ],
    );
    NodeAssert.match(sends[1].text, /v1\.1\.0 conflicts at/);
    NodeAssert.deepEqual(sends[1].action.slice(6), [
      "--provider",
      "muse",
      "--model",
      "muse-ember-1.1",
    ]);
    NodeAssert.equal(
      git("-C", checkout, "rev-parse", "origin/main"),
      git("-C", fork, "rev-parse", "main"),
    );
  },
);

NodeTest.test(
  "uses the published watch list even when the checkout stays on an older main",
  (t) => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-fork-watch-"));
    t.after(() => NodeFS.rmSync(root, { force: true, recursive: true }));
    const origin = NodePath.join(root, "origin");
    const checkout = NodePath.join(root, "checkout");
    const requests = NodePath.join(root, "gh-requests.txt");
    const git = (...args: string[]) =>
      NodeChildProcess.execFileSync(
        "git",
        ["-c", "user.name=Fork test", "-c", "user.email=test@example.test", ...args],
        { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      ).trim();

    git("init", "--initial-branch=main", origin);
    git("-C", origin, "commit", "--allow-empty", "-m", "Base");
    git("-C", origin, "tag", "v1.0.0");
    git("clone", origin, checkout);
    git("-C", checkout, "remote", "add", "upstream", origin);

    NodeFS.mkdirSync(NodePath.join(origin, "fork"));
    NodeFS.writeFileSync(
      NodePath.join(origin, "fork", "changes.json"),
      JSON.stringify({ changes: [{ id: "fresh", terms: ["fresh watch"] }] }),
    );
    git("-C", origin, "add", "fork/changes.json");
    git("-C", origin, "commit", "-m", "Add watch");
    NodeFS.writeFileSync(
      NodePath.join(root, "gh"),
      `#!${process.execPath}
require("node:fs").appendFileSync(process.env.TEST_FORK_WATCH, process.argv.slice(2).join(" ") + "\\n");
console.log('{"data":{}}');
`,
      { mode: 0o700 },
    );

    const run = NodeChildProcess.spawnSync(
      process.execPath,
      [NodeURL.fileURLToPath(new URL("./sync.ts", import.meta.url))],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: root + NodePath.delimiter + process.env.PATH,
          FORK_REPO_DIR: checkout,
          FORK_STATE_DIR: root,
          FORK_OWNER_THREAD: "owner",
          TEST_FORK_WATCH: requests,
        },
      },
    );
    NodeAssert.equal(run.status, 0, run.stderr);
    NodeAssert.match(NodeFS.readFileSync(requests, "utf8"), /in:title "fresh watch"/);
    NodeAssert.equal(
      git("-C", checkout, "rev-parse", "HEAD"),
      git("-C", origin, "rev-parse", "v1.0.0"),
    );
  },
);

NodeTest.test("parseLsRemoteTags prefers peeled commit SHAs and filters release tags", () => {
  const out = [
    "aaaa\trefs/tags/v0.1.17-nightly.20261214.6235",
    "bbbb\trefs/tags/v0.1.17-nightly.20261214.6235^{}",
    "cccc\trefs/tags/v0.1.17",
    "dddd\trefs/tags/fork-v0.1.17-nightly.20261213.6171-abc",
    "eeee\trefs/tags/v0.1.17-preview.1",
  ].join("\n");
  NodeAssert.deepEqual(parseLsRemoteTags(out), [
    { tag: "v0.1.17-nightly.20261214.6235", sha: "bbbb" },
    { tag: "v0.1.17", sha: "cccc" },
  ]);
});

NodeTest.test(
  "shouldRetryFailure waits through cooldown unless base, tag, or mainSha changes",
  () => {
    const open = {
      base: "v1",
      tag: "v2",
      mainSha: "aaa",
      firstReported: "2026-12-14T00:00:00.000Z",
      lastReported: "2026-12-14T23:50:00.000Z",
      escalatedThread: null,
    };
    const day = 24 * 60 * 60 * 1000;
    NodeAssert.equal(
      shouldRetryFailure(open, { base: "v1", tag: "v2", mainSha: "aaa" }, now, day),
      false,
    );
    NodeAssert.equal(
      shouldRetryFailure(open, { base: "v1", tag: "v3", mainSha: "aaa" }, now, day),
      true,
    );
    NodeAssert.equal(
      shouldRetryFailure(open, { base: "v1", tag: "v2", mainSha: "bbb" }, now, day),
      true,
    );
    NodeAssert.equal(
      shouldRetryFailure(
        open,
        { base: "v1", tag: "v2", mainSha: "aaa" },
        new Date("2026-12-15T23:50:00.000Z"),
        day,
      ),
      true,
    );
  },
);
