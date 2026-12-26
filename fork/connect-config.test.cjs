"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  readConnectConfig,
  publicBuildEnv,
  checkDist,
  checkNitroSource,
} = require("./connect-config.cjs");

const OURS = {
  relayUrl: "https://relay.example.net",
  clerkPublishableKey: "pk_live_ours",
  clerkJwtTemplate: "t3-relay",
  clerkCliOAuthClientId: "ourclient",
  hostedAppUrl: "https://app.example.net",
};
const EXAMPLE = [
  "T3CODE_CLERK_PUBLISHABLE_KEY=pk_live_upstream",
  "T3CODE_CLERK_JWT_TEMPLATE=t3-relay",
  "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID=upstreamclient",
  "T3CODE_RELAY_URL=https://relay.upstream.test",
  "# T3CODE_HOSTED_APP_URL=https://nightly.app.upstream.test",
  "",
].join("\n");

const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), "connect-config-"));
const files = (config) => {
  const dir = scratch();
  const configFile = path.join(dir, "connect.config.json");
  const envExample = path.join(dir, ".env.example");
  fs.writeFileSync(configFile, JSON.stringify(config));
  fs.writeFileSync(envExample, EXAMPLE);
  return { dir, configFile, envExample };
};

test("the checked-in file is empty and valid", () => {
  const { configured } = readConnectConfig();
  assert.equal(configured, false);
});

test("an empty file keeps upstream's values", () => {
  const { configFile, envExample } = files({});
  const env = publicBuildEnv({ configFile, envExample });
  assert.equal(env.T3CODE_RELAY_URL, "https://relay.upstream.test");
  assert.equal(env.T3CODE_HOSTED_APP_URL, undefined);
});

test("a filled file replaces all five values", () => {
  const { configFile, envExample } = files(OURS);
  const env = publicBuildEnv({ configFile, envExample });
  assert.deepEqual(env, {
    T3CODE_CLERK_PUBLISHABLE_KEY: "pk_live_ours",
    T3CODE_CLERK_JWT_TEMPLATE: "t3-relay",
    T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "ourclient",
    T3CODE_RELAY_URL: "https://relay.example.net",
    T3CODE_HOSTED_APP_URL: "https://app.example.net",
  });
});

test("a half-filled file fails and names what is missing", () => {
  const { configFile } = files({ relayUrl: OURS.relayUrl });
  assert.throws(() => readConnectConfig(configFile), /clerkPublishableKey.*empty/);
});

test("a relay URL with a path or without https fails", () => {
  for (const relayUrl of ["http://relay.example.net", "https://relay.example.net/v1"]) {
    const { configFile } = files({ ...OURS, relayUrl });
    assert.throws(() => readConnectConfig(configFile), /https origin/);
  }
});

test("a build that still carries upstream's relay fails the dist check", () => {
  const { dir, configFile, envExample } = files(OURS);
  const dist = path.join(dir, "dist");
  fs.mkdirSync(dist);
  fs.writeFileSync(
    path.join(dist, "bin.mjs"),
    'const a="https://relay.example.net";const k="pk_live_upstream";',
  );
  const failures = checkDist(dist, { configFile, envExample });
  assert.equal(failures.length, 1);
  assert.match(failures[0], /upstream's clerkPublishableKey/);
});

test("a build that never names our relay fails the dist check", () => {
  const { dir, configFile, envExample } = files(OURS);
  const dist = path.join(dir, "dist");
  fs.mkdirSync(dist);
  fs.writeFileSync(path.join(dist, "bin.mjs"), "const a=1;");
  assert.match(checkDist(dist, { configFile, envExample })[0], /ignored it/);
});

test("a clean build passes, and an empty file checks nothing", () => {
  const { dir, configFile, envExample } = files(OURS);
  const dist = path.join(dir, "dist");
  fs.mkdirSync(dist);
  fs.writeFileSync(path.join(dist, "bin.mjs"), 'const a="https://relay.example.net";');
  assert.deepEqual(checkDist(dist, { configFile, envExample }), []);
  const empty = files({});
  assert.deepEqual(checkDist(dist, { configFile: empty.configFile, envExample }), []);
});

test("the nitro client's copy must match the configured values", () => {
  const { dir, configFile } = files(OURS);
  const target = path.join(dir, "apps", "mobile-nitro", "src", "cloud");
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(
    path.join(target, "config.ts"),
    'export const CLERK_PUBLISHABLE_KEY = "pk_live_upstream";\nexport const CLERK_RELAY_JWT_TEMPLATE = "t3-relay";\nexport const RELAY_URL = "https://relay.upstream.test";\n',
  );
  const failures = checkNitroSource(dir, { configFile });
  assert.equal(failures.length, 2);
});
