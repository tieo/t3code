import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { failureStep } from "./sync.ts";

const now = new Date("2026-12-15T00:00:00.000Z");

test("a first failure is reported to the owner only", () => {
  const step = failureStep(null, { base: "v1", tag: "v2" }, now);
  assert.equal(step.escalate, false);
  assert.deepEqual(step.open, {
    base: "v1",
    tag: "v2",
    firstReported: now.toISOString(),
    escalatedThread: null,
  });
});

test("a failure on the same base a later night escalates and keeps its start", () => {
  const open = {
    base: "v1",
    tag: "v2",
    firstReported: "2026-12-14T00:00:00.000Z",
    escalatedThread: "t",
  };
  const step = failureStep(open, { base: "v1", tag: "v3" }, now);
  assert.equal(step.escalate, true);
  assert.deepEqual(step.open, { ...open, tag: "v3" });
});

test("main moved since the last failure starts over", () => {
  const open = {
    base: "v1",
    tag: "v2",
    firstReported: "2026-12-14T00:00:00.000Z",
    escalatedThread: "t",
  };
  const step = failureStep(open, { base: "v2", tag: "v3" }, now);
  assert.equal(step.escalate, false);
  assert.equal(step.open.escalatedThread, null);
});

test("a refused owner send still counts toward escalation on the next failed rebase", (t) => {
  const root = mkdtempSync(join(tmpdir(), "t3-fork-sync-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const upstream = join(root, "upstream");
  const fork = join(root, "origin");
  const checkout = join(root, "checkout");
  const sendsPath = join(root, "sends.jsonl");
  const statePath = join(root, "rebase-failure.json");
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=Fork test", "-c", "user.email=test@example.test", ...args],
      { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();

  git("init", "--initial-branch=main", upstream);
  writeFileSync(join(upstream, "overlap"), "base\n");
  git("-C", upstream, "add", "overlap");
  git("-C", upstream, "commit", "-m", "Base");
  git("-C", upstream, "tag", "v1.0.0");
  git("clone", upstream, fork);
  writeFileSync(join(upstream, "overlap"), "upstream\n");
  git("-C", upstream, "commit", "-am", "Upstream change");
  git("-C", upstream, "tag", "v1.1.0");
  writeFileSync(join(fork, "overlap"), "fork\n");
  git("-C", fork, "commit", "-am", "Fork change");
  git("clone", fork, checkout);
  git("-C", checkout, "remote", "add", "upstream", upstream);

  writeFileSync(
    join(root, "t3"),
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
  writeFileSync(join(root, "gh"), `#!${process.execPath}\nconsole.log("{}");\n`, { mode: 0o700 });
  const sync = () =>
    spawnSync(process.execPath, [fileURLToPath(new URL("./sync.ts", import.meta.url))], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: root + delimiter + process.env.PATH,
        GIT_COMMITTER_NAME: "Fork test",
        GIT_COMMITTER_EMAIL: "test@example.test",
        FORK_REPO_DIR: checkout,
        FORK_STATE_DIR: root,
        FORK_OWNER_THREAD: "owner",
        FORK_ESCALATE_PROJECT: "project",
        FORK_WAIT_DAYS: "0",
        TEST_FORK_SENDS: sendsPath,
      },
    });

  assert.equal(sync().status, 1);
  assert.equal(JSON.parse(readFileSync(statePath, "utf8")).tag, "v1.1.0");
  assert.equal(sync().status, 1);
  assert.equal(JSON.parse(readFileSync(statePath, "utf8")).escalatedThread, "recovery-thread");
  assert.equal(sync().status, 1);
  const sends = readFileSync(sendsPath, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    sends.map(({ action }) => action.slice(0, 3)),
    [
      ["thread", "send", "owner"],
      ["thread", "start", "project"],
      ["thread", "send", "recovery-thread"],
    ],
  );
  assert.match(sends[1].text, /v1\.1\.0 conflicts at/);
  assert.equal(
    git("-C", checkout, "rev-parse", "origin/main"),
    git("-C", fork, "rev-parse", "main"),
  );
});

test("uses the published watch list even when the checkout stays on an older main", (t) => {
  const root = mkdtempSync(join(tmpdir(), "t3-fork-watch-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const origin = join(root, "origin");
  const checkout = join(root, "checkout");
  const requests = join(root, "gh-requests.txt");
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=Fork test", "-c", "user.email=test@example.test", ...args],
      { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();

  git("init", "--initial-branch=main", origin);
  git("-C", origin, "commit", "--allow-empty", "-m", "Base");
  git("-C", origin, "tag", "v1.0.0");
  git("clone", origin, checkout);
  git("-C", checkout, "remote", "add", "upstream", origin);

  mkdirSync(join(origin, "fork"));
  writeFileSync(
    join(origin, "fork", "changes.json"),
    JSON.stringify({ changes: [{ id: "fresh", terms: ["fresh watch"] }] }),
  );
  git("-C", origin, "add", "fork/changes.json");
  git("-C", origin, "commit", "-m", "Add watch");
  writeFileSync(
    join(root, "gh"),
    `#!${process.execPath}
require("node:fs").appendFileSync(process.env.TEST_FORK_WATCH, process.argv.slice(2).join(" ") + "\\n");
console.log('{"data":{}}');
`,
    { mode: 0o700 },
  );

  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./sync.ts", import.meta.url))], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: root + delimiter + process.env.PATH,
      FORK_REPO_DIR: checkout,
      FORK_STATE_DIR: root,
      FORK_OWNER_THREAD: "owner",
      TEST_FORK_WATCH: requests,
    },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(readFileSync(requests, "utf8"), /in:title "fresh watch"/);
  assert.equal(git("-C", checkout, "rev-parse", "HEAD"), git("-C", origin, "rev-parse", "v1.0.0"));
});
