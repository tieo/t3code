import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import { test } from "vite-plus/test";
import ci from "../../.github/scripts/ci-changes.cjs";
import selection from "./selection.cjs";

const { readWorkspace, decide } = ci;
const {
  migrationHistoryViolations,
  pairIpv6FailureIndexes,
  parseMigrationEntries,
  releaseProfile,
  selectSuites,
} = selection;

const packages = readWorkspace();
const names = packages
  .filter(
    (pkg) =>
      (pkg.hasTest || pkg.name === "@t3tools/web") &&
      pkg.name !== "@t3tools/monorepo" &&
      pkg.name !== "@t3tools/evals",
  )
  .map((pkg) => pkg.name);
const evidence = { sha: "a".repeat(40), fingerprint: "b".repeat(64), passed: names };
const web = "apps/web/src/components/zen/ZenView.tsx";
function plan(paths, receipt = evidence, workspace = packages) {
  return selectSuites(names, receipt, evidence.fingerprint, () => paths, {
    readWorkspace: () => workspace,
    decide,
  });
}

test("pair IPv6 rerun clears only the exact IPv6 case in a mixed failure list", () => {
  const failed = [
    "apps/server/src/cli/pair.test.ts > publishes an IPv6-only server through Tailscale Serve when pairing",
    "apps/server/src/cli/pair.test.ts > publishes an IPv4 server when pairing",
    "apps/server/src/cli/repair.test.ts > fixes the pair.test IPv6-only path",
  ];
  NodeAssert.deepEqual(pairIpv6FailureIndexes(failed), [0]);
  NodeAssert.deepEqual(pairIpv6FailureIndexes(failed.slice(1)), []);
  // A second IPv6-named case under a suite segment must never clear.
  NodeAssert.deepEqual(
    pairIpv6FailureIndexes([
      "t3  src/cli/pair.test.ts > t3 pair > rejects an IPv6-only invalid token",
    ]),
    [],
  );
  NodeAssert.deepEqual(pairIpv6FailureIndexes([]), []);
});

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
  const cert = "d92ef180f17c67929cd85c8d7667924d88110cd9a3411efd71963bb918068578";
  const toolchain = "a".repeat(64);
  const wrappers = { mobile: "b".repeat(64), nitro: "c".repeat(64) };
  const scripts = { mobile: "6".repeat(64), nitro: "7".repeat(64) };
  const apk = (app, over = {}) =>
    `ANDROID_APK ${JSON.stringify({
      app,
      name: `t3code-${app}-android-123.apk`,
      sha,
      sha256: "d".repeat(64),
      packageId: app === "mobile" ? "com.t3tools.t3code" : "com.t3tools.nitrotrial",
      versionCode: 123,
      versionName: "0.1.0",
      nativeCode: `'arm64-v8a', 'x86_64'`,
      certificateSha256: cert,
      toolchainSha256: toolchain,
      gradleWrapperSha256: wrappers[app],
      buildScriptSha256: scripts[app],
      ...over,
    })}`;
  const done = (of = sha) =>
    `FORK_RELEASE_ANDROID ${JSON.stringify({ sha: of, outDir: "/out/a" })}`;
  const stagedBytes = {
    "/out/a/t3code-mobile-android-123.apk": "d".repeat(64),
    "/out/a/t3code-nitro-android-123.apk": "d".repeat(64),
  };
  const reuse = (text, expected, ...stagedArg) =>
    reusableAndroid(
      text,
      sha,
      "FORK_RELEASE_ANDROID ",
      "ANDROID_APK ",
      expected,
      stagedArg.length > 0 ? stagedArg[0] : stagedBytes,
    );
  const finished = [apk("mobile"), apk("nitro"), done()].join("\n");
  const group = (mobile, nitro = apk("nitro")) => [mobile, nitro, done()].join("\n");

  NodeAssert.equal(reuse(`${finished}\n`), finished);
  NodeAssert.equal(reuse(""), undefined);
  // One app only, another commit's build, and a receipt cut short are skipped for a later one.
  NodeAssert.equal(reuse([apk("mobile"), done()].join("\n")), undefined);
  NodeAssert.equal(reuse(group(apk("mobile", { sha: "e".repeat(40) }))), undefined);
  NodeAssert.equal(reuse([apk("mobile"), apk("nitro"), done().slice(0, -5)].join("\n")), undefined);
  NodeAssert.equal(reuse([apk("mobile"), done(), finished].join("\n")), finished);
  // The same app twice, a foreign package, a missing ABI, and split versionCodes are not the
  // two signed apps of this commit, however finished the receipt looks.
  NodeAssert.equal(reuse(group(apk("mobile"), apk("mobile"))), undefined);
  NodeAssert.equal(reuse(group(apk("mobile", { packageId: "com.example.other" }))), undefined);
  NodeAssert.equal(reuse(group(apk("mobile", { nativeCode: `'arm64-v8a'` }))), undefined);
  NodeAssert.equal(reuse(group(apk("mobile"), apk("nitro", { versionCode: 124 }))), undefined);
  NodeAssert.equal(
    reuse(group(apk("mobile", { name: "t3code-mobile-android-999.apk" }))),
    undefined,
  );
  // Signing and version identity are checked exactly when the caller names them.
  const expected = { versionCode: 123, certificateSha256: cert };
  NodeAssert.equal(reuse(finished, expected), finished);
  NodeAssert.equal(
    reuse(group(apk("mobile", { certificateSha256: "e".repeat(64) })), expected),
    undefined,
  );
  NodeAssert.equal(reuse(finished, { ...expected, versionCode: 124 }), undefined);
  NodeAssert.equal(reuse(finished, { ...expected, certificateSha256: "e".repeat(64) }), undefined);
  // Toolchain identity: recorded on every APK line, equal across the pair, and pinned exactly
  // when the caller names the current tooling. Unknown tooling (null) reuses nothing.
  const tooling = { ...expected, toolchainSha256: toolchain };
  NodeAssert.equal(reuse(finished, tooling), finished);
  NodeAssert.equal(reuse(finished, { ...tooling, toolchainSha256: null }), undefined);
  NodeAssert.equal(reuse(finished, { ...tooling, toolchainSha256: "b".repeat(64) }), undefined);
  NodeAssert.equal(
    reuse(group(apk("mobile", { toolchainSha256: "b".repeat(64) })), tooling),
    undefined,
  );
  NodeAssert.equal(
    reuse(
      group(
        apk("mobile", { toolchainSha256: undefined }),
        apk("nitro", { toolchainSha256: undefined }),
      ),
    ),
    undefined,
  );
  // Staged bytes: reuse needs both files present with exactly the recorded digests.
  NodeAssert.equal(reuse(finished, tooling, {}), undefined);
  NodeAssert.equal(
    reuse(finished, tooling, { "/out/a/t3code-mobile-android-123.apk": "d".repeat(64) }),
    undefined,
  );
  NodeAssert.equal(
    reuse(finished, tooling, {
      ...stagedBytes,
      "/out/a/t3code-nitro-android-123.apk": "f".repeat(64),
    }),
    undefined,
  );
  NodeAssert.equal(reuse(finished, tooling, undefined), undefined);
  // Gradle wrapper identity is per app, recorded on each APK line and pinned from the current
  // probe. A changed distribution URL or wrapper jar for either app rebuilds, staged bytes or not.
  const probed = { ...tooling, gradleWrappers: wrappers, buildScripts: scripts };
  NodeAssert.equal(reuse(finished, probed), finished);
  NodeAssert.equal(reuse(finished, { ...probed, gradleWrappers: null }), undefined);
  NodeAssert.equal(
    reuse(finished, { ...probed, gradleWrappers: { ...wrappers, mobile: "e".repeat(64) } }),
    undefined,
  );
  NodeAssert.equal(
    reuse(finished, { ...probed, gradleWrappers: { ...wrappers, nitro: "e".repeat(64) } }),
    undefined,
  );
  NodeAssert.equal(reuse(group(apk("mobile", { gradleWrapperSha256: undefined }))), undefined);
  // Build-script identity is per app and pinned from the probe the same way wrappers are.
  NodeAssert.equal(reuse(finished, { ...probed, buildScripts: null }), undefined);
  NodeAssert.equal(
    reuse(finished, { ...probed, buildScripts: { ...scripts, mobile: "e".repeat(64) } }),
    undefined,
  );
  NodeAssert.equal(
    reuse(finished, { ...probed, buildScripts: { ...scripts, nitro: "e".repeat(64) } }),
    undefined,
  );
  NodeAssert.equal(reuse(group(apk("mobile", { buildScriptSha256: undefined }))), undefined);
  NodeAssert.equal(
    reuse(group(apk("mobile"), apk("nitro", { gradleWrapperSha256: undefined }))),
    undefined,
  );
  // A stale host stamp matching the receipt proves nothing. Only the current probe pins reuse:
  // a changed Java runtime moves the probed toolchain digest, a changed SDK/build-tools
  // revision moves it another way, and a changed wrapper moves that app's wrapper digest.
  const staleStamp = { toolchainSha256: toolchain, gradleWrappers: wrappers };
  NodeAssert.equal(staleStamp.toolchainSha256, toolchain);
  NodeAssert.equal(reuse(finished, { ...probed, toolchainSha256: "f".repeat(64) }), undefined);
  NodeAssert.equal(reuse(finished, { ...probed, toolchainSha256: "0".repeat(64) }), undefined);
  NodeAssert.equal(
    reuse(finished, { ...probed, gradleWrappers: { ...wrappers, mobile: "f".repeat(64) } }),
    undefined,
  );
});

