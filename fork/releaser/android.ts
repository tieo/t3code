// `node android.ts <checkout> <versionCode> <outDir> <cpus>` builds both Android apps as release APKs on the
// build host, where the SDK, nixpkgs' bun and the fork signing key are; the key never enters the repo.
// Every APK must carry the fork certificate so it installs over the fork apps already on devices.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

// Keep Gradle, Ninja and signing tools on the same SDK across host profile switches.
const SDK = NodeFS.realpathSync(
  process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || "/etc/t3-build/android-sdk",
);
const BUILD_TOOLS_VERSION = "37.0.0";
const BUILD_TOOLS = NodePath.join(SDK, `build-tools/${BUILD_TOOLS_VERSION}`);
const KEY_DIR = NodePath.join(NodeOS.homedir(), ".config/t3-android-signing");
// SHA-256 of the fork certificate (CN=T3 Code fork, O=tieo).
const FORK_CERTIFICATE = "d92ef180f17c67929cd85c8d7667924d88110cd9a3411efd71963bb918068578";
// The phone runs arm64-v8a and the emulators x86_64.
const ABIS = ["arm64-v8a", "x86_64"];
const APK_PREFIX = "ANDROID_APK ";
const TOOLCHAIN_PREFIX = "ANDROID_TOOLCHAIN ";

// The actual Java runtime Gradle will select: JAVA_HOME's java when set, else PATH java.
function probeJava() {
  const javaHome = process.env.JAVA_HOME || null;
  const inHome = javaHome
    ? [NodePath.join(javaHome, "bin", "java"), NodePath.join(javaHome, "bin", "java.exe")].find(
        (candidate) => NodeFS.existsSync(candidate),
      )
    : undefined;
  const executable = javaHome ? (inHome ?? NodePath.join(javaHome, "bin", "java")) : "java";
  const result = NodeChildProcess.spawnSync(executable, ["-version"], { encoding: "utf8" });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  const version = /version "([^"]+)"/.exec(output)?.[1];
  if (result.error || result.status !== 0 || !version) {
    throw new Error(
      `cannot probe the selected Java runtime (${executable}): ${result.error ?? output}`,
    );
  }
  return { javaHome, javaVersion: version, javaLine: output.trim().split("\n")[0] ?? "" };
}

function fileDigest(file: string): string {
  return NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(file)).digest("hex");
}

// The installed SDK inputs actually selected: build-tools revision, every platform JAR byte
// digest, and every NDK revision's properties digest. A missing platforms tree or JAR throws.
function sdkIdentity() {
  const properties = NodePath.join(BUILD_TOOLS, "source.properties");
  const revision = /^Pkg\.Revision=(.+)$/m.exec(NodeFS.readFileSync(properties, "utf8"))?.[1];
  if (!revision) throw new Error(`no Pkg.Revision in ${properties}`);
  const installedBuildTools = NodeFS.readdirSync(NodePath.join(SDK, "build-tools"))
    .filter((name) => /^\d+\.\d+/.test(name))
    .sort();
  const platformJars = NodeFS.readdirSync(NodePath.join(SDK, "platforms"))
    .sort()
    .map((name) => [name, fileDigest(NodePath.join(SDK, "platforms", name, "android.jar"))]);
  if (platformJars.length === 0) throw new Error(`no Android platforms under ${SDK}`);
  const ndkDir = NodePath.join(SDK, "ndk");
  const ndk = NodeFS.existsSync(ndkDir)
    ? NodeFS.readdirSync(ndkDir)
        .sort()
        .map((name) => {
          const revisionDir = NodePath.join(ndkDir, name);
          const file = NodePath.join(revisionDir, "source.properties");
          return [
            name,
            NodeFS.existsSync(file) ? fileDigest(file) : null,
            ndkCompilerIdentity(revisionDir),
          ];
        })
    : null;
  const legacyNdk = NodePath.join(SDK, "ndk-bundle", "source.properties");
  if (ndk && NodeFS.existsSync(legacyNdk)) ndk.push(["ndk-bundle", fileDigest(legacyNdk)]);
  return {
    sdk: SDK,
    buildTools: BUILD_TOOLS_VERSION,
    buildToolsRevision: revision,
    installedBuildTools,
    platformJars,
    ndk,
  };
}

