import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { test } from "vite-plus/test";
import ci from "../../.github/scripts/ci-changes.cjs";
import selection from "./selection.cjs";

const { readWorkspace, decide } = ci;
const { releaseProfile, selectSuites } = selection;

const packages = readWorkspace();
const names = packages.filter((pkg) => pkg.hasTest).map((pkg) => pkg.name);
const evidence = { sha: "a".repeat(40), fingerprint: "b".repeat(64), passed: names };
const web = "apps/web/src/components/zen/ZenView.tsx";
function plan(paths, receipt = evidence, workspace = packages) {
  return selectSuites(names, receipt, evidence.fingerprint, () => paths, {
    readWorkspace: () => workspace,
    decide,
  });
}

test("normal releases gate on affected checks and full validation is explicit", () => {
  NodeAssert.equal(releaseProfile(undefined, false), "fast");
  NodeAssert.equal(releaseProfile("medium", false), "medium");
  NodeAssert.equal(releaseProfile("safe", false), "safe");
  NodeAssert.equal(releaseProfile(undefined, true), "safe");
  NodeAssert.throws(() => releaseProfile("unknown", false), /--profile/);
  NodeAssert.throws(() => releaseProfile("fast", true), /--full/);
});

test("derives the check base from a matching published CLI tag and checksum", () => {
  const sha = "a".repeat(40);
  const target = "b".repeat(40);
  const digest = "c".repeat(64);
  const name = "t3-0.1.16-nightly.20261211.6055-linux-x64.tar.gz";
  const tagName = "fork-v0.1.16-nightly.20261211.6055-aaaaaaa";
  const release = {
    tagName,
    isDraft: false,
    assets: [{ name, digest: `sha256:${digest}` }, { name: "SHA256SUMS" }],
  };
  const sums = `${digest}  ${name}`;
  const refs = `${sha}\trefs/tags/${tagName}`;
  const select = (overrides = {}) =>
    selection.publishedCliCheckBase({
      release,
      sums,
      refs,
      target,
      isAncestor: (base, head) => base === sha && head === target,
      ...overrides,
    });

  NodeAssert.equal(select(), sha);
  // The Android APKs of a release are listed beside the archive.
  NodeAssert.equal(
    select({ sums: `${sums}\n${"f".repeat(64)}  t3code-mobile-android-1.apk\n` }),
    sha,
  );
  NodeAssert.equal(select({ refs: `${"d".repeat(40)}\trefs/tags/${tagName}\n${refs}^{}` }), sha);
  for (const invalid of [
    { release: { ...release, isDraft: true } },
    { release: { ...release, tagName: "connector-aaaaaaa" } },
    { release: { ...release, assets: [{ name: "SHA256SUMS" }] } },
    { sums: `${"e".repeat(64)}  ${name}` },
    { refs: refs.replace(sha, "d".repeat(40)) },
    { target: sha },
    { isAncestor: () => false },
  ]) {
    NodeAssert.throws(() => select(invalid), /--check-base/);
  }
});

test("desktop placement requires a matching, known release image", () => {
  const image = "a".repeat(64);
  NodeAssert.equal(selection.matchingReleaseImage(image, image), true);
  NodeAssert.equal(selection.matchingReleaseImage(image, "b".repeat(64)), false);
  NodeAssert.equal(selection.matchingReleaseImage(undefined, undefined), false);
  NodeAssert.equal(selection.matchingReleaseImage("unknown", "unknown"), false);
});

test("publication requires archive and gate receipts for the same revision and image", () => {
  const sha = "a".repeat(40);
  const imageId = "b".repeat(64);
  const gate = { sha, imageId };
  const version = "0.1.16-nightly.20261209.5980";
  const name = `t3-${version}-linux-x64.tar.gz`;
  const archive = {
    sha,
    imageId,
    version,
    tag: `fork-v${version}-aaaaaaaa`,
    files: [name, "SHA256SUMS"],
  };
  NodeAssert.equal(selection.archiveFromReceipts(sha, gate, archive), name);
  NodeAssert.throws(
    () => selection.archiveFromReceipts(sha, { ...gate, sha: "c".repeat(40) }, archive),
    /do not match/,
  );
  NodeAssert.throws(
    () => selection.archiveFromReceipts(sha, gate, { ...archive, imageId: "c".repeat(64) }),
    /do not match/,
  );
  NodeAssert.throws(
    () => selection.archiveFromReceipts(sha, gate, { ...archive, files: [name, "../SHA256SUMS"] }),
    /do not match/,
  );
});

