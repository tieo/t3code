// `node android.ts <checkout> <versionCode> <outDir>` builds both Android apps as release APKs on the
// build host, where the SDK, nixpkgs' bun and the fork signing key are; the key never enters the repo.
// Every APK must carry the fork certificate so it installs over the fork apps already on devices.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

// The build host declares one Android SDK in the user's Nix profile, or at
// the fixed t3-build path every release host carries.
const SDK_CANDIDATES = [
  "/etc/t3-build/android-sdk",
  `/etc/profiles/per-user/${NodeOS.userInfo().username}/libexec/android-sdk`,
];
const SDK =
  process.env.ANDROID_HOME ||
  SDK_CANDIDATES.find((candidate) => NodeFS.existsSync(candidate)) ||
  SDK_CANDIDATES[1];
const BUILD_TOOLS = NodePath.join(SDK, "build-tools/37.0.0");
const KEY_DIR = NodePath.join(NodeOS.homedir(), ".config/t3-android-signing");
// SHA-256 of the fork certificate (CN=T3 Code fork, O=tieo).
const FORK_CERTIFICATE = "d92ef180f17c67929cd85c8d7667924d88110cd9a3411efd71963bb918068578";
// The phone runs arm64-v8a and the emulators x86_64.
const ABIS = ["arm64-v8a", "x86_64"];
const APK_PREFIX = "ANDROID_APK ";

const APPS = {
  mobile: { dir: "apps/mobile", packageId: "com.t3tools.t3code" },
  nitro: { dir: "apps/mobile-nitro", packageId: "com.t3tools.nitrotrial" },
} as const;

const [checkoutArg, versionCode, outArg] = process.argv.slice(2);
if (!checkoutArg || !/^\d+$/.test(versionCode ?? "") || !outArg) {
  throw new Error("usage: node android.ts <checkout> <versionCode> <outDir>");
}
const checkout = NodePath.resolve(checkoutArg);
const out = NodePath.resolve(outArg);
const manifest = JSON.parse(NodeFS.readFileSync(NodePath.join(checkout, "package.json"), "utf8"));
const pnpm = ["corepack", String(manifest.packageManager)];

// Gradle needs JAVA_HOME or a java on PATH. The release PATH starts with
// /etc/t3-build/bin, so derive JAVA_HOME from the java found there instead
// of failing deep in the build on hosts whose profile carries no JDK.
function findJavaHome(pathValue: string): string | undefined {
  for (const dir of pathValue.split(":")) {
    const java = NodePath.join(dir, "java");
    if (!NodeFS.existsSync(java)) continue;
    const home = NodePath.dirname(NodePath.dirname(NodeFS.realpathSync(java)));
    if (NodeFS.existsSync(NodePath.join(home, "bin/javac"))) return home;
  }
  return undefined;
}

const JAVA_HOME =
  process.env.JAVA_HOME ||
  findJavaHome(
    `/etc/t3-build/bin:${NodePath.join(checkout, "node_modules/.bin")}:${process.env.PATH ?? ""}`,
  );
if (!JAVA_HOME) {
  throw new Error(
    "no java found on PATH and JAVA_HOME is unset; the t3-build bin must carry a JDK",
  );
}

const env = {
  ...process.env,
  JAVA_HOME,
  PATH: `/etc/t3-build/bin:${NodePath.join(checkout, "node_modules/.bin")}:${process.env.PATH ?? ""}`,
  ANDROID_HOME: SDK,
  ANDROID_SDK_ROOT: SDK,
  APP_VARIANT: "production",
  T3CODE_MOBILE_UPDATES_ENABLED: "0",
  EXPO_NO_GIT_STATUS: "1",
  EXPO_NO_TELEMETRY: "1",
  CI: "true",
  CMAKE_BUILD_PARALLEL_LEVEL: "1",
  NODE_OPTIONS: "--max-old-space-size=4096",
};