// The actual Gradle wrapper of one app: its distribution URL and wrapper jar digest.
function gradleWrapperDigest(appDir: string): string {
  const wrapper = NodePath.join(appDir, "android/gradle/wrapper");
  const properties = NodePath.join(wrapper, "gradle-wrapper.properties");
  const distributionUrl = /^distributionUrl=(.+)$/m.exec(
    NodeFS.readFileSync(properties, "utf8"),
  )?.[1];
  if (!distributionUrl) throw new Error(`no distributionUrl in ${properties}`);
  const jarSha256 = NodeCrypto.createHash("sha256")
    .update(NodeFS.readFileSync(NodePath.join(wrapper, "gradle-wrapper.jar")))
    .digest("hex");
  return NodeCrypto.createHash("sha256")
    .update(`gradle-wrapper\n${distributionUrl}\n${jarSha256}`)
    .digest("hex");
}

// The active compiler and linker bytes of one NDK revision. Aliases resolve to their real
// binary and are hashed once; a revision with a prebuilt tree but no compiler fails closed.
function ndkCompilerIdentity(revisionDir: string) {
  const prebuiltRoot = NodePath.join(revisionDir, "toolchains/llvm/prebuilt");
  if (!NodeFS.existsSync(prebuiltRoot)) return null;
  const byRealpath = new Map<string, string>();
  const digestOf = (file: string) => {
    const real = NodeFS.realpathSync(file);
    if (!byRealpath.has(real)) byRealpath.set(real, fileDigest(real));
    return [NodePath.basename(real), NodeFS.statSync(real).size, byRealpath.get(real)];
  };
  const entries: Array<Array<unknown>> = [];
  for (const host of NodeFS.readdirSync(prebuiltRoot).sort()) {
    const bin = NodePath.join(prebuiltRoot, host, "bin");
    if (!NodeFS.existsSync(bin)) continue;
    for (const name of ["clang", "clang++", "ld.lld", "ld"]) {
      const file = NodePath.join(bin, name);
      let stat: NodeFS.Stats | undefined;
      try {
        stat = NodeFS.lstatSync(file);
      } catch {
        entries.push([host, name, null, null]);
        continue;
      }
      entries.push([
        host,
        name,
        stat.isSymbolicLink() ? NodeFS.readlinkSync(file) : null,
        digestOf(file),
      ]);
    }
  }
  if (!entries.some((entry) => entry[3])) {
    throw new Error(`no compiler or linker under ${prebuiltRoot}`);
  }
  return entries;
}

// The app's own build scripts as generated or checked in, before any build-time edits.
function buildScriptDigest(appDir: string): string {
  const android = NodePath.join(appDir, "android");
  const candidates = [
    "build.gradle",
    "build.gradle.kts",
    "settings.gradle",
    "settings.gradle.kts",
    "gradle.properties",
    "app/build.gradle",
    "app/build.gradle.kts",
  ];
  const lines = candidates
    .filter((name) => NodeFS.existsSync(NodePath.join(android, name)))
    .map((name) => `${name}:${fileDigest(NodePath.join(android, name))}`);
  return NodeCrypto.createHash("sha256").update(lines.join("\n")).digest("hex");
}

// Toolchain inputs outside the wrapper files. Any missing or ambiguous input throws: no probe, no reuse.
function toolchainBase(checkoutDir: string) {
  const manifest = JSON.parse(
    NodeFS.readFileSync(NodePath.join(checkoutDir, "package.json"), "utf8"),
  ) as {
    packageManager?: unknown;
  };
  const identity = {
    ...sdkIdentity(),
    packageManager: String(manifest.packageManager ?? ""),
    node: process.version,
    // The caller's requested variant, before the build env pins production: distinct variants never reuse.
    appVariant: process.env.APP_VARIANT ?? null,
    showcaseCaptureBuild: process.env.T3_SHOWCASE_CAPTURE_BUILD ?? null,
    ...probeJava(),
  };
  const toolchainSha256 = NodeCrypto.createHash("sha256")
    .update(JSON.stringify(identity))
    .digest("hex");
  return { ...identity, toolchainSha256 };
}

const APPS = {
  mobile: { dir: "apps/mobile", packageId: "com.t3tools.t3code" },
  nitro: { dir: "apps/mobile-nitro", packageId: "com.t3tools.nitrotrial" },
} as const;