test("a web change keeps the complete web suite and its test consumers", () => {
  NodeAssert.deepEqual(plan([web]).sort(), ["@t3tools/scripts", "@t3tools/web"]);
  NodeAssert.deepEqual(plan([]), []);
  NodeAssert.ok(plan(["apps/server/src/example.test.ts"]).includes("t3"));
  NodeAssert.ok(
    plan(["packages/client-runtime/src/state/zenOverview.ts"]).includes("@t3tools/mobile"),
  );
});

test("incomplete evidence, missing owners and unknown inputs select everything", () => {
  for (const receipt of [
    null,
    {},
    { ...evidence, passed: names.slice(1) },
    { ...evidence, fingerprint: "old" },
    { ...evidence, sha: "bad" },
  ]) {
    NodeAssert.deepEqual(plan([web], receipt), names);
  }
  NodeAssert.deepEqual(plan([web], evidence, []), names);
  for (const input of ["pnpm-lock.yaml", "vite.config.ts", "other/new", "apps/web/package.json"]) {
    NodeAssert.deepEqual(plan([input]), names);
  }
});

test("validation only credits suites passed at the exact revision and toolchain", () => {
  const passed = ["@t3tools/web", "@t3tools/scripts"];
  const proof = { ...evidence, passed };
  const remaining = (receipt) =>
    selection.validationSuites(names, receipt, evidence.sha, evidence.fingerprint);
  NodeAssert.deepEqual(
    remaining(proof),
    names.filter((name) => !passed.includes(name)),
  );
  for (const receipt of [
    null,
    {},
    { ...proof, sha: "c".repeat(40) },
    { ...proof, fingerprint: "old" },
    { ...proof, passed: ["unknown"] },
    { ...proof, passed: [...passed, ...passed] },
  ])
    NodeAssert.deepEqual(remaining(receipt), names);
});

test("a validation set gets a smaller reservation only inside a measured set", () => {
  const four = [
    "effect-codex-app-server",
    "@t3tools/task-cache",
    "effect-acp",
    "@t3tools/oxlint-plugin-t3code",
  ];
  const six = [...four, "@t3tools/contracts", "@t3tools/secret-provider-core"];
  const memOf = (remaining, fingerprint = evidence.fingerprint) => {
    const key = selection.smallValidationKey(remaining, fingerprint);
    return key === undefined ? undefined : selection.validationKeyMem(key);
  };
  // Measured: the four at 2.26 GiB, the six (169fe41) at 2.94 GiB, each with headroom.
  NodeAssert.equal(memOf(four), "3");
  NodeAssert.equal(memOf(four.toReversed()), "3");
  NodeAssert.equal(memOf(six), "4");
  NodeAssert.equal(memOf(["@t3tools/contracts"]), "4");
  NodeAssert.equal(memOf(four.slice(1)), "3");
  // Anything not inside one measured set, an empty set or an unknown toolchain runs at full size.
  for (const other of [[], [...six, "t3"], ["t3"], ["@t3tools/web", "effect-acp"]]) {
    NodeAssert.equal(memOf(other), undefined);
  }
  NodeAssert.equal(memOf(four, "unknown"), undefined);
  NodeAssert.notEqual(
    selection.smallValidationKey(four, "c".repeat(64)),
    selection.smallValidationKey(four, evidence.fingerprint),
  );
  // A key from before sizing was carried, a bare fingerprint, gets no smaller reservation.
  NodeAssert.equal(selection.validationKeyMem(evidence.fingerprint), undefined);
});

test("a rerun reuses only a finished Android build of the same commit", () => {
  const { reusableAndroid } = selection;
  const sha = "c".repeat(40);
  const apk = (app, of = sha) =>
    `ANDROID_APK ${JSON.stringify({ app, name: `${app}.apk`, sha: of, sha256: "d".repeat(64) })}`;
  const done = (of = sha) =>
    `FORK_RELEASE_ANDROID ${JSON.stringify({ sha: of, outDir: "/out/a" })}`;
  const reuse = (text) => reusableAndroid(text, sha, "FORK_RELEASE_ANDROID ", "ANDROID_APK ");
  const finished = [apk("mobile"), apk("nitro"), done()].join("\n");

  NodeAssert.equal(reuse(`${finished}\n`), finished);
  NodeAssert.equal(reuse(""), undefined);
  // One app only, another commit's build, and a receipt cut short are skipped for a later one.
  NodeAssert.equal(reuse([apk("mobile"), done()].join("\n")), undefined);
  NodeAssert.equal(
    reuse([apk("mobile", "e".repeat(40)), apk("nitro"), done()].join("\n")),
    undefined,
  );
  NodeAssert.equal(reuse([apk("mobile"), apk("nitro"), done().slice(0, -5)].join("\n")), undefined);
  NodeAssert.equal(reuse([apk("mobile"), done(), finished].join("\n")), finished);
});

