import * as NodeChildProcess from "node:child_process";
import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { test } from "vite-plus/test";
import admission from "./android-admission.cjs";

const hash = (bytes) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");
const inputs = ["worker-a", "a".repeat(40), "/bin/node", false, [hash("tool")]];
const fixture = ["mobile", "nitro"].map((app) => ({ app, sha256: hash(app) }));
const receipt = [
  ...fixture.map((apk) => "ANDROID_APK " + JSON.stringify(apk)),
  "FORK_RELEASE_ANDROID {}",
].join("\n");

test("concurrent staged Android submissions share one lease and verify independently", async () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "android-admission-"));
  const running = new Set();
  let leases = 0;
  let checks = 0;
  async function run(key, corrupt = false) {
    const output = await admission.androidAdmission({
      directory,
      inputs: key,
      running,
      waitSeconds: 30,
      submit: async () => {
        leases++;
        return "worker output\n" + receipt;
      },
    });
    const files = output.split("\n").filter((line) => line.startsWith("ANDROID_APK "));
    NodeAssert.equal(files.length, 2);
    checks++;
    for (const line of files) {
      const file = JSON.parse(line.slice("ANDROID_APK ".length));
      if (hash(corrupt ? "bad download" : file.app) !== file.sha256) throw Error("bad digest");
    }
  }
  try {
    // All callers open their own descriptor before the first lock promise resolves.
    const pair = await Promise.allSettled([run(inputs), run(inputs, true)]);
    NodeAssert.equal(pair[0].status, "fulfilled");
    NodeAssert.equal(pair[1].reason.message, "bad digest");
    NodeAssert.deepEqual([leases, checks], [1, 2]);
    NodeAssert.deepEqual(NodeFS.readdirSync(directory), []);
    await Promise.all([
      run(inputs),
      run(inputs.with(0, "worker-b")),
      run(inputs.with(1, "a".repeat(39) + "b")),
      run(inputs.with(4, [hash("changed tool")])),
    ]);
    NodeAssert.deepEqual([leases, checks], [5, 6]);
    NodeAssert.equal(running.size, 0);
  } finally {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

test("one waiting Android caller takes over a failed leader, with no saved receipt", async () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "android-recovery-"));
  const running = new Set();
  let leases = 0;
  const call = () =>
    admission.androidAdmission({
      directory,
      inputs,
      running,
      waitSeconds: 30,
      submit: async () => {
        if (++leases === 1) throw Error("leader failed");
        return receipt;
      },
    });
  try {
    const group = await Promise.allSettled([call(), call(), call()]);
    NodeAssert.equal(
      group.filter((result) => result.reason?.message === "leader failed").length,
      1,
    );
    NodeAssert.equal(group.filter((result) => result.value === receipt).length, 2);
    NodeAssert.equal(leases, 2);
    NodeAssert.deepEqual(NodeFS.readdirSync(directory), []);
    NodeAssert.equal(await call(), receipt);
    NodeAssert.equal(leases, 3);
  } finally {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

test("cancelling a queued follower cannot cancel the leader or submit work", async () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "android-stop-"));
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const options = { directory, inputs, waitSeconds: 30 };
  const leader = admission.androidAdmission({
    ...options,
    running: new Set(),
    submit: () => {
      entered.resolve();
      return finish.promise;
    },
  });
  try {
    await entered.promise;
    const running = new Set();
    const follower = admission.androidAdmission({
      ...options,
      running,
      submit: () => NodeAssert.fail("cancelled follower admitted"),
    });
    for (const lock of running) lock.kill("SIGTERM");
    await NodeAssert.rejects(follower, /interrupted/);
    finish.resolve(receipt);
    NodeAssert.equal(await leader, receipt);
  } finally {
    finish.resolve(receipt);
    await leader;
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

const lockPath = (directory) =>
  NodePath.join(
    directory,
    NodeCrypto.createHash("sha256").update(JSON.stringify(inputs)).digest("hex"),
  );

test("a complete result left linked by a crashed leader is shared once, then resubmitted", async () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "android-crashed-leader-"));
  let leases = 0;
  const call = () =>
    admission.androidAdmission({
      directory,
      inputs,
      running: new Set(),
      waitSeconds: 30,
      submit: async () => {
        leases++;
        return receipt;
      },
    });
  try {
    // Crash after the leader wrote its result but before it unlinked: the file stays linked.
    NodeFS.writeFileSync(lockPath(directory), JSON.stringify(receipt), { mode: 0o600 });
    NodeAssert.equal(await call(), receipt);
    NodeAssert.equal(leases, 0);
    NodeAssert.deepEqual(NodeFS.readdirSync(directory), []);
    // The shared result was a one-generation hand-off, not a cache: the next caller submits.
    NodeAssert.equal(await call(), receipt);
    NodeAssert.equal(leases, 1);
    NodeAssert.deepEqual(NodeFS.readdirSync(directory), []);
  } finally {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

test("a torn partial result from a crashed leader is discarded and rebuilt by one waiter", async () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "android-torn-result-"));
  let leases = 0;
  const call = () =>
    admission.androidAdmission({
      directory,
      inputs,
      running: new Set(),
      waitSeconds: 30,
      submit: async () => {
        leases++;
        return receipt;
      },
    });
  try {
    // Crash during the leader's result write leaves torn JSON in the linked file.
    NodeFS.writeFileSync(lockPath(directory), '{"ANDROID_APK par', { mode: 0o600 });
    const pair = await Promise.all([call(), call()]);
    NodeAssert.deepEqual(pair, [receipt, receipt]);
    NodeAssert.equal(leases, 1);
    NodeAssert.deepEqual(NodeFS.readdirSync(directory), []);
  } finally {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

test("a third caller arriving during torn takeover queues on the same generation", async () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "android-torn-third-"));
  let leases = 0;
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const call = () =>
    admission.androidAdmission({
      directory,
      inputs,
      running: new Set(),
      waitSeconds: 30,
      submit: async () => {
        leases++;
        entered.resolve();
        await finish.promise;
        return receipt;
      },
    });
  try {
    NodeFS.writeFileSync(lockPath(directory), '{"ANDROID_APK par', { mode: 0o600 });
    const first = call();
    await entered.promise;
    // The takeover leader truncated the torn bytes in place and kept the link, so the
    // generation is still discoverable and holds no partial bytes while it submits.
    NodeAssert.equal(NodeFS.readFileSync(lockPath(directory), "utf8"), "");
    const second = call();
    const third = call();
    await Promise.resolve();
    await Promise.resolve();
    NodeAssert.equal(leases, 1);
    finish.resolve();
    const outputs = await Promise.all([first, second, third]);
    NodeAssert.equal(leases, 1);
    for (const output of outputs) {
      NodeAssert.equal(output, receipt);
      // Every caller independently validates the output it received before using it.
      for (const line of output.split("\n").filter((entry) => entry.startsWith("ANDROID_APK "))) {
        const apk = JSON.parse(line.slice("ANDROID_APK ".length));
        NodeAssert.equal(hash(apk.app), apk.sha256);
      }
    }
    NodeAssert.deepEqual(NodeFS.readdirSync(directory), []);
  } finally {
    finish.resolve();
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

test("a resultless successful leader keeps one generation through waiter takeover", async () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "android-resultless-"));
  let leases = 0;
  const leaderEntered = Promise.withResolvers();
  const leaderFinish = Promise.withResolvers();
  const takeoverEntered = Promise.withResolvers();
  const takeoverFinish = Promise.withResolvers();
  const call = (submit) =>
    admission.androidAdmission({
      directory,
      inputs,
      running: new Set(),
      waitSeconds: 30,
      submit: async () => {
        leases++;
        return submit();
      },
    });
  try {
    const leader = call(async () => {
      leaderEntered.resolve();
      await leaderFinish.promise;
      return "success with no receipt lines";
    });
    await leaderEntered.promise;
    const waiter = call(async () => {
      takeoverEntered.resolve();
      await takeoverFinish.promise;
      return receipt;
    });
    leaderFinish.resolve();
    NodeAssert.equal(await leader, "success with no receipt lines");
    await takeoverEntered.promise;
    // The resultless leader published nothing and kept the link, so this late caller queues
    // on the takeover generation instead of submitting beside it.
    const third = call(async () => receipt);
    await Promise.resolve();
    await Promise.resolve();
    NodeAssert.equal(leases, 2);
    takeoverFinish.resolve();
    const outputs = await Promise.all([waiter, third]);
    NodeAssert.equal(leases, 2);
    for (const output of outputs) {
      NodeAssert.equal(output, receipt);
      for (const line of output.split("\n").filter((entry) => entry.startsWith("ANDROID_APK "))) {
        const apk = JSON.parse(line.slice("ANDROID_APK ".length));
        NodeAssert.equal(hash(apk.app), apk.sha256);
      }
    }
    NodeAssert.deepEqual(NodeFS.readdirSync(directory), []);
  } finally {
    leaderFinish.resolve();
    takeoverFinish.resolve();
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

const MARKER = "/var/tmp/fork-release-superseded/abc1234";
const probeWith = (script, { timeoutMs = 5000, host = "worker-a", localHost = "worker-b" } = {}) =>
  admission.probeSuperseded(MARKER, {
    host,
    localHost,
    timeoutMs,
    execFileImpl: (program, _args, options, done) => {
      NodeAssert.equal(program, host === localHost ? process.execPath : "ssh");
      return NodeChildProcess.execFile(process.execPath, ["-e", script], options, done);
    },
  });
const assertEligibleFor = (script, options) => async () => {
  if (await probeWith(script, options)) throw new Error(`release superseded for ${MARKER}`);
};

test("the marker probe separates absence, presence, permission and connection failures", async () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "android-marker-"));
  const locked = NodePath.join(directory, "locked");
  const marker = NodePath.join(locked, "marker 'one'");
  NodeFS.mkdirSync(locked);
  const local = () => admission.probeSuperseded(marker);
  const remote = () =>
    admission.probeSuperseded(marker, {
      host: "worker-a",
      localHost: "worker-b",
      execFileImpl: (program, args, options, done) => {
        NodeAssert.equal(program, "ssh");
        const command = args.at(-1).replace("/etc/t3-build/bin/node", "node");
        return NodeChildProcess.execFile("bash", ["-c", command], options, done);
      },
    });
  try {
    NodeAssert.equal(await local(), false);
    NodeAssert.equal(await remote(), false);
    NodeFS.writeFileSync(marker, "");
    NodeAssert.equal(await local(), true);
    NodeAssert.equal(await remote(), true);
    NodeFS.chmodSync(locked, 0);
    if (process.getuid() !== 0) {
      await NodeAssert.rejects(local, /EACCES/);
      await NodeAssert.rejects(remote, /EACCES/);
    }
    await NodeAssert.rejects(probeWith("process.exit(255)"), /failed with code 255|Command failed/);
  } finally {
    NodeFS.chmodSync(locked, 0o700);
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

test("a probe that ignores termination is killed at its deadline", async () => {
  const timeoutMs = 150;
  const started = Date.now();
  await NodeAssert.rejects(
    probeWith("process.on('SIGTERM', () => {}); setTimeout(() => {}, 4000)", { timeoutMs }),
    (error) =>
      error.code === "ANDROID_SUPERSESSION_PROBE_FAILED" &&
      error.cause?.killed === true &&
      error.cause?.signal === "SIGKILL",
  );
  NodeAssert.ok(Date.now() - started < 3500);
});

test("a gate failure during an asynchronous marker probe prevents submission", async () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "android-probe-stop-"));
  const entered = Promise.withResolvers();
  const releaseProbe = Promise.withResolvers();
  let stopped;
  try {
    const attempt = admission.androidAdmission({
      directory,
      inputs,
      waitSeconds: 30,
      running: new Set(),
      async assertEligible() {
        entered.resolve();
        await releaseProbe.promise;
        if (stopped) throw stopped;
      },
      submit: () => NodeAssert.fail("submitted after the gate failed"),
    });
    await entered.promise;
    stopped = new Error("gate failed during probe");
    releaseProbe.resolve();
    await NodeAssert.rejects(attempt, /gate failed during probe/);
  } finally {
    releaseProbe.resolve();
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

test("an eligible follower takes over a failed leader exactly once and shares with the next caller", async () => {
  const directory = NodeFS.mkdtempSync(
    NodePath.join(NodeOS.tmpdir(), "android-eligible-takeover-"),
  );
  let leases = 0;
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const call = (eligible, submit) =>
    admission.androidAdmission({
      directory,
      inputs,
      running: new Set(),
      waitSeconds: 30,
      assertEligible: eligible,
      submit,
    });
  try {
    const leader = call(assertEligibleFor("process.exit(3)"), async () => {
      leases++;
      entered.resolve();
      await finish.promise;
      throw new Error("leader failed");
    });
    await entered.promise;
    const follower = call(assertEligibleFor("process.exit(3)"), async () => {
      leases++;
      return receipt;
    });
    const third = call(assertEligibleFor("process.exit(3)"), async () => {
      leases++;
      return receipt;
    });
    finish.resolve();
    const [leaderResult, followerResult, thirdResult] = await Promise.allSettled([
      leader,
      follower,
      third,
    ]);
    NodeAssert.equal(leaderResult.reason.message, "leader failed");
    NodeAssert.equal(followerResult.value, receipt);
    NodeAssert.equal(thirdResult.value, receipt);
    NodeAssert.equal(leases, 2);
    NodeAssert.deepEqual(NodeFS.readdirSync(directory), []);
  } finally {
    finish.resolve();
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

test("a healthy leader's result is still shared with an eligible follower", async () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "android-healthy-leader-"));
  let leases = 0;
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const options = {
    directory,
    inputs,
    waitSeconds: 30,
    assertEligible: assertEligibleFor("process.exit(3)"),
  };
  try {
    const leader = admission.androidAdmission({
      ...options,
      running: new Set(),
      submit: async () => {
        leases++;
        entered.resolve();
        await finish.promise;
        return receipt;
      },
    });
    await entered.promise;
    const follower = admission.androidAdmission({
      ...options,
      running: new Set(),
      submit: () => NodeAssert.fail("eligible follower resubmitted"),
    });
    finish.resolve();
    NodeAssert.equal(await leader, receipt);
    NodeAssert.equal(await follower, receipt);
    NodeAssert.equal(leases, 1);
    NodeAssert.deepEqual(NodeFS.readdirSync(directory), []);
  } finally {
    finish.resolve();
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

test("a follower superseded while blocked on a failed leader rejects at the probe and never spawns", async () => {
  const directory = NodeFS.mkdtempSync(
    NodePath.join(NodeOS.tmpdir(), "android-superseded-takeover-"),
  );
  let leases = 0;
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const call = (eligible, submit) =>
    admission.androidAdmission({
      directory,
      inputs,
      running: new Set(),
      waitSeconds: 30,
      assertEligible: eligible,
      submit,
    });
  try {
    const leader = call(assertEligibleFor("process.exit(3)"), async () => {
      leases++;
      entered.resolve();
      await finish.promise;
      throw new Error("leader failed");
    });
    await entered.promise;
    // The marker appears on the worker while this follower waits on the lock: its
    // eligibility probe now finds it, at takeover, before any spawn.
    const follower = call(assertEligibleFor("process.exit(0)"), async () => {
      leases++;
      return receipt;
    });
    finish.resolve();
    await NodeAssert.rejects(leader, /leader failed/);
    await NodeAssert.rejects(follower, /superseded/);
    NodeAssert.equal(leases, 1);
    // The rejection published and consumed nothing: one eligible caller still takes over once.
    NodeAssert.equal(
      await call(assertEligibleFor("process.exit(3)"), async () => {
        leases++;
        return receipt;
      }),
      receipt,
    );
    NodeAssert.equal(leases, 2);
    NodeAssert.deepEqual(NodeFS.readdirSync(directory), []);
  } finally {
    finish.resolve();
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

test("a superseded follower receives no shared success from a healthy leader", async () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "android-superseded-share-"));
  let leases = 0;
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const call = (eligible, submit) =>
    admission.androidAdmission({
      directory,
      inputs,
      running: new Set(),
      waitSeconds: 30,
      assertEligible: eligible,
      submit,
    });
  try {
    const leader = call(assertEligibleFor("process.exit(3)"), async () => {
      leases++;
      entered.resolve();
      await finish.promise;
      return receipt;
    });
    await entered.promise;
    const follower = call(assertEligibleFor("process.exit(0)"), async () => {
      leases++;
      return receipt;
    });
    finish.resolve();
    NodeAssert.equal(await leader, receipt);
    await NodeAssert.rejects(follower, /superseded/);
    NodeAssert.equal(leases, 1);
  } finally {
    finish.resolve();
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

test("a probe error at takeover rejects without spawning, and an eligible caller then leads", async () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "android-probe-error-"));
  let leases = 0;
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const call = (eligible, submit) =>
    admission.androidAdmission({
      directory,
      inputs,
      running: new Set(),
      waitSeconds: 30,
      assertEligible: eligible,
      submit,
    });
  try {
    const leader = call(assertEligibleFor("process.exit(3)"), async () => {
      leases++;
      entered.resolve();
      await finish.promise;
      throw new Error("leader failed");
    });
    await entered.promise;
    const follower = call(assertEligibleFor("process.exit(255)"), async () => {
      leases++;
      return receipt;
    });
    finish.resolve();
    await NodeAssert.rejects(leader, /leader failed/);
    await NodeAssert.rejects(
      follower,
      (error) => error.code === "ANDROID_SUPERSESSION_PROBE_FAILED",
    );
    NodeAssert.equal(leases, 1);
    NodeAssert.equal(
      await call(assertEligibleFor("process.exit(3)"), async () => {
        leases++;
        return receipt;
      }),
      receipt,
    );
    NodeAssert.equal(leases, 2);
    NodeAssert.deepEqual(NodeFS.readdirSync(directory), []);
  } finally {
    finish.resolve();
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});
