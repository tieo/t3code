// Points T3 Code's default provider instances at the programs a host declares,
// in the server's settings.json, before the server starts. A host whose PATH
// finds another program first (the work laptop's `claude` is claude.exe) gets
// its sessions run by the declared one; everything else in the file stays.
//
// Usage: node t3-provider-binaries.cjs <settings.json> <instance>=<binary> ...
// The instance id is the driver's, as for T3's default instances
// (claudeAgent, codex).
"use strict";
const fs = require("node:fs");
const path = require("node:path");

const [file, ...pairs] = process.argv.slice(2);
if (!file || pairs.length === 0) {
  console.error("usage: t3-provider-binaries <settings.json> <instance>=<binary> ...");
  process.exit(2);
}

let settings = {};
try {
  settings = JSON.parse(fs.readFileSync(file, "utf8"));
} catch (error) {
  // A server that never ran has no settings yet; a broken file is reported
  // and left for the server, which keeps its own defaults over it.
  if (error.code !== "ENOENT") {
    console.error(`t3-provider-binaries: ${file} is not readable JSON (${error.message}); left as it is`);
    process.exit(1);
  }
}

const instances = (settings.providerInstances ??= {});
let changed = false;
for (const pair of pairs) {
  const at = pair.indexOf("=");
  const id = pair.slice(0, at);
  const binary = pair.slice(at + 1);
  if (at < 1 || !path.isAbsolute(binary)) {
    console.error(`t3-provider-binaries: ${pair} is not <instance>=<absolute path>`);
    process.exit(2);
  }
  const instance = (instances[id] ??= { driver: id });
  const config = (instance.config ??= {});
  if (config.binaryPath !== binary) {
    config.binaryPath = binary;
    changed = true;
  }
}

if (changed) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}`;
  fs.writeFileSync(temporary, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, file);
}