function run(cwd: string, command: string, args: ReadonlyArray<string>): void {
  console.log(`[android] ${NodePath.relative(checkout, cwd) || "."}: ${command} ${args.join(" ")}`);
  const result = NodeChildProcess.spawnSync(command, args, { cwd, env, stdio: "inherit" });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} exited ${result.status ?? result.signal}`);
  }
}

function read(command: string, args: ReadonlyArray<string>): string {
  const result = NodeChildProcess.spawnSync(command, args, { encoding: "utf8", env });
  if (result.status !== 0) throw new Error(`${command} ${args[0]} failed: ${result.stderr}`);
  return result.stdout;
}

// The React Native app takes its versionCode from Expo's generated Gradle file.
function buildMobile(dir: string): string {
  run(dir, pnpm[0]!, [
    ...pnpm.slice(1),
    "exec",
    "expo",
    "prebuild",
    "--clean",
    "--platform",
    "android",
    "--no-install",
  ]);
  const gradleFile = NodePath.join(dir, "android/app/build.gradle");
  let gradle = NodeFS.readFileSync(gradleFile, "utf8");
  const codes = gradle.match(/^\s*versionCode\s+\d+\s*$/gm) ?? [];
  if (codes.length !== 1) {
    throw new Error(`expected one versionCode in ${gradleFile}, found ${codes.length}`);
  }
  gradle = gradle.replace(/^(\s*versionCode\s+)\d+\s*$/m, `$1${versionCode}`);
  // One Metro worker keeps the JS bundle within the memory the job asks for.
  if (!/^\s*extraPackagerArgs =/m.test(gradle)) {
    gradle = gradle.replace(
      /^( {4}bundleCommand =.*)$/m,
      `$1\n    extraPackagerArgs = ["--max-workers", "1"]`,
    );
  }
  NodeFS.writeFileSync(gradleFile, gradle);
  const gradleArgs = (heap: string) => [
    "--no-daemon",
    "--build-cache",
    "--max-workers=1",
    `-Dorg.gradle.jvmargs=-Xmx${heap} -XX:MaxMetaspaceSize=768m -XX:ActiveProcessorCount=2`,
    "-Pkotlin.compiler.execution.strategy=in-process",
    `-PreactNativeArchitectures=${ABIS.join(",")}`,
  ];
  const android = NodePath.join(dir, "android");
  run(android, "./gradlew", [...gradleArgs("2048m"), "app:createBundleReleaseJsAndAssets"]);
  run(android, "./gradlew", [...gradleArgs("2560m"), "app:assembleRelease"]);
  return NodePath.join(android, "app/build/outputs/apk/release/app-release.apk");
}

// Nitro's Gradle build signs its release with the debug key; the fork key replaces that signature.
// Its versionCode is fixed in its Gradle file, so the release's goes in before the build.
function buildNitro(dir: string): string {
  run(dir, "nix", [
    "shell",
    "--offline",
    "nixpkgs#bun",
    "--command",
    ...pnpm,
    "exec",
    "vp",
    "run",
    "prepare:native",
  ]);
  const android = NodePath.join(dir, "android");
  const gradleFile = NodePath.join(android, "app/build.gradle.kts");
  const gradle = NodeFS.readFileSync(gradleFile, "utf8");
  if ((gradle.match(/^\s*versionCode = \d+\s*$/gm) ?? []).length !== 1) {
    throw new Error(`expected one versionCode in ${gradleFile}`);
  }
  NodeFS.writeFileSync(
    gradleFile,
    gradle.replace(/^(\s*versionCode = )\d+\s*$/m, `$1${versionCode}`),
  );
  run(android, "./gradlew", [
    "--no-daemon",
    "--build-cache",
    "--max-workers=2",
    `-PnitroUIAbis=${ABIS.join(",")}`,
    ":app:assembleRelease",
  ]);
  return NodePath.join(android, "app/build/outputs/apk/release/app-release.apk");
}

const sha = read("git", ["-C", checkout, "rev-parse", "HEAD"]).trim();
const dirty = read("git", ["-C", checkout, "status", "--porcelain", "--untracked-files=no"]).trim();
if (dirty) throw new Error(`checkout has tracked changes:\n${dirty}`);
for (const file of ["t3code-fork.jks", "keystore.pass"]) {
  if (!NodeFS.existsSync(NodePath.join(KEY_DIR, file))) {
    throw new Error(`The fork signing key is missing ${NodePath.join(KEY_DIR, file)}`);
  }
}
NodeFS.mkdirSync(out, { recursive: true });

run(checkout, pnpm[0]!, [...pnpm.slice(1), "install", "--frozen-lockfile", "--prefer-offline"]);
for (const [app, { dir, packageId }] of Object.entries(APPS)) {
  const unsigned = (app === "mobile" ? buildMobile : buildNitro)(NodePath.join(checkout, dir));
  const target = NodePath.join(out, `t3code-${app}-android-${versionCode}.apk`);
  const tmp = NodeFS.mkdtempSync(NodePath.join(out, ".signing-"));
  try {
    const signed = NodePath.join(tmp, "signed.apk");
    // apksigner reads the password from its file, so it never shows in a process list.
    run(checkout, NodePath.join(BUILD_TOOLS, "apksigner"), [
      "sign",
      "--ks",
      NodePath.join(KEY_DIR, "t3code-fork.jks"),
      "--ks-key-alias",
      "t3code-fork",
      "--ks-pass",
      `file:${NodePath.join(KEY_DIR, "keystore.pass")}`,
      "--out",
      signed,
      unsigned,
    ]);
    const certificate = /certificate SHA-256 digest: ([0-9a-f]{64})/.exec(
      read(NodePath.join(BUILD_TOOLS, "apksigner"), ["verify", "--print-certs", signed]),
    )?.[1];
    if (certificate !== FORK_CERTIFICATE) {
      throw new Error(`${app}: signed with ${certificate}, not the fork certificate`);
    }
    const badging = read(NodePath.join(BUILD_TOOLS, "aapt"), ["dump", "badging", signed]);
    const name = /^package: name='([^']+)' versionCode='(\d+)' versionName='([^']*)'/m.exec(
      badging,
    );
    const nativeCode = /^native-code: (.*)$/m.exec(badging)?.[1] ?? "";
    if (name?.[1] !== packageId) throw new Error(`${app}: package ${name?.[1]}`);
    if (name[2] !== versionCode) throw new Error(`${app}: versionCode ${name[2]}`);
    for (const abi of ABIS) {
      if (!nativeCode.includes(abi)) throw new Error(`${app}: no ${abi} in ${nativeCode}`);
    }
    NodeFS.renameSync(signed, target);
    const sha256 = NodeCrypto.createHash("sha256")
      .update(NodeFS.readFileSync(target))
      .digest("hex");
    const line =
      APK_PREFIX +
      JSON.stringify({
        app,
        name: NodePath.basename(target),
        sha,
        sha256,
        packageId,
        versionCode: Number(name[2]),
        versionName: name[3],
        nativeCode,
        certificateSha256: certificate,
      });
    console.log(line);
    NodeFS.appendFileSync(NodePath.join(out, "apks.txt"), `${line}\n`);
  } finally {
    NodeFS.rmSync(tmp, { recursive: true, force: true });
  }
}