test("each release step asks a quarter above its recorded peaks, held at the slice", () => {
  const { stepMem } = selection;
  const run = (label, peakGB) => ({ label, peakGB });
  const android = [run("fork-android-f606c83", 10.38), run("fork-android", 8.39)];

  NodeAssert.equal(stepMem(android, "android", 12), 13);
  NodeAssert.equal(stepMem([run("fork-android", 8.39)], "android", 12), 12);
  NodeAssert.equal(stepMem([...android, { label: "fork-android" }], "android", 12), 13);
  NodeAssert.equal(
    stepMem([run("fork-archive", 5.1), run("fork-archive", 7.34)], "archive", 8),
    9.5,
  );
  // Another step's peaks and a label that only starts alike never count.
  NodeAssert.equal(
    stepMem([run("fork-checks", 12.46), run("fork-androidx", 20), ...android], "android", 12),
    13,
  );
  // Only the last runs count, so an old peak stops holding the ask up.
  NodeAssert.equal(
    stepMem([run("fork-archive", 12), ...Array(5).fill(run("fork-archive", 6))], "archive", 8),
    7.5,
  );
  NodeAssert.equal(stepMem(android, "android", 12, 12), 12);
});

test("a step asks a GiB less than its batch slice holds at most", () => {
  const { askCeiling } = selection;
  NodeAssert.equal(askCeiling("15032385536\n"), 13);
  NodeAssert.equal(askCeiling("infinity"), Number.POSITIVE_INFINITY);
  NodeAssert.equal(askCeiling(""), Number.POSITIVE_INFINITY);
});

test("Android builds are skipped only when no mobile inputs or transitive workspace deps changed", () => {
  const { androidInputsChanged } = selection;
  NodeAssert.equal(androidInputsChanged([], packages), false);
  NodeAssert.equal(
    androidInputsChanged(
      [
        "apps/server/src/bin.ts",
        "apps/web/src/App.tsx",
        "fork/nix/release.nix",
        "fork/tools/a.cjs",
      ],
      packages,
    ),
    false,
  );
  for (const path of [
    "apps/mobile/src/App.tsx",
    "apps/mobile-nitro/src/App.tsx",
    "packages/client-runtime/src/index.ts",
    "packages/contracts/src/index.ts",
    "packages/shared/src/index.ts",
    "packages/provider-core/src/index.ts",
    "native/libghostty-vt/src/lib.rs",
    "patches/foo.patch",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "package.json",
    "fork/releaser/android.ts",
  ]) {
    NodeAssert.equal(androidInputsChanged([path], packages), true, path);
  }
  // Malformed or unknown path lists fail open and rebuild.
  NodeAssert.equal(androidInputsChanged(null, packages), true);
  NodeAssert.equal(androidInputsChanged(["apps/server/a\nb"], packages), true);
});

test("picks the newest published ancestor release carrying apks.json and both APKs", () => {
  const { latestAndroidReleaseBase } = selection;
  const target = "f".repeat(40);
  const oldSha = "a".repeat(40);
  const newSha = "b".repeat(40);
  const noApkSha = "c".repeat(40);
  const otherBranchSha = "d".repeat(40);
  const makeRelease = (sha, publishedAt, assets, extra = {}) => ({
    tag_name: `fork-v0.1.17-nightly.20261213.6171-${sha.slice(0, 7)}`,
    draft: false,
    target_commitish: sha,
    published_at: publishedAt,
    assets: assets.map((name) => ({ name })),
    ...extra,
  });
  const fullAssets = [
    "apks.json",
    "SHA256SUMS",
    "t3code-mobile-android-100.apk",
    "t3code-nitro-android-100.apk",
  ];
  const ancestors = new Set([oldSha, newSha, noApkSha]);
  const pick = (releases) =>
    latestAndroidReleaseBase({ releases, target, isAncestor: (sha) => ancestors.has(sha) });

  NodeAssert.deepEqual(
    pick([
      makeRelease(oldSha, "2026-12-13T10:00:00Z", fullAssets),
      makeRelease(noApkSha, "2026-12-13T12:00:00Z", ["SHA256SUMS"]),
      makeRelease(otherBranchSha, "2026-12-13T13:00:00Z", fullAssets),
      makeRelease(newSha, "2026-12-13T11:00:00Z", fullAssets),
    ]),
    { tag: `fork-v0.1.17-nightly.20261213.6171-${newSha.slice(0, 7)}`, sha: newSha },
  );
  // Drafts, single-APK releases, and target-matching commits are ignored.
  NodeAssert.equal(
    pick([
      makeRelease(newSha, "2026-12-13T11:00:00Z", fullAssets, { draft: true }),
      makeRelease(oldSha, "2026-12-13T10:00:00Z", ["apks.json", "t3code-mobile-android-100.apk"]),
      makeRelease(target, "2026-12-13T14:00:00Z", fullAssets),
    ]),
    undefined,
  );
});