test("staged bytes verify in each receipt's own directory, never another receipt's", () => {
  const { reusableAndroid } = selection;
  const sha = "c".repeat(40);
  const cert = "d92ef180f17c67929cd85c8d7667924d88110cd9a3411efd71963bb918068578";
  const apk = (app, wrapper) =>
    `ANDROID_APK ${JSON.stringify({
      app,
      name: `t3code-${app}-android-123.apk`,
      sha,
      sha256: "d".repeat(64),
      packageId: app === "mobile" ? "com.t3tools.t3code" : "com.t3tools.nitrotrial",
      versionCode: 123,
      versionName: "0.1.0",
      nativeCode: `'arm64-v8a', 'x86_64'`,
      certificateSha256: cert,
      toolchainSha256: "a".repeat(64),
      gradleWrapperSha256: wrapper,
      buildScriptSha256: "6".repeat(64),
    })}`;
  const group = (outDir, wrapper) =>
    [
      apk("mobile", wrapper),
      apk("nitro", wrapper),
      `FORK_RELEASE_ANDROID ${JSON.stringify({ sha, outDir })}`,
    ].join("\n");
  const first = group("/out/first", "b".repeat(64));
  const second = group("/out/missing", "e".repeat(64));
  const kept = `${first}\n${second}`;
  const expected = {
    versionCode: 123,
    certificateSha256: cert,
    toolchainSha256: "a".repeat(64),
    gradleWrappers: { mobile: "e".repeat(64), nitro: "e".repeat(64) },
    buildScripts: { mobile: "6".repeat(64), nitro: "6".repeat(64) },
  };
  const stagedFor = (outDir) => ({
    [`${outDir}/t3code-mobile-android-123.apk`]: "d".repeat(64),
    [`${outDir}/t3code-nitro-android-123.apk`]: "d".repeat(64),
  });
  const args = [kept, sha, "FORK_RELEASE_ANDROID ", "ANDROID_APK "];
  // Digests hashed from the first receipt's directory never authorize the second receipt.
  NodeAssert.equal(reusableAndroid(...args, expected, stagedFor("/out/first")), undefined);
  NodeAssert.equal(reusableAndroid(...args, expected, {}), undefined);
  // Each receipt is judged on bytes from its own directory: corrupt first, valid second wins.
  NodeAssert.equal(
    reusableAndroid(...args, expected, {
      ...stagedFor("/out/first"),
      "/out/first/t3code-mobile-android-123.apk": "f".repeat(64),
      ...stagedFor("/out/missing"),
    }),
    second,
  );
});

test("replaying captured Android receipts builds only on an identity mismatch", () => {
  const { reusableAndroid } = selection;
  const sha = "c".repeat(40);
  const cert = "d92ef180f17c67929cd85c8d7667924d88110cd9a3411efd71963bb918068578";
  const toolchain = "a".repeat(64);
  const wrappers = { mobile: "b".repeat(64), nitro: "c".repeat(64) };
  const scripts = { mobile: "6".repeat(64), nitro: "7".repeat(64) };
  const expected = {
    versionCode: 123,
    certificateSha256: cert,
    toolchainSha256: toolchain,
    gradleWrappers: wrappers,
    buildScripts: scripts,
  };
  const stagedBytes = {
    "/out/a/t3code-mobile-android-123.apk": "d".repeat(64),
    "/out/a/t3code-nitro-android-123.apk": "d".repeat(64),
  };
  const apk = (app, over = {}) =>
    `ANDROID_APK ${JSON.stringify({
      app,
      name: `t3code-${app}-android-123.apk`,
      sha,
      sha256: "d".repeat(64),
      packageId: app === "mobile" ? "com.t3tools.t3code" : "com.t3tools.nitrotrial",
      versionCode: 123,
      versionName: "0.1.0",
      nativeCode: `'arm64-v8a', 'x86_64'`,
      certificateSha256: cert,
      toolchainSha256: toolchain,
      gradleWrapperSha256: wrappers[app],
      buildScriptSha256: scripts[app],
      ...over,
    })}`;
  const finished = (mobile, nitro = apk("nitro")) =>
    [mobile, nitro, `FORK_RELEASE_ANDROID ${JSON.stringify({ sha, outDir: "/out/a" })}`].join("\n");
  const captured = {
    valid: finished(apk("mobile")),
    duplicateApp: finished(apk("mobile"), apk("mobile")),
    wrongSigning: finished(apk("mobile", { certificateSha256: "e".repeat(64) })),
    otherVersion: finished(
      apk("mobile", { versionCode: 124, name: "t3code-mobile-android-124.apk" }),
    ),
    otherCommit: finished(apk("mobile", { sha: "e".repeat(40) })),
    otherWrapper: finished(apk("mobile", { gradleWrapperSha256: "e".repeat(64) })),
    cutShort: finished(apk("mobile")).slice(0, -5),
  };
  // A fake build stands in for android.ts: it runs only where the receipt is not reusable, and
  // its own finished receipt is what a concurrent rerun then reuses.
  let builds = 0;
  const resolve = (text) =>
    reusableAndroid(text, sha, "FORK_RELEASE_ANDROID ", "ANDROID_APK ", expected, stagedBytes) ??
    (() => {
      builds += 1;
      return captured.valid;
    })();
  NodeAssert.equal(resolve(`${captured.valid}\n`), captured.valid);
  NodeAssert.equal(builds, 0);
  for (const [name, text] of Object.entries(captured)) {
    if (name !== "valid") NodeAssert.equal(resolve(`${text}\n`), captured.valid, name);
  }
  NodeAssert.equal(builds, 6);
  // The build the mismatches paid for is reused afterwards, so a racing rerun builds nothing.
  NodeAssert.equal(resolve(`${captured.valid}\n`), captured.valid);
  NodeAssert.equal(builds, 6);
});

