"use strict";
// The one place the fork's T3 Connect public identifiers live: fork/connect.config.json.
// Empty keeps upstream's values from .env.example; a filled file replaces them in every build the
// fork makes, and `check-dist` fails the release when a build still carries upstream's.
const fs = require("node:fs");
const path = require("node:path");

const CONFIG_FILE = path.join(__dirname, "connect.config.json");
const ENV_EXAMPLE = path.join(__dirname, "..", ".env.example");

// config key -> the build variable every app derives its own from (scripts/lib/public-config.ts).
const ENV_KEYS = {
  relayUrl: "T3CODE_RELAY_URL",
  clerkPublishableKey: "T3CODE_CLERK_PUBLISHABLE_KEY",
  clerkJwtTemplate: "T3CODE_CLERK_JWT_TEMPLATE",
  clerkCliOAuthClientId: "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID",
  hostedAppUrl: "T3CODE_HOSTED_APP_URL",
};
const KEYS = Object.keys(ENV_KEYS);
// Where the nitro mobile client keeps its own copy of the values.
const NITRO_CONFIG = path.join("apps", "mobile-nitro", "src", "cloud", "config.ts");
const TEXT_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".html", ".json", ".css", ".map"]);

const isHttpsOrigin = (value) => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.pathname === "/" && !url.search && !url.hash;
  } catch {
    return false;
  }
};

/** Reads and validates the file. Returns { configured, values }; throws on a half-filled file. */
function readConnectConfig(file = CONFIG_FILE) {
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  const values = {};
  for (const key of KEYS) {
    const value = raw[key] ?? "";
    if (typeof value !== "string") throw new Error(`${file}: ${key} must be a string`);
    values[key] = value.trim();
  }
  const unknown = Object.keys(raw).filter((key) => !KEYS.includes(key));
  if (unknown.length > 0) throw new Error(`${file}: unknown keys ${unknown.join(", ")}`);
  const filled = KEYS.filter((key) => values[key] !== "");
  if (filled.length === 0) return { configured: false, values };
  const missing = KEYS.filter((key) => values[key] === "");
  if (missing.length > 0) {
    throw new Error(
      `${file}: ${filled.join(", ")} is set but ${missing.join(", ")} is empty. Fill all five or none: a client that keeps one of upstream's values signs in against the wrong service.`,
    );
  }
  for (const key of ["relayUrl", "hostedAppUrl"]) {
    if (!isHttpsOrigin(values[key])) {
      throw new Error(`${file}: ${key} must be an https origin without a path, got ${values[key]}`);
    }
  }
  if (!values.clerkPublishableKey.startsWith("pk_")) {
    throw new Error(`${file}: clerkPublishableKey must start with pk_`);
  }
  return { configured: true, values };
}

/** T3CODE_* lines of .env.example, the public identifiers upstream's own release builds with. */
function readUpstreamPublicEnv(file = ENV_EXAMPLE) {
  return Object.fromEntries(
    fs
      .readFileSync(file, "utf8")
      .split("\n")
      .filter((line) => /^T3CODE_[A-Z_]+=/.test(line))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1).trim()]),
  );
}

/** The environment every fork build starts with: upstream's values, replaced by ours when set. */
function publicBuildEnv({ configFile = CONFIG_FILE, envExample = ENV_EXAMPLE } = {}) {
  const env = readUpstreamPublicEnv(envExample);
  const { configured, values } = readConnectConfig(configFile);
  if (configured) for (const key of KEYS) env[ENV_KEYS[key]] = values[key];
  return env;
}

function* walkText(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walkText(full);
    else if (TEXT_EXTENSIONS.has(path.extname(entry.name))) yield full;
  }
}

/**
 * Failures of a build directory (apps/server/dist holds the server and the web client). With nothing
 * configured there is nothing to check. Configured: our relay URL must be in the output, and none of
 * upstream's values it replaced may be.
 */
function checkDist(dir, { configFile = CONFIG_FILE, envExample = ENV_EXAMPLE } = {}) {
  const { configured, values } = readConnectConfig(configFile);
  if (!configured) return [];
  const upstream = readUpstreamPublicEnv(envExample);
  const failures = [];
  const forbidden = ["relayUrl", "clerkPublishableKey", "clerkCliOAuthClientId"]
    .map((key) => [key, upstream[ENV_KEYS[key]]])
    .filter(([key, value]) => value && value !== values[key]);
  let sawRelayUrl = false;
  for (const file of walkText(dir)) {
    const text = fs.readFileSync(file, "utf8");
    if (text.includes(values.relayUrl)) sawRelayUrl = true;
    for (const [key, value] of forbidden) {
      if (text.includes(value)) {
        failures.push(`${path.relative(dir, file)} still carries upstream's ${key} (${value})`);
      }
    }
  }
  if (!sawRelayUrl) {
    failures.push(
      `${dir} has no file naming the configured relay ${values.relayUrl}: the build ignored it`,
    );
  }
  return failures;
}

/** Failures of the nitro mobile client's checked-in copy; run before any build of that app. */
function checkNitroSource(root, { configFile = CONFIG_FILE } = {}) {
  const { configured, values } = readConnectConfig(configFile);
  if (!configured) return [];
  const text = fs.readFileSync(path.join(root, NITRO_CONFIG), "utf8");
  return [
    ["RELAY_URL", values.relayUrl],
    ["CLERK_PUBLISHABLE_KEY", values.clerkPublishableKey],
    ["CLERK_RELAY_JWT_TEMPLATE", values.clerkJwtTemplate],
  ]
    .filter(([name, value]) => !text.includes(`${name} = ${JSON.stringify(value)}`))
    .map(
      ([name]) =>
        `${NITRO_CONFIG} ${name} is not the configured value; it would build against upstream's relay`,
    );
}

module.exports = { readConnectConfig, publicBuildEnv, checkDist, checkNitroSource, ENV_KEYS };

if (require.main === module) {
  const [command, arg] = process.argv.slice(2);
  try {
    if (command === "env") {
      for (const [name, value] of Object.entries(publicBuildEnv())) console.log(`${name}=${value}`);
    } else if (command === "check-dist" || command === "check-nitro") {
      const failures = command === "check-dist" ? checkDist(arg) : checkNitroSource(arg ?? ".");
      for (const failure of failures) console.error(failure);
      if (failures.length > 0) process.exit(1);
    } else {
      console.error("usage: connect-config.cjs env | check-dist <dir> | check-nitro <repo root>");
      process.exit(2);
    }
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