// Current-worker probe: measure this host now (installing and generating the mobile wrapper when
// absent), never a stored stamp. Fails before any preparation when java or the SDK cannot be read.
if (process.argv[2] === "--toolchain") {
  const dir = NodePath.resolve(process.argv[3] ?? ".");
  const base = toolchainBase(dir);
  const manifest = JSON.parse(NodeFS.readFileSync(NodePath.join(dir, "package.json"), "utf8")) as {
    packageManager?: unknown;
  };
  const pnpmManager = String(manifest.packageManager ?? "");
  const probeEnv = {
    ...process.env,
    PATH: `${NodePath.join(dir, "node_modules/.bin")}:${NodePath.dirname(process.execPath)}:/etc/t3-build/bin:${process.env.PATH ?? ""}`,
    ANDROID_HOME: SDK,
    ANDROID_SDK_ROOT: SDK,
    APP_VARIANT: "production",
    T3CODE_MOBILE_UPDATES_ENABLED: "0",
    EXPO_NO_GIT_STATUS: "1",
    EXPO_NO_TELEMETRY: "1",
    CI: "true",
  };
  const probeRun = (cwd: string, args: string[]) => {
    const result = NodeChildProcess.spawnSync("corepack", [pnpmManager, ...args], {
      cwd,
      env: probeEnv,
      stdio: "inherit",
    });
    if (result.status !== 0)
      throw new Error(`corepack ${args[0]} exited ${result.status ?? result.signal}`);
  };
  if (!NodeFS.existsSync(NodePath.join(dir, "node_modules/.pnpm"))) {
    probeRun(dir, ["install", "--frozen-lockfile", "--prefer-offline"]);
  }
  const mobileDir = NodePath.join(dir, APPS.mobile.dir);
  if (
    !NodeFS.existsSync(NodePath.join(mobileDir, "android/gradle/wrapper/gradle-wrapper.properties"))
  ) {
    probeRun(mobileDir, [
      "exec",
      "expo",
      "prebuild",
      "--clean",
      "--platform",
      "android",
      "--no-install",
    ]);
  }
  const gradleWrappers = {
    mobile: gradleWrapperDigest(mobileDir),
    nitro: gradleWrapperDigest(NodePath.join(dir, APPS.nitro.dir)),
  };
  const buildScripts = {
    mobile: buildScriptDigest(mobileDir),
    nitro: buildScriptDigest(NodePath.join(dir, APPS.nitro.dir)),
  };
  console.log(TOOLCHAIN_PREFIX + JSON.stringify({ ...base, gradleWrappers, buildScripts }));
  process.exit(0);
}
const verifyResume = process.argv[2] === "--verify-resume";
const [checkoutArg, versionCode, outArg, cpuArg, ...resumeSources] = process.argv.slice(
  verifyResume ? 3 : 2,
);
const cpus = Number(cpuArg);
if (
  !Number.isSafeInteger(cpus) ||
  cpus < 1 ||
  !checkoutArg ||
  !/^\d+$/.test(versionCode ?? "") ||
  !outArg ||
  (verifyResume && resumeSources.length === 0)
) {
  throw new Error(
    "usage: node android.ts [--verify-resume] <checkout> <versionCode> <outDir> <cpus> [resumeDir...]",
  );
}
const checkout = NodePath.resolve(checkoutArg);
const out = NodePath.resolve(outArg);
const manifest = JSON.parse(NodeFS.readFileSync(NodePath.join(checkout, "package.json"), "utf8"));
const pnpm = ["corepack", String(manifest.packageManager)];

const env = {
  ...process.env,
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

// Gradle invokes Ninja directly, so CMAKE_BUILD_PARALLEL_LEVEL cannot limit its workers.
const nativeInit = NodePath.join(checkout, "native-jobs.gradle");
function gradleWorkers(requested: number) {
  const workers = Math.min(requested, cpus);
  return [
    `--max-workers=${workers}`,
    "--init-script",
    nativeInit,
    `-Pt3NativeJobs=${Math.floor(cpus / workers)}`,
  ];
}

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
function prepareMobile(dir: string): void {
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
}

function buildMobile(dir: string): { unsigned: string; buildScriptSha256: string } {
  prepareMobile(dir);
  const buildScriptSha256 = buildScriptDigest(dir);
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
    ...gradleWorkers(1),
    `-Dorg.gradle.jvmargs=-Xmx${heap} -XX:MaxMetaspaceSize=768m -XX:ActiveProcessorCount=2`,
    "-Pkotlin.compiler.execution.strategy=in-process",
    `-PreactNativeArchitectures=${ABIS.join(",")}`,
  ];
  const android = NodePath.join(dir, "android");
  run(android, "./gradlew", [...gradleArgs("2048m"), "app:createBundleReleaseJsAndAssets"]);
  run(android, "./gradlew", [...gradleArgs("2560m"), "app:assembleRelease"]);
  return {
    unsigned: NodePath.join(android, "app/build/outputs/apk/release/app-release.apk"),
    buildScriptSha256,
  };
}

