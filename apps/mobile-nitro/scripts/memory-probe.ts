// @effect-diagnostics nodeBuiltinImport:off - a device measurement script, not app code.
// Cold-starts the installed Android app and samples its memory every two seconds, then fails when
// the process died or its peak RSS passed the bound. A low-memory device kills an app that bursts
// past its share, so the bound is checked on the device the app runs on, not in a unit test:
//   node scripts/memory-probe.ts --serial emulator-5554 [--package com.t3tools.nitrotrial]
//     [--seconds 90] [--max-rss-mb 700] [--dev-server http://10.0.2.2:8081] [--json out.json]
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeUtil from "node:util";

const { values } = NodeUtil.parseArgs({
  options: {
    serial: { type: "string" },
    package: { type: "string", default: "com.t3tools.nitrotrial" },
    seconds: { type: "string", default: "90" },
    "max-rss-mb": { type: "string", default: "700" },
    "dev-server": { type: "string" },
    json: { type: "string" },
  },
});
const serial = values.serial;
if (!serial) {
  console.error("Usage: node scripts/memory-probe.ts --serial <adb serial> [options]");
  process.exit(2);
}
const appPackage = values.package;
const seconds = Number(values.seconds);
const maxRssMb = Number(values["max-rss-mb"]);

function adb(...args: string[]): string {
  const result = NodeChildProcess.spawnSync("adb", ["-s", serial!, ...args], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  return result.stdout;
}

interface Sample {
  readonly second: number;
  readonly pid: string | null;
  /** All in MB. Null when the process was not running. */
  readonly rss: number | null;
  readonly pss: number | null;
  readonly javaHeap: number | null;
  readonly nativeHeap: number | null;
  readonly graphics: number | null;
  readonly code: number | null;
}

const kbToMb = (kb: number) => Math.round(kb / 1024);

/** Reads the App Summary block of `dumpsys meminfo`, whose rows are "<name>: <PSS kB> <RSS kB>". */
function sample(second: number): Sample {
  const pid = adb("shell", "pidof", appPackage).trim() || null;
  if (!pid)
    return {
      second,
      pid,
      rss: null,
      pss: null,
      javaHeap: null,
      nativeHeap: null,
      graphics: null,
      code: null,
    };
  const text = adb("shell", "dumpsys", "meminfo", pid);
  const row = (name: string) => {
    const match = new RegExp(`^\\s*${name}:\\s+(\\d+)`, "m").exec(text);
    return match ? kbToMb(Number(match[1])) : null;
  };
  const totals = /TOTAL PSS:\s+(\d+)\s+TOTAL RSS:\s+(\d+)/.exec(text);
  return {
    second,
    pid,
    pss: totals ? kbToMb(Number(totals[1])) : null,
    rss: totals ? kbToMb(Number(totals[2])) : null,
    javaHeap: row("Java Heap"),
    nativeHeap: row("Native Heap"),
    graphics: row("Graphics"),
    code: row("Code"),
  };
}

adb("shell", "am", "force-stop", appPackage);
adb("logcat", "-c");
const launch = ["shell", "am", "start", "-W", "-n", `${appPackage}/.MainActivity`];
if (values["dev-server"]) launch.push("--es", "NitroUIDevServerURL", values["dev-server"]);
const started = Date.now();
adb(...launch);

const samples: Sample[] = [];
let seenPid: string | null = null;
let died = false;
while ((Date.now() - started) / 1000 < seconds) {
  const next = sample(Math.round((Date.now() - started) / 1000));
  samples.push(next);
  console.log(
    `${String(next.second).padStart(4)} s  rss ${next.rss ?? "-"} MB  pss ${next.pss ?? "-"}  java ${next.javaHeap ?? "-"}  native ${next.nativeHeap ?? "-"}  graphics ${next.graphics ?? "-"}  code ${next.code ?? "-"}`,
  );
  if (next.pid && !seenPid) seenPid = next.pid;
  if (seenPid && next.pid !== seenPid) {
    died = true;
    break;
  }
  NodeChildProcess.spawnSync("sleep", ["2"]);
}

const killedBy = adb("logcat", "-d", "-s", "lowmemorykiller:I", "ActivityManager:I")
  .split("\n")
  .filter((line) => line.includes(appPackage) && /kill|died/i.test(line));
const peak = samples.reduce<Sample | null>(
  (best, next) => (next.rss !== null && (best?.rss ?? -1) < next.rss ? next : best),
  null,
);
const report = { appPackage, seconds, maxRssMb, died, killedBy, peak, samples };
if (values.json) NodeFS.writeFileSync(values.json, `${JSON.stringify(report, null, 2)}\n`);
console.log(
  `peak rss ${peak?.rss ?? "-"} MB at ${peak?.second ?? "-"} s (bound ${maxRssMb} MB)${died ? "; the process died" : ""}`,
);
for (const line of killedBy) console.log(line);
if (died || !peak || (peak.rss ?? 0) > maxRssMb) process.exitCode = 1;