test("the receipt identity names the staged files a reuse must verify first", () => {
  const { androidReceiptIdentity } = selection;
  const sha = "c".repeat(40);
  const cert = "d92ef180f17c67929cd85c8d7667924d88110cd9a3411efd71963bb918068578";
  const apk = (app, sha256) =>
    `ANDROID_APK ${JSON.stringify({
      app,
      name: `t3code-${app}-android-123.apk`,
      sha,
      sha256,
      packageId: app === "mobile" ? "com.t3tools.t3code" : "com.t3tools.nitrotrial",
      versionCode: 123,
      versionName: "0.1.0",
      nativeCode: `'arm64-v8a', 'x86_64'`,
      certificateSha256: cert,
      toolchainSha256: "a".repeat(64),
      gradleWrapperSha256: app === "mobile" ? "b".repeat(64) : "c".repeat(64),
      buildScriptSha256: app === "mobile" ? "6".repeat(64) : "7".repeat(64),
    })}`;
  const finished = [
    apk("mobile", "d".repeat(64)),
    apk("nitro", "e".repeat(64)),
    `FORK_RELEASE_ANDROID ${JSON.stringify({ sha, outDir: "/out/staged" })}`,
  ].join("\n");
  NodeAssert.deepEqual(
    androidReceiptIdentity(finished, sha, "FORK_RELEASE_ANDROID ", "ANDROID_APK "),
    {
      outDir: "/out/staged",
      files: [
        {
          app: "mobile",
          name: "t3code-mobile-android-123.apk",
          sha256: "d".repeat(64),
          gradleWrapperSha256: "b".repeat(64),
          buildScriptSha256: "6".repeat(64),
        },
        {
          app: "nitro",
          name: "t3code-nitro-android-123.apk",
          sha256: "e".repeat(64),
          gradleWrapperSha256: "c".repeat(64),
          buildScriptSha256: "7".repeat(64),
        },
      ],
    },
  );
  NodeAssert.equal(
    androidReceiptIdentity(finished, "f".repeat(40), "FORK_RELEASE_ANDROID ", "ANDROID_APK "),
    undefined,
  );
  NodeAssert.equal(
    androidReceiptIdentity("", sha, "FORK_RELEASE_ANDROID ", "ANDROID_APK "),
    undefined,
  );
});