// Nitro's Gradle build signs its release with the debug key; the fork key replaces that signature.
// Its versionCode comes from the nitroVersionCode Gradle property, passed with -P below.
function buildNitro(dir: string): { unsigned: string; buildScriptSha256: string } {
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
  const buildScriptSha256 = buildScriptDigest(dir);
  const android = NodePath.join(dir, "android");
  const gradleFile = NodePath.join(android, "app/build.gradle.kts");
  const gradle = NodeFS.readFileSync(gradleFile, "utf8");
  if (!gradle.includes('gradleProperty("nitroVersionCode")')) {
    throw new Error(`expected nitroVersionCode property in ${gradleFile}`);
  }
  run(android, "./gradlew", [
    "--no-daemon",
    "--build-cache",
    ...gradleWorkers(2),
    `-PnitroUIAbis=${ABIS.join(",")}`,
    `-PnitroVersionCode=${versionCode}`,
    ":app:assembleRelease",
  ]);
  return {
    unsigned: NodePath.join(android, "app/build/outputs/apk/release/app-release.apk"),
    buildScriptSha256,
  };
}

const sha = read("git", ["-C", checkout, "rev-parse", "HEAD"]).trim();
const dirty = read("git", ["-C", checkout, "status", "--porcelain", "--untracked-files=no"]).trim();
if (dirty) throw new Error(`checkout has tracked changes:\n${dirty}`);
if (!verifyResume) {
  for (const file of ["t3code-fork.jks", "keystore.pass"]) {
    if (!NodeFS.existsSync(NodePath.join(KEY_DIR, file))) {
      throw new Error(`The fork signing key is missing ${NodePath.join(KEY_DIR, file)}`);
    }
  }
  NodeFS.mkdirSync(out, { recursive: true });
  NodeFS.writeFileSync(
    nativeInit,
    `allprojects { project ->
  ["com.android.application", "com.android.library"].each { id ->
    project.pluginManager.withPlugin(id) {
      project.androidComponents.finalizeDsl { dsl ->
        dsl.defaultConfig.externalNativeBuild.cmake.arguments(
          "-DCMAKE_JOB_POOLS=t3native=" + project.property("t3NativeJobs"),
          "-DCMAKE_JOB_POOL_COMPILE=t3native",
          "-DCMAKE_JOB_POOL_LINK=t3native"
        )
      }
    }
  }
}
`,
  );
}
// Fail fast when this host's Java or SDK cannot be probed; the digest binds both into every receipt.
const toolchainIdentity = toolchainBase(checkout);

run(checkout, pnpm[0]!, [...pnpm.slice(1), "install", "--frozen-lockfile", "--prefer-offline"]);
type App = keyof typeof APPS;

