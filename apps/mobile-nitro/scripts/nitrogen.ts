// @effect-diagnostics nodeBuiltinImport:off - a build step script, not app code.
// Runs `nitro-ui prepare` when a module's git-ignored nitrogen/generated output is missing or was
// generated from other specs. The bundle imports it (`#nitro/*`), so a checkout that installs a
// cached native client and starts the dev server without it gets an app.js Hermes rejects.
// `start` and `bundle:check` run this; `prepare:native` passes --always.
//   node scripts/nitrogen.ts [--always]
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const nitroRoot = NodePath.resolve(import.meta.dirname, "..");
const modulesRoot = NodePath.join(nitroRoot, "Modules");
const stampPath = NodePath.join(nitroRoot, ".nitro/nitrogen-inputs.sha256");

function* files(directory: string): Generator<string> {
  for (const entry of NodeFS.readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const absolute = NodePath.join(directory, entry.name);
    if (entry.isDirectory()) yield* files(absolute);
    else yield absolute;
  }
}

/** The modules' specs and configs, and the locked Nitro versions that generate from them. */
function nitrogenInputsHash(): string {
  const hash = NodeCrypto.createHash("sha256");
  const modules = NodeFS.readdirSync(modulesRoot)
    .filter((name) => NodeFS.existsSync(NodePath.join(modulesRoot, name, "nitro.json")))
    .sort();
  for (const name of modules) {
    const module = NodePath.join(modulesRoot, name);
    for (const file of [NodePath.join(module, "nitro.json"), ...files(NodePath.join(module, "src"))])
      hash.update(`${NodePath.relative(nitroRoot, file)}\0`).update(NodeFS.readFileSync(file));
  }
  const lockfile = NodeFS.readFileSync(NodePath.join(nitroRoot, "../../pnpm-lock.yaml"), "utf8");
  hash.update(lockfile.split("\n").filter((line) => /nitro/i.test(line)).join("\n"));
  return hash.digest("hex");
}

function missingOutput(): string[] {
  return NodeFS.readdirSync(modulesRoot).filter(
    (name) =>
      NodeFS.existsSync(NodePath.join(modulesRoot, name, "nitro.json")) &&
      !NodeFS.existsSync(NodePath.join(modulesRoot, name, "nitrogen/generated")),
  );
}

if (import.meta.main) {
  const inputs = nitrogenInputsHash();
  const stamp = NodeFS.existsSync(stampPath) ? NodeFS.readFileSync(stampPath, "utf8").trim() : null;
  const missing = missingOutput();
  if (process.argv.includes("--always") || missing.length > 0 || stamp !== inputs) {
    if (!process.argv.includes("--always"))
      console.error(
        missing.length > 0
          ? `nitrogen output missing for ${missing.join(", ")}; running nitro-ui prepare.`
          : "Nitro module specs changed since the last nitro-ui prepare; running it again.",
      );
    const result = NodeChildProcess.spawnSync("nitro-ui", ["prepare"], {
      cwd: nitroRoot,
      stdio: "inherit",
    });
    if (result.status !== 0) {
      console.error(
        result.error ? `nitro-ui prepare failed: ${result.error.message}` : "nitro-ui prepare failed.",
      );
      process.exit(result.status ?? 1);
    }
    NodeFS.mkdirSync(NodePath.dirname(stampPath), { recursive: true });
    NodeFS.writeFileSync(stampPath, `${inputs}\n`);
  }
}