test("fake workers: a same-host race builds once, a cross-worker race still duplicates", async () => {
  const { reusableAndroid } = selection;
  const sha = "c".repeat(40);
  const cert = "d92ef180f17c67929cd85c8d7667924d88110cd9a3411efd71963bb918068578";
  const expected = {
    versionCode: 123,
    certificateSha256: cert,
    toolchainSha256: "a".repeat(64),
    gradleWrappers: { mobile: "b".repeat(64), nitro: "c".repeat(64) },
    buildScripts: { mobile: "6".repeat(64), nitro: "7".repeat(64) },
  };
  const digest = (bytes) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");
  const deferred = () => {
    let resolve;
    const promise = new Promise((res) => {
      resolve = res;
    });
    return { promise, resolve };
  };
  // The per-host flock, as a promise chain: one holder at a time, waiters queue in order.
  const mutex = () => {
    let tail = Promise.resolve();
    return (fn) => {
      const run = tail.then(fn);
      tail = run.catch(() => {});
      return run;
    };
  };
  const tick = async () => {
    await Promise.resolve();
    await Promise.resolve();
  };
  function worker() {
    const store = { text: "", files: new Map(), failNext: false };
    const state = { builds: 0, events: [] };
    const build = async (gate, started) => {
      state.builds += 1;
      state.events.push("build-start");
      started.resolve();
      await gate.promise;
      if (store.failNext) {
        store.failNext = false;
        state.events.push("build-failed");
        throw new Error("fake build failed");
      }
      const lines = ["mobile", "nitro"].map((app) => {
        const name = `t3code-${app}-android-123.apk`;
        const bytes = `fake-apk:${app}:123`;
        store.files.set(name, bytes);
        return `ANDROID_APK ${JSON.stringify({
          app,
          name,
          sha,
          sha256: digest(bytes),
          packageId: app === "mobile" ? "com.t3tools.t3code" : "com.t3tools.nitrotrial",
          versionCode: 123,
          versionName: "0.1.0",
          nativeCode: `'arm64-v8a', 'x86_64'`,
          certificateSha256: cert,
          toolchainSha256: expected.toolchainSha256,
          gradleWrapperSha256: expected.gradleWrappers[app],
          buildScriptSha256: expected.buildScripts[app],
        })}`;
      });
      store.text = [
        ...lines,
        `FORK_RELEASE_ANDROID ${JSON.stringify({ sha, outDir: "/out/fake" })}`,
      ].join("\n");
      state.events.push("build-done");
      return store.text;
    };
    const resolveAndroid = (gate, started, lock) => {
      const attempt = async () => {
        const staged = Object.fromEntries(
          [...store.files].map(([name, bytes]) => [`/out/fake/${name}`, digest(bytes)]),
        );
        const reused = reusableAndroid(
          store.text,
          sha,
          "FORK_RELEASE_ANDROID ",
          "ANDROID_APK ",
          expected,
          staged,
        );
        if (reused) {
          state.events.push("reuse");
          return reused;
        }
        return build(gate, started);
      };
      return lock ? lock(attempt) : attempt();
    };
    return { store, state, resolveAndroid };
  }

  // Same host, same lock: the second caller waits for the lease, then reuses. One build.
  {
    const w = worker();
    const lock = mutex();
    const gate = deferred();
    const started = deferred();
    const first = w.resolveAndroid(gate, started, lock);
    await started.promise;
    const second = w.resolveAndroid(gate, deferred(), lock);
    await tick();
    NodeAssert.equal(w.state.builds, 1);
    gate.resolve();
    NodeAssert.equal(await second, await first);
    NodeAssert.equal(w.state.builds, 1);
    NodeAssert.deepEqual(w.state.events, ["build-start", "build-done", "reuse"]);
    // A later sequential run also reuses the staged bytes.
    await w.resolveAndroid(gate, deferred(), lock);
    NodeAssert.equal(w.state.builds, 1);
    // Corrupt staged bytes are caught by digest and rebuilt, never reused.
    w.store.files.set("t3code-mobile-android-123.apk", "corrupted");
    await w.resolveAndroid(gate, deferred(), lock);
    NodeAssert.equal(w.state.builds, 2);
    await w.resolveAndroid(gate, deferred(), lock);
    NodeAssert.equal(w.state.builds, 2);
  }

  // Cross-worker: separate stores and locks share nothing, so both build. The duplicate is
  // measured here; no existing coordination crosses hosts, so none is invented.
  {
    const a = worker();
    const b = worker();
    const gateA = deferred();
    const gateB = deferred();
    const startedA = deferred();
    const startedB = deferred();
    const pa = a.resolveAndroid(gateA, startedA, mutex());
    const pb = b.resolveAndroid(gateB, startedB, mutex());
    await Promise.all([startedA.promise, startedB.promise]);
    NodeAssert.equal(a.state.builds + b.state.builds, 2);
    gateA.resolve();
    gateB.resolve();
    await Promise.all([pa, pb]);
    NodeAssert.equal(a.state.builds + b.state.builds, 2);
  }

  // Failure recovery: a build that dies before its receipt leaves nothing to reuse, the lock
  // frees, and the next caller builds.
  {
    const w = worker();
    const lock = mutex();
    const gate = deferred();
    gate.resolve();
    w.store.failNext = true;
    await NodeAssert.rejects(w.resolveAndroid(gate, deferred(), lock), /fake build failed/);
    NodeAssert.equal(w.state.builds, 1);
    NodeAssert.equal(w.store.text, "");
    await w.resolveAndroid(gate, deferred(), lock);
    NodeAssert.equal(w.state.builds, 2);
    await w.resolveAndroid(gate, deferred(), lock);
    NodeAssert.equal(w.state.builds, 2);
  }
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

test("checks ask follows measured peaks, not its own historical asks", () => {
  const { checksMemAsk } = selection;
  const run = (peakGB, extra = {}) => ({ label: "fork-checks", peakGB, ...extra });
  // Two measured peaks at 10.4 GiB beat a stale 16 GiB ask on record.
  NodeAssert.equal(checksMemAsk([run(9), run(10.38)], [16], 12), 13);
  // One peak is not a measurement yet: recorded asks still stand.
  NodeAssert.equal(checksMemAsk([run(10.38)], [16], 12), 16);
  NodeAssert.equal(checksMemAsk([], [9, 11], 12), 11);
  NodeAssert.equal(checksMemAsk([], [], 12), 12);
  NodeAssert.equal(checksMemAsk([run(9), run(10.38)], [16], 12, 12), 12);
});

test("checks worker placement follows the computed ask unless explicitly overridden", () => {
  const { checksMemAsk, checksWorkerMem } = selection;
  const run = (peakGB, extra = {}) => ({ label: "fork-checks", peakGB, ...extra });
  // Observed inputs: measured peaks ending at 11.83 GiB print a 15 GiB ask.
  const ask = checksMemAsk([run(10.38), run(11.83)], [], 12, 23);
  NodeAssert.equal(ask, 15);
  // No override: the submitted placement is the printed ask, not the plain 8 GiB default
  // validate-only used to submit under it.
  NodeAssert.equal(checksWorkerMem({ asksChecks: ask }), 15);
  // Explicit overrides still win, check-mem before mem.
  NodeAssert.equal(checksWorkerMem({ asksChecks: ask, mem: "6" }), "6");
  NodeAssert.equal(checksWorkerMem({ asksChecks: ask, mem: "6", checkMem: "9" }), "9");
});

test("checks ask keeps its floor across tiny-diff streaks and recovers from cap-hit OOMs", () => {
  // state:svc.capacity=room,memory-full
  const { checksMemAsk, stepMem } = selection;
  const checkRun = (peakGB, extra = {}) => ({ label: "fork-checks-2828e3e", peakGB, ...extra });

  // Seven small single-file releases (1.44 to 1.89 GiB) must not drop the ask to 2.5 GiB.
  const tinyStreak = [1.51, 1.44, 1.67, 1.67, 1.88, 1.89, 1.47].map((peak) => checkRun(peak));
  NodeAssert.equal(checksMemAsk(tinyStreak, [12], 12), 8);
  // A smaller batch slice ceiling still caps the floor.
  NodeAssert.equal(checksMemAsk(tinyStreak, [12], 12, 6), 6);

  // Five small runs do not push a recent 9.29 GiB peak out of the 10-run checks window.
  NodeAssert.equal(checksMemAsk([checkRun(9.29), ...tinyStreak.slice(0, 5)], [], 12), 12);

  // A run that died at its 3.75 GiB cgroup cap must not be treated as a 3.75 GiB peak.
  const capped = checkRun(3.75, { memoryLimitGiB: 3.75, code: 1 });
  NodeAssert.equal(checksMemAsk([checkRun(1.88), capped], [], 12), 12);
  // An explicit job OOM jumps back to at least fallback even with only one record.
  NodeAssert.equal(
    checksMemAsk([checkRun(2.9, { memoryLimitGiB: 3.75, code: 137, oomScope: "job" })], [5], 12),
    12,
  );
  // A run that succeeded right under its cap is a valid peak, not a cap-hit failure.
  NodeAssert.equal(
    stepMem(
      [
        { label: "fork-archive", peakGB: 5, memoryLimitGiB: 8, code: 0 },
        { label: "fork-archive", peakGB: 5.8, memoryLimitGiB: 6, code: 0 },
      ],
      "archive",
      8,
    ),
    7.5,
  );
  // Another release step hitting its cgroup cap escalates past the hit cap.
  NodeAssert.equal(
    stepMem(
      [
        { label: "fork-archive", peakGB: 5, code: 0 },
        { label: "fork-archive", peakGB: 11.9, memoryLimitGiB: 12, code: 137 },
      ],
      "archive",
      8,
    ),
    15,
  );
});

test("a step asks a GiB less than its batch slice holds at most", () => {
  const { askCeiling } = selection;
  NodeAssert.equal(askCeiling("15032385536\n"), 13);
  NodeAssert.equal(askCeiling("infinity"), Number.POSITIVE_INFINITY);
  NodeAssert.equal(askCeiling(""), Number.POSITIVE_INFINITY);
});

test("checks CPU ask scales up to the batch slice quota without exceeding it", () => {
  const { cpuAskCeiling, checksCpuAsk } = selection;
  NodeAssert.equal(cpuAskCeiling("12s\n"), 12);
  NodeAssert.equal(cpuAskCeiling("6s"), 6);
  NodeAssert.equal(cpuAskCeiling("1500ms"), 1);
  NodeAssert.equal(cpuAskCeiling("1min 30s"), 90);
  NodeAssert.equal(cpuAskCeiling("infinity"), Number.POSITIVE_INFINITY);
  NodeAssert.equal(cpuAskCeiling(""), Number.POSITIVE_INFINITY);

  // A 12-core batch slice gets 12; a 6-core slice stays capped at 6.
  NodeAssert.equal(checksCpuAsk(cpuAskCeiling("12s"), 12, 8), 12);
  NodeAssert.equal(checksCpuAsk(cpuAskCeiling("24s"), 12, 8), 12);
  NodeAssert.equal(checksCpuAsk(cpuAskCeiling("6s"), 12, 8), 6);
  NodeAssert.equal(checksCpuAsk(cpuAskCeiling("infinity"), 12, 8), 8);
  // The fast profile passes a cap and fallback of 6: admission against typical free room.
  NodeAssert.equal(checksCpuAsk(cpuAskCeiling("12s"), 6, 6), 6);
  NodeAssert.equal(checksCpuAsk(cpuAskCeiling("infinity"), 6, 6), 6);
  NodeAssert.equal(checksCpuAsk(cpuAskCeiling("6s"), 6, 6), 6);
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

test("release coalescing cancels ancestors and diverged revs, never from off-main revs", () => {
  const { releaseUnitRev, shouldCancelSupersededRelease } = selection;
  const decide = (over) =>
    shouldCancelSupersededRelease({
      sameRev: false,
      otherIsAncestorOfNew: false,
      otherIsAncestorOfMain: true,
      newIsAncestorOfMain: true,
      ...over,
    });
  NodeAssert.equal(decide({}), false);
  NodeAssert.equal(decide({ otherIsAncestorOfNew: true }), true);
  NodeAssert.equal(decide({ otherIsAncestorOfMain: false }), true);
  NodeAssert.equal(decide({ sameRev: true, otherIsAncestorOfNew: true }), false);
  NodeAssert.equal(decide({ newIsAncestorOfMain: false, otherIsAncestorOfNew: true }), false);
  NodeAssert.equal(decide({ newIsAncestorOfMain: false, otherIsAncestorOfMain: false }), false);
  NodeAssert.deepEqual(releaseUnitRev("fork-release-6f1f37f.service"), {
    kind: "release",
    short: "6f1f37f",
    trial: false,
    priority: "normal",
  });
  NodeAssert.deepEqual(releaseUnitRev("fork-release-connector-abc1234.service"), {
    kind: "connector",
    short: "abc1234",
    trial: false,
    priority: "normal",
  });
  NodeAssert.equal(releaseUnitRev("fork-release-79b818b-fast-trial.service")?.trial, true);
  NodeAssert.equal(releaseUnitRev("fork-release-79b818b-p0.service")?.priority, "p0");
  NodeAssert.equal(releaseUnitRev("fork-release-79b818b-safe-p0-trial.service")?.priority, "p0");
  NodeAssert.equal(releaseUnitRev("session-watch.service"), null);
  NodeAssert.equal(releaseUnitRev("fork-release-notasha.service"), null);
});

test("a CLI-only successor cannot cancel an ancestor with Android delivery pending", () => {
  const { androidDeliveryPending, shouldCancelSupersededRelease } = selection;
  const published =
    'FORK_RELEASE_RESULT {"tag":"fork-v1-ef8b34b","published":true}\n[fork-release] Attaching Android APKs…';
  const delivered = `${published}\nFORK_RELEASE_ANDROID {"tag":"fork-v1-ef8b34b","skipped":false}`;
  const deliberatelySkipped = `${published}\n[fork-release] Skipping Android APKs (no mobile inputs changed since fork-v0).`;
  NodeAssert.equal(androidDeliveryPending(published), true);
  NodeAssert.equal(androidDeliveryPending(delivered), false);
  NodeAssert.equal(androidDeliveryPending(deliberatelySkipped), false);
  NodeAssert.equal(androidDeliveryPending("gate still running"), false);
  NodeAssert.equal(androidDeliveryPending(undefined), false);

  // Regression (ef8b34b, 2026-12-24): ancestor published its CLI and was
  // still building APKs when a --skip-android / unchanged-mobile-inputs
  // successor cancelled it, losing the Android delivery entirely.
  const decide = (over) =>
    shouldCancelSupersededRelease({
      sameRev: false,
      otherIsAncestorOfNew: true,
      otherIsAncestorOfMain: true,
      newIsAncestorOfMain: true,
      ...over,
    });
  NodeAssert.equal(decide({ otherAndroidPending: true, newCliOnly: true }), false);
  // A successor that will build Android itself may supersede as before…
  NodeAssert.equal(decide({ otherAndroidPending: true, newCliOnly: false }), true);
  // …and so may a CLI-only successor when nothing Android-side is pending.
  NodeAssert.equal(decide({ otherAndroidPending: false, newCliOnly: true }), true);
  NodeAssert.equal(decide({}), true);
});

test("priority variants of one rev are the same publication across hosts", () => {
  const { publicationKey } = selection;
  // The 62d2d2d/db43a7c repro: -p0 and normal units for one rev ran at once.
  NodeAssert.equal(
    publicationKey("fork-release-db43a7c.service"),
    publicationKey("fork-release-db43a7c-p0.service"),
  );
  NodeAssert.equal(
    publicationKey("fork-release-62d2d2d-p0.service"),
    publicationKey("fork-release-62d2d2d.service"),
  );
  NodeAssert.equal(
    publicationKey("fork-release-connector-abc1234-p0.service"),
    publicationKey("fork-release-connector-abc1234.service"),
  );
  NodeAssert.equal(
    publicationKey("fork-release-62d2d2d-safe-p0-trial.service"),
    publicationKey("fork-release-62d2d2d-safe-trial.service"),
  );
  // Profile, rev, kind and trial-ness still distinguish publications.
  NodeAssert.notEqual(
    publicationKey("fork-release-62d2d2d.service"),
    publicationKey("fork-release-62d2d2d-safe.service"),
  );
  NodeAssert.notEqual(
    publicationKey("fork-release-62d2d2d.service"),
    publicationKey("fork-release-db43a7c.service"),
  );
  NodeAssert.notEqual(
    publicationKey("fork-release-62d2d2d.service"),
    publicationKey("fork-release-connector-62d2d2d.service"),
  );
  NodeAssert.notEqual(
    publicationKey("fork-release-62d2d2d-trial.service"),
    publicationKey("fork-release-62d2d2d.service"),
  );
  NodeAssert.equal(publicationKey("session-watch.service"), undefined);
  NodeAssert.equal(publicationKey(undefined), undefined);
});

test("a stale starter is blocked only by a newer descendant on main", () => {
  const { isStaleReleaseStarter } = selection;
  const decide = (over) =>
    isStaleReleaseStarter({
      sameRev: false,
      newIsAncestorOfOther: true,
      otherIsAncestorOfMain: true,
      ...over,
    });
  NodeAssert.equal(decide({}), true);
  NodeAssert.equal(decide({ sameRev: true }), false);
  NodeAssert.equal(decide({ newIsAncestorOfOther: false }), false);
  NodeAssert.equal(decide({ otherIsAncestorOfMain: false }), false);
});

test("p0 builds preempt queued lower-priority jobs, never running ones", () => {
  const { pendingReleaseJobsToCancel, releasePriority, shouldPreemptPendingReleaseJob } = selection;
  NodeAssert.equal(releasePriority(undefined), "normal");
  NodeAssert.equal(releasePriority("p0"), "p0");
  NodeAssert.throws(() => releasePriority("urgent"), /--priority/);
  const preempt = (over) =>
    shouldPreemptPendingReleaseJob({
      state: "pending",
      otherPriority: "normal",
      newPriority: "p0",
      superseded: false,
      ...over,
    });
  NodeAssert.equal(preempt({}), true);
  NodeAssert.equal(preempt({ state: "queued" }), true);
  NodeAssert.equal(preempt({ state: "running" }), false);
  NodeAssert.equal(preempt({ otherPriority: "p0" }), false);
  NodeAssert.equal(preempt({ newPriority: "normal" }), false);
  NodeAssert.equal(preempt({ newPriority: "normal", superseded: true }), true);
  NodeAssert.equal(preempt({ state: "running", superseded: true }), false);

  const sha = "a".repeat(40);
  const job = (over) => ({
    id: "job1",
    label: "fork-checks",
    state: "pending",
    priority: "release",
    cmd: `remote-run --label fork-checks -- node tool/release.ts build --sha ${sha}`,
    ...over,
  });
  NodeAssert.deepEqual(pendingReleaseJobsToCancel([job({})], { newPriority: "p0" }), ["job1"]);
  NodeAssert.deepEqual(pendingReleaseJobsToCancel([job({})], {}), []);
  NodeAssert.deepEqual(
    pendingReleaseJobsToCancel([job({ state: "running" })], { newPriority: "p0" }),
    [],
  );
  NodeAssert.deepEqual(
    pendingReleaseJobsToCancel([job({ priority: "p0" })], { newPriority: "p0" }),
    [],
  );
  NodeAssert.deepEqual(pendingReleaseJobsToCancel([job({})], { supersededShas: [sha] }), ["job1"]);
  NodeAssert.deepEqual(
    pendingReleaseJobsToCancel([job({ label: "nix build", priority: "release" })], {
      newPriority: "p0",
    }),
    [],
  );
  NodeAssert.deepEqual(pendingReleaseJobsToCancel(undefined, { newPriority: "p0" }), []);
});

test("queued systemd jobs for release units are listed for cancellation", () => {
  const { systemdJobsForUnits } = selection;
  NodeAssert.deepEqual(
    systemdJobsForUnits(
      "42 fork-release-a71ead5.service start waiting\n43 other.service start running\n\n44 fork-release-6f1f37f.service restart waiting",
    ),
    [
      { id: "42", unit: "fork-release-a71ead5.service" },
      { id: "44", unit: "fork-release-6f1f37f.service" },
    ],
  );
  NodeAssert.deepEqual(systemdJobsForUnits(""), []);
});

test("gate failures classify as red (named files) or flake (retry once)", () => {
  const { classifyGateFailure, lastGateFailure } = selection;
  const summary = (lines) => `check:changed summary\n${lines.join("\n")}`;
  const red = classifyGateFailure({
    exitCode: 1,
    logText: [
      summary(["  FAIL  test  12.30s", "  PASS  typecheck  3.00s"]),
      "FAIL apps/web/src/components/ChatView.test.tsx > queue settles",
      "AssertionError: expected 1 to be 2",
    ].join("\n"),
  });
  NodeAssert.equal(red.kind, "red");
  NodeAssert.equal(red.retry, false);
  NodeAssert.deepEqual(red.files, ["apps/web/src/components/ChatView.test.tsx"]);
  NodeAssert.deepEqual(red.steps, ["test: FAIL 12.30s"]);

  const flakeTimeout = classifyGateFailure({
    exitCode: 1,
    logText: summary(["  TIMEOUT  test  120.00s"]),
  });
  NodeAssert.equal(flakeTimeout.kind, "flake");
  NodeAssert.equal(flakeTimeout.retry, true);

  const flakeQueue = classifyGateFailure({
    exitCode: 75,
    logText: "the heavy host's heavy-queue had no room for 90 minutes; nothing was built",
  });
  NodeAssert.equal(flakeQueue.kind, "flake");

  const flakeOom = classifyGateFailure({ exitCode: 137, logText: "Killed process 123 (vp)" });
  NodeAssert.equal(flakeOom.kind, "flake");

  // A FAIL alongside a timeout is a real red: stop and name it.
  const mixed = classifyGateFailure({
    exitCode: 1,
    logText: summary(["  FAIL  lint  1.00s", "  TIMEOUT  test  120.00s"]),
  });
  NodeAssert.equal(mixed.kind, "red");
  NodeAssert.equal(mixed.retry, false);

  const unknown = classifyGateFailure({ exitCode: 1, logText: "something odd happened" });
  NodeAssert.equal(unknown.kind, "unknown");
  NodeAssert.equal(unknown.retry, false);

  const published = `FORK_GATE_FAILURE ${JSON.stringify(red)}\nnoise\n`;
  NodeAssert.equal(lastGateFailure(published)?.kind, "red");
  NodeAssert.equal(lastGateFailure("no taxonomy here"), undefined);
});

test("a launcher unit named fork-release-<rev> collides and must not self-follow", () => {
  const { releaseUnitCollision, systemdUnitFromCgroup } = selection;
  // cgroup v2, the process's own unit is the innermost segment.
  NodeAssert.equal(
    systemdUnitFromCgroup(
      "0::/user.slice/user-1001.slice/user@1001.service/app.slice/fork-release-84ebdbf.service",
    ),
    "fork-release-84ebdbf.service",
  );
  // cgroup v1 multi-controller lines naming a scope.
  NodeAssert.equal(
    systemdUnitFromCgroup(
      "12:cpu,cpuacct:/user.slice/user-1001.slice/user@1001.service/fork-release-84ebdbf.scope\n0::/user.slice/fork-release-84ebdbf.scope",
    ),
    "fork-release-84ebdbf.scope",
  );
  NodeAssert.equal(
    systemdUnitFromCgroup("0::/user.slice/user-1001.slice/session-3.scope"),
    "session-3.scope",
  );
  NodeAssert.equal(systemdUnitFromCgroup("0::/"), undefined);
  NodeAssert.equal(systemdUnitFromCgroup(""), undefined);
  NodeAssert.equal(systemdUnitFromCgroup(undefined), undefined);

  // The stall: launcher unit fork-release-<rev> invokes release.ts, which would
  // spawn/follow fork-release-<rev> — itself. Collision => run in-process.
  NodeAssert.equal(
    releaseUnitCollision("fork-release-84ebdbf.service", "fork-release-84ebdbf"),
    true,
  );
  NodeAssert.equal(
    releaseUnitCollision("fork-release-84ebdbf.scope", "fork-release-84ebdbf.service"),
    true,
  );
  NodeAssert.equal(
    releaseUnitCollision("fork-release-53531f5-launch.service", "fork-release-53531f5"),
    false,
  );
  NodeAssert.equal(
    releaseUnitCollision("fork-release-84ebdbf.service", "fork-release-84ebdbf-safe"),
    false,
  );
  NodeAssert.equal(releaseUnitCollision(undefined, "fork-release-84ebdbf"), false);
  NodeAssert.equal(releaseUnitCollision("session-3.scope", "fork-release-84ebdbf"), false);
});

test("a checkout predating the serializer refuses to launch, with evidence", () => {
  const { RELEASER_SERIALIZER_VERSION, serializerCapabilityReason } = selection;
  const head = "f".repeat(40);
  // Capability, not commit ancestry: rebased main carries the serializer
  // under rewritten ids, so any HEAD with the capability may launch.
  NodeAssert.equal(
    serializerCapabilityReason({
      headRev: head,
      serializerVersion: RELEASER_SERIALIZER_VERSION,
      hasSupersede: true,
    }),
    undefined,
  );
  // A predating checkout (no capability version in its selection.cjs, the
  // 17:58:02 stale launch shape) refuses, as does version without the
  // supersede capability or an unresolvable HEAD.
  NodeAssert.match(
    serializerCapabilityReason({ headRev: head, serializerVersion: undefined, hasSupersede: true }),
    /predates the releaser serializer \(capability absent\)/,
  );
  NodeAssert.match(
    serializerCapabilityReason({ headRev: head, serializerVersion: 0, hasSupersede: true }),
    /capability absent/,
  );
  NodeAssert.match(
    serializerCapabilityReason({
      headRev: head,
      serializerVersion: RELEASER_SERIALIZER_VERSION,
      hasSupersede: false,
    }),
    /supersede capability missing/,
  );
  NodeAssert.match(
    serializerCapabilityReason({
      headRev: undefined,
      serializerVersion: RELEASER_SERIALIZER_VERSION,
      hasSupersede: true,
    }),
    /cannot resolve/,
  );
});

test("Cards/migration admission passes the proven tree and refuses regressed candidates", () => {
  const { cardsAdmissionReason } = selection;
  const good = {
    "apps/web/src/components/chat/AttentionDeck.tsx": "cardsDeckAtom(scope, filter)",
    "apps/mobile/src/features/threads/CardsScreen.tsx": "cardsDeckAtom(scope, filter)",
    "apps/mobile-nitro/src/features/thread/CardsScreen.tsx":
      'cardsDeckAtom(scope, filter) chooseThreadSnooze(card.thread, presets, m) <View layout={{ flex: 1, overflow: "hidden" }}>',
    "apps/mobile-nitro/src/features/thread/RequestCards.tsx":
      "<KeyboardInset layout={{ flex: 1, gap: 8 }}>",
    "apps/server/src/persistence/Migrations.ts":
      "210_BackgroundCommandPayloadOuterGuard 211_BackgroundCommandIndexJsonValid 212_CardReviewJournal",
  };
  NodeAssert.equal(cardsAdmissionReason(good), undefined);
  // cf617b0 shape: no filter argument, direct indefinite snooze, no
  // chooseThreadSnooze, migrations ending at a renumbered 208.
  const regressed = {
    ...good,
    "apps/web/src/components/chat/AttentionDeck.tsx":
      "cardsDeckAtom(scope) INDEFINITE_SNOOZE_UNTIL",
    "apps/mobile-nitro/src/features/thread/CardsScreen.tsx": "cardsDeckAtom(scope, filter)",
    "apps/server/src/persistence/Migrations.ts": "208_BackgroundCommandIndexJsonValid",
  };
  NodeAssert.match(cardsAdmissionReason(regressed), /does not pass filter/);
  const noPickers = {
    ...good,
    "apps/mobile-nitro/src/features/thread/CardsScreen.tsx": "cardsDeckAtom(scope, filter)",
  };
  NodeAssert.match(cardsAdmissionReason(noPickers), /chooseThreadSnooze/);
  // 17d07f87f72 shape: IME inset present, preview clip missing.
  const noClip = {
    ...good,
    "apps/mobile-nitro/src/features/thread/CardsScreen.tsx":
      "cardsDeckAtom(scope, filter) chooseThreadSnooze(card.thread, presets, m)",
  };
  NodeAssert.match(cardsAdmissionReason(noClip), /overflow: "hidden"/);
  // e534a46 shape: neither the keyboard inset footer nor the clip.
  const noInset = { ...good, "apps/mobile-nitro/src/features/thread/RequestCards.tsx": "" };
  NodeAssert.match(cardsAdmissionReason(noInset), /KeyboardInset/);
  const wrongOrder = {
    ...good,
    "apps/server/src/persistence/Migrations.ts":
      "212_CardReviewJournal 211_BackgroundCommandIndexJsonValid 210_BackgroundCommandPayloadOuterGuard",
  };
  NodeAssert.match(cardsAdmissionReason(wrongOrder), /out of canonical order/);
  NodeAssert.match(cardsAdmissionReason({}), /does not pass filter/);
});

test("android attach skips matches, uploads only missing, sums last", async () => {
  const { attachAndroidAssets, androidAttachPlan } = selection;
  const expected = {
    "t3code-mobile-android-1.apk": "a".repeat(64),
    "t3code-nitro-android-1.apk": "b".repeat(64),
    "apks.json": "c".repeat(64),
  };
  // Partial rerun: one APK published, the rest missing.
  NodeAssert.deepEqual(
    androidAttachPlan({ "t3code-mobile-android-1.apk": `sha256:${"a".repeat(64)}` }, expected),
    {
      upload: ["t3code-nitro-android-1.apk", "apks.json"],
      skip: ["t3code-mobile-android-1.apk"],
    },
  );
  const calls = [];
  const partial = await attachAndroidAssets({
    existingDigests: {
      "t3code-mobile-android-1.apk": `sha256:${"a".repeat(64)}`,
      SHA256SUMS: `sha256:${"0".repeat(64)}`,
    },
    expectedDigests: expected,
    sumsDigest: "d".repeat(64),
    uploadAssets: async (names) => calls.push(["assets", ...names]),
    uploadSums: async () => calls.push(["sums"]),
  });
  NodeAssert.deepEqual(partial, {
    uploaded: ["t3code-nitro-android-1.apk", "apks.json"],
    skipped: ["t3code-mobile-android-1.apk"],
    sumsUpdated: true,
  });
  NodeAssert.deepEqual(calls, [["assets", "t3code-nitro-android-1.apk", "apks.json"], ["sums"]]);
});

test("android attach rejects a digest conflict before any write", async () => {
  const { attachAndroidAssets } = selection;
  const calls = [];
  await NodeAssert.rejects(
    attachAndroidAssets({
      existingDigests: { "t3code-mobile-android-1.apk": `sha256:${"9".repeat(64)}` },
      expectedDigests: { "t3code-mobile-android-1.apk": "a".repeat(64) },
      sumsDigest: "d".repeat(64),
      uploadAssets: async (names) => calls.push(["assets", ...names]),
      uploadSums: async () => calls.push(["sums"]),
    }),
    /does not match the built/,
  );
  NodeAssert.deepEqual(calls, []);
});

test("mergeSumsEntries preserves published entries and refuses conflicts", () => {
  const { mergeSumsEntries } = selection;
  const archive = { name: "t3-1.0-linux-x64.tar.gz", sha256: "a".repeat(64) };
  const apk = { name: "app.apk", sha256: "b".repeat(64) };
  const manifest = { name: "apks.json", sha256: "c".repeat(64) };
  const archiveLine = `${archive.sha256}  ${archive.name}`;
  const extraLine = `${"e".repeat(64)}  notes.txt`;
  // Unrelated published entries survive verbatim; missing entries append.
  NodeAssert.equal(
    mergeSumsEntries(`${archiveLine}\n${extraLine}\n`, [archive, apk, manifest]),
    `${archiveLine}\n${extraLine}\n${apk.sha256}  app.apk\n${manifest.sha256}  apks.json\n`,
  );
  // Archive-only published sums (fresh publish) gain the Android entries.
  NodeAssert.equal(
    mergeSumsEntries(`${archiveLine}\n`, [archive, apk]),
    `${archiveLine}\n${apk.sha256}  app.apk\n`,
  );
  // Complete published sums are returned unchanged.
  const complete = `${archiveLine}\n${apk.sha256}  app.apk\n`;
  NodeAssert.equal(mergeSumsEntries(complete, [archive, apk]), complete);
  // No published sums yet: expected entries only.
  NodeAssert.equal(
    mergeSumsEntries("", [archive, apk]),
    `${archiveLine}\n${apk.sha256}  app.apk\n`,
  );
  // Digest conflict for an expected entry refuses before any overwrite.
  NodeAssert.throws(
    () => mergeSumsEntries(`${"9".repeat(64)}  app.apk\n`, [apk]),
    /does not match the built/,
  );
  // Malformed or duplicated-conflicting published lines refuse too.
  NodeAssert.throws(() => mergeSumsEntries("not-a-checksum-line\n", [apk]), /malformed/);
  NodeAssert.throws(
    () => mergeSumsEntries(`${apk.sha256}  app.apk\n${"9".repeat(64)}  app.apk\n`, [apk]),
    /conflicting entries/,
  );
});

test("android attach complete rerun writes nothing", async () => {
  const { attachAndroidAssets } = selection;
  const expected = { "t3code-mobile-android-1.apk": "a".repeat(64), "apks.json": "c".repeat(64) };
  const calls = [];
  const complete = await attachAndroidAssets({
    existingDigests: {
      "t3code-mobile-android-1.apk": `sha256:${"a".repeat(64)}`,
      "apks.json": `sha256:${"c".repeat(64)}`,
      SHA256SUMS: `sha256:${"d".repeat(64)}`,
    },
    expectedDigests: expected,
    sumsDigest: "d".repeat(64),
    uploadAssets: async (names) => calls.push(["assets", ...names]),
    uploadSums: async () => calls.push(["sums"]),
  });
  NodeAssert.deepEqual(complete, {
    uploaded: [],
    skipped: ["t3code-mobile-android-1.apk", "apks.json"],
    sumsUpdated: false,
  });
  NodeAssert.deepEqual(calls, []);
});

test("migration history check parses entries and fails on a renumbered id", () => {
  const source = `
  [183, "RemoteResultIndex", () => import("./Migrations/183_RemoteResultIndex.ts")],
  [184, "ModelRequests", () => import("./Migrations/184_ModelRequests.ts")],
  [
    185,
    "RunProviderInstanceIndex",
    () => import("./Migrations/185_RunProviderInstanceIndex.ts"),
  ],`;
  const previous = parseMigrationEntries(source);
  NodeAssert.deepEqual(previous, [
    [183, "RemoteResultIndex"],
    [184, "ModelRequests"],
    [185, "RunProviderInstanceIndex"],
  ]);
  // The e035537 shape: 184 reused for a new migration, ModelRequests moved to 192.
  const renumbered = [
    ...previous.filter(([id]) => id !== 184),
    [184, "DeletedThreadIndex"],
    [192, "ModelRequests"],
  ];
  NodeAssert.deepEqual(migrationHistoryViolations(previous, renumbered), [
    "184_ModelRequests (candidate: DeletedThreadIndex)",
  ]);
  // A dropped recorded migration fails too; an appended one passes.
  NodeAssert.deepEqual(migrationHistoryViolations(previous, previous.slice(0, 2)), [
    "185_RunProviderInstanceIndex (candidate: missing)",
  ]);
  NodeAssert.deepEqual(migrationHistoryViolations(previous, [...previous, [194, "NewIndex"]]), []);
});

test("lane probe parses prerequisites and eligibility requires all three", () => {
  const ready = selection.parseLaneProbe(
    "NODE_MAJOR=26\nPODMAN=/etc/t3-build/bin/podman\nEVIDENCE=yes\n",
  );
  NodeAssert.deepEqual(ready, { node24: true, podman: true, evidence: true });
  const cold = selection.parseLaneProbe("NODE_MAJOR=22\nPODMAN=none\nEVIDENCE=no\n");
  NodeAssert.deepEqual(cold, { node24: false, podman: false, evidence: false });
  NodeAssert.deepEqual(
    selection.laneEligibleHosts([
      { host: "worker-a", ...ready },
      { host: "worker-c", ...cold },
      { host: "worker-b", ...ready },
    ]),
    ["worker-a", "worker-b"],
  );
});

test("lane submission moves only checks/archive with at least two eligible hosts", () => {
  NodeAssert.deepEqual(
    selection.laneSubmission({
      kind: "checks",
      preferredHost: "worker-a",
      eligibleHosts: ["worker-a", "worker-b"],
    }),
    { host: "worker-a", stay: false },
  );
  NodeAssert.deepEqual(
    selection.laneSubmission({
      kind: "archive",
      preferredHost: "worker-a",
      eligibleHosts: ["worker-b"],
    }),
    { host: "worker-b", stay: true },
  );
  NodeAssert.deepEqual(
    selection.laneSubmission({
      kind: "browser",
      preferredHost: "worker-a",
      eligibleHosts: ["worker-a", "worker-b"],
    }),
    { host: "worker-a", stay: true },
  );
  NodeAssert.deepEqual(
    selection.laneSubmission({
      kind: "android",
      preferredHost: "worker-a",
      eligibleHosts: ["worker-a", "worker-b"],
    }),
    { host: "worker-a", stay: true },
  );
  NodeAssert.deepEqual(
    selection.laneSubmission({ kind: "checks", preferredHost: "worker-a", eligibleHosts: [] }),
    { host: "worker-a", stay: true },
  );
  // Queue bound: movable lanes omit --queue-minutes so remote-run hopping
  // engages (a caller bound pins the job); pinned lanes keep the bound as
  // the named-host affinity control.
  NodeAssert.equal(selection.laneQueueMinutes({ host: "worker-a", stay: false }, 90), null);
  NodeAssert.equal(selection.laneQueueMinutes({ host: "worker-a", stay: true }, 90), 90);
  NodeAssert.equal(
    selection.laneQueueMinutes(
      selection.laneSubmission({
        kind: "browser",
        preferredHost: "worker-a",
        eligibleHosts: ["worker-a", "worker-b"],
      }),
      90,
    ),
    90,
  );
});

test("lane actual host parses the last remote-run placement", () => {
  NodeAssert.equal(
    selection.laneActualHost(
      "remote-run: on worker-a in /tmp/x\nremote-run: on worker-b in /tmp/y\n",
      "worker-a",
    ),
    "worker-b",
  );
  NodeAssert.equal(selection.laneActualHost("no placement\n", "worker-c"), "worker-c");
});

test("archive download hosts try the lane host, then the control host, then eligible peers", () => {
  NodeAssert.deepEqual(
    selection.archiveDownloadHosts("worker-b", "worker-a", ["worker-a", "worker-c", "worker-b"]),
    ["worker-b", "worker-a", "worker-c"],
  );
  NodeAssert.deepEqual(selection.archiveDownloadHosts(undefined, "worker-a", []), ["worker-a"]);
});

test("live migration entries parse id and name pairs only", () => {
  NodeAssert.deepEqual(
    selection.parseLiveMigrationEntries(
      "209\tSubagentThreadIndex\nnot a row\n210\tBackgroundCommandPayloadOuterGuard\n",
    ),
    [
      [209, "SubagentThreadIndex"],
      [210, "BackgroundCommandPayloadOuterGuard"],
    ],
  );
});

test("publicationBegun marks the first public release operation", () => {
  NodeAssert.equal(selection.publicationBegun("building lanes"), false);
  NodeAssert.equal(selection.publicationBegun("Publishing fork-x with gh release create"), true);
  NodeAssert.equal(selection.publicationBegun("Reusing published fork-x: target matches"), true);
  NodeAssert.equal(selection.publicationBegun("Publishing Android assets for fork-x"), true);
});

test("pendingForkLaneIds selects only pending lanes of the revision", () => {
  const jobs = [
    { state: "pending", label: "fork-archive-abc1234", id: "lane1" },
    { state: "running", label: "fork-archive-abc1234", id: "lane2" },
    { state: "pending", label: "fork-android-def5678", id: "lane3" },
    { state: "pending", label: "other-work", id: "lane4" },
  ];
  NodeAssert.deepEqual(selection.pendingForkLaneIds(jobs, "abc1234"), ["lane1"]);
  NodeAssert.deepEqual(selection.pendingForkLaneIds(undefined, "abc1234"), []);
});

test("detached release unit inherits the peer and priority env", () => {
  NodeAssert.ok(selection.DETACHED_ENV_NAMES.includes("T3_RELEASE_PEER_HOSTS"));
  NodeAssert.ok(selection.DETACHED_ENV_NAMES.includes("REMOTE_RUN_PRIORITY"));
});

// state:svc.concurrency=pid-alive,pid-dead-recent,pid-dead-quiet,mtime-unknown
test("workspaceReapable needs a dead pid and a quiet workspace", () => {
  const now = 10 * selection.WORKSPACE_QUIET_MS;
  const quiet = now - selection.WORKSPACE_QUIET_MS;
  // Live owner: never reapable, however old the files look.
  NodeAssert.equal(
    selection.workspaceReapable({ pidAlive: true, newestMtimeMs: 0, nowMs: now }),
    false,
  );
  // Owner in another pid namespace: pid invisible here, but files still
  // change under a running install, so the workspace stays.
  NodeAssert.equal(
    selection.workspaceReapable({ pidAlive: false, newestMtimeMs: now - 1000, nowMs: now }),
    false,
  );
  // Dead owner and quiet for the whole window: reapable.
  NodeAssert.equal(
    selection.workspaceReapable({ pidAlive: false, newestMtimeMs: quiet, nowMs: now }),
    true,
  );
  // Unknown newest mtime fails closed.
  NodeAssert.equal(
    selection.workspaceReapable({ pidAlive: false, newestMtimeMs: null, nowMs: now }),
    false,
  );
  NodeAssert.equal(selection.workspaceReapable({ pidAlive: false, nowMs: now }), false);
  NodeAssert.equal(selection.workspaceReapable(undefined), false);
});

test("archive cache key binds tree lockfile and version", () => {
  const tree = "a".repeat(40);
  const lockfile = "b".repeat(40);
  NodeAssert.equal(
    selection.archiveCacheKeyParts({ tree, lockfile, version: "0.1.19" }),
    ["cli-archive-v1", tree, lockfile, "0.1.19"].join("\n"),
  );
  NodeAssert.throws(() =>
    selection.archiveCacheKeyParts({ tree: "short", lockfile, version: "0.1.19" }),
  );
  NodeAssert.throws(() => selection.archiveCacheKeyParts({ tree, lockfile, version: "" }));
});