function inspectApk(app: App, file: string) {
  const certificate = /certificate SHA-256 digest: ([0-9a-f]{64})/.exec(
    read(NodePath.join(BUILD_TOOLS, "apksigner"), ["verify", "--print-certs", file]),
  )?.[1];
  if (certificate !== FORK_CERTIFICATE) {
    throw new Error(`${app}: signed with ${certificate}, not the fork certificate`);
  }
  const badging = read(NodePath.join(BUILD_TOOLS, "aapt"), ["dump", "badging", file]);
  const name = /^package: name='([^']+)' versionCode='(\d+)' versionName='([^']*)'/m.exec(badging);
  const nativeCode = /^native-code: (.*)$/m.exec(badging)?.[1] ?? "";
  if (name?.[1] !== APPS[app].packageId) throw new Error(`${app}: package ${name?.[1]}`);
  if (name[2] !== versionCode) throw new Error(`${app}: versionCode ${name[2]}`);
  for (const abi of ABIS) {
    if (!nativeCode.split(" ").includes(`'${abi}'`))
      throw new Error(`${app}: no ${abi} in ${nativeCode}`);
  }
  return {
    packageId: name[1],
    versionCode: Number(name[2]),
    versionName: name[3],
    nativeCode,
    certificateSha256: certificate,
  };
}

function apkName(app: App): string {
  return `t3code-${app}-android-${versionCode}.apk`;
}

function apkReceipt(app: App, file: string, buildScriptSha256: string) {
  return {
    app,
    name: apkName(app),
    sha,
    sha256: fileDigest(file),
    ...inspectApk(app, file),
    gradleWrapperSha256: gradleWrapperDigest(NodePath.join(checkout, APPS[app].dir)),
    buildScriptSha256,
    toolchainSha256: toolchainIdentity.toolchainSha256,
  };
}

function reuseApp(app: App, sources: ReadonlyArray<string>) {
  for (const source of sources) {
    const file = NodePath.join(source, "apks.txt");
    try {
      const stat = NodeFS.lstatSync(file, { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.size > 64 * 1024) continue;
      const rows = NodeFS.readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => line.startsWith(APK_PREFIX))
        .map((line) => JSON.parse(line.slice(APK_PREFIX.length)));
      const matches = rows.filter((row) => row?.app === app);
      if (matches.length !== 1) continue;
      const [row] = matches;
      if (row.sha !== sha || row.name !== apkName(app)) continue;
      const apk = NodePath.join(source, row.name);
      if (!NodeFS.lstatSync(apk, { throwIfNoEntry: false })?.isFile()) continue;
      const dir = NodePath.join(checkout, APPS[app].dir);
      if (app === "mobile" && !NodeFS.existsSync(NodePath.join(dir, "android/app/build.gradle"))) {
        prepareMobile(dir);
      }
      const verified = apkReceipt(app, apk, buildScriptDigest(dir));
      if (!Object.entries(verified).every(([key, value]) => row[key] === value)) continue;
      return { file: apk, receipt: verified };
    } catch (error) {
      console.warn(`[android] ${app} resume candidate unavailable: ${String(error)}`);
    }
  }
  return undefined;
}

const handoff = resumeSources[0] === "--resume-from";
const checkpointSources = handoff ? resumeSources.slice(1) : resumeSources;
const mobile = reuseApp("mobile", checkpointSources);
const nitro = reuseApp("nitro", checkpointSources);
if ((handoff || verifyResume) && !mobile) {
  throw new Error("No matching signed Mobile APK in the supplied resume directory.");
}
if (verifyResume) {
  for (const app of [mobile, nitro]) {
    if (app) console.log(APK_PREFIX + JSON.stringify(app.receipt));
  }
  process.exit(0);
}

const receipts: string[] = [];
function saveReceipt(receipt: ReturnType<typeof apkReceipt>): void {
  const line = APK_PREFIX + JSON.stringify(receipt);
  receipts.push(line);
  const partial = NodePath.join(out, ".apks.next");
  NodeFS.writeFileSync(partial, `${receipts.join("\n")}\n`);
  NodeFS.renameSync(partial, NodePath.join(out, "apks.txt"));
  console.log(line);
}

for (const app of ["mobile", "nitro"] as const) {
  const target = NodePath.join(out, apkName(app));
  const resumed = app === "mobile" ? mobile : nitro;
  if (resumed) {
    NodeFS.copyFileSync(resumed.file, target, NodeFS.constants.COPYFILE_EXCL);
    if (fileDigest(target) !== resumed.receipt.sha256) {
      throw new Error(`${app}: resume APK changed while copying`);
    }
    console.log(`[android] Reusing verified ${app} APK`);
    saveReceipt(resumed.receipt);
    continue;
  }
  const { unsigned, buildScriptSha256 } = (app === "mobile" ? buildMobile : buildNitro)(
    NodePath.join(checkout, APPS[app].dir),
  );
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
    const receipt = apkReceipt(app, signed, buildScriptSha256);
    NodeFS.renameSync(signed, target);
    saveReceipt(receipt);
  } finally {
    NodeFS.rmSync(tmp, { recursive: true, force: true });
  }
}