test("the release CLI fetches full revisions before submitting workers", () => {
  const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-revision-test-"));
  try {
    const source = NodePath.join(scratch, "source");
    const remote = NodePath.join(scratch, "remote");
    const git = (...args) =>
      NodeChildProcess.execFileSync("git", args, { encoding: "utf8", stdio: "pipe" }).trim();
    git("init", "--quiet", "--initial-branch=main", source);
    git("init", "--quiet", "--bare", remote);
    const commit = (message) => {
      git(
        "-C",
        source,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "--quiet",
        "--allow-empty",
        "-m",
        message,
      );
      return git("-C", source, "rev-parse", "HEAD");
    };
    const main = commit("main");
    git("-C", source, "push", remote, "HEAD:refs/heads/main");
    const topic = commit("pushed topic");
    git("-C", source, "push", remote, "HEAD:refs/heads/topic");
    const localOnly = commit("local only");
    const calls = NodePath.join(scratch, "capacity-calls");
    const archive = "t3-1.0.0-linux-x64.tar.gz";
    const archiveContents = "archive fixture";
    const digest = NodeCrypto.createHash("sha256").update(archiveContents).digest("hex");
    NodeFS.writeFileSync(NodePath.join(scratch, archive), archiveContents);
    NodeFS.writeFileSync(NodePath.join(scratch, "SHA256SUMS"), `${digest}  ${archive}\n`);
    NodeFS.writeFileSync(calls, "");
    const shim = (name, program) =>
      NodeFS.writeFileSync(NodePath.join(scratch, name), `#!${process.execPath}\n${program}\n`, {
        mode: 0o755,
      });
    shim("ssh", 'console.log("/nix/store/test-nodejs-26.14.0/bin/node")');
    shim(
      "remote-run",
      `
      const fs = require("node:fs");
      const args = process.argv.slice(2);
      const label = args[args.indexOf("--label") + 1];
      const sha = args[args.indexOf("--sha") + 1];
      fs.appendFileSync(${JSON.stringify(calls)}, label + String.fromCharCode(10));
      const gate = { sha, imageId: "a".repeat(64) };
      if (label === "fork-checks") console.log("FORK_RELEASE_GATE " + JSON.stringify(gate));
      else if (label === "fork-archive") {
        console.log("FORK_RELEASE_RESULT " + JSON.stringify({
          ...gate, version: "1.0.0", tag: "fork-v1.0.0-" + sha.slice(0, 7),
          outDir: ${JSON.stringify(scratch)}, files: ["SHA256SUMS", ${JSON.stringify(archive)}],
        }));
      } else process.exitCode = 1;
    `,
    );
    shim(
      "scp",
      `
      const fs = require("node:fs");
      const path = require("node:path");
      const inputs = process.argv.slice(3, -1);
      const dest = process.argv.at(-1);
      for (const input of inputs) {
        const file = input.slice(input.indexOf(":") + 1);
        fs.copyFileSync(file, path.join(dest, path.basename(file)));
      }
    `,
    );
    const run = (revision) =>
      NodeChildProcess.spawnSync(
        process.execPath,
        [
          NodePath.join(import.meta.dirname, "release.ts"),
          "--foreground",
          "--dry-run",
          "--skip-android",
          "--keep-archive-on-host",
          "--host",
          "test",
          "--check-base",
          main,
          "--rev",
          revision,
        ],
        {
          cwd: source,
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: `${scratch}${NodePath.delimiter}${process.env.PATH}`,
            T3CODE_THREAD_ID: "release-test",
            GIT_CONFIG_COUNT: "1",
            GIT_CONFIG_KEY_0: `url.${NodeURL.pathToFileURL(remote).href}.insteadOf`,
            GIT_CONFIG_VALUE_0: "https://github.com/tieo/t3code.git",
          },
          timeout: 15_000,
        },
      );
    const rejected = run(localOnly);
    NodeAssert.equal(rejected.status, 1, rejected.stderr);
    NodeAssert.match(rejected.stderr, /Could not fetch release revision/);
    NodeAssert.equal(NodeFS.readFileSync(calls, "utf8"), "");

    const accepted = run(topic);
    NodeAssert.equal(accepted.status, 0, accepted.stderr);
    NodeAssert.match(accepted.stdout, /CLI archive built .*not published/);
    NodeAssert.deepEqual(NodeFS.readFileSync(calls, "utf8").trim().split("\n").sort(), [
      "fork-archive",
      "fork-checks",
    ]);
  } finally {
    NodeFS.rmSync(scratch, { recursive: true, force: true });
  }
});
