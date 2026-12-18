"use strict";
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { mergeMcpServers, syncFile } = require("./t3-mcp-servers.cjs");

function mkTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "t3-mcp-servers-"));
}

const SAMPLE_SPECS = {
  neubuy: { type: "http", url: "https://neubuy.example.test/mcp", timeout: 600000 },
  browser: { type: "http", url: "https://neubuy.example.test/browser-mcp", timeout: 600000 },
  external: { type: "http", url: "https://other.example.test/mcp" },
  neuland: { type: "stdio", command: "/nix/store/abc-neuland/bin/neuland-mcp", args: [], env: {} },
  solidcraft: {
    type: "stdio",
    command: "/nix/store/def-solidcraft/bin/solidcraft-cli",
    args: ["mcp", "--allow-path", "%h/Documents/3D"],
    env: { DATA_DIR: "%h/.local/share/solidcraft" },
  },
};

describe("mergeMcpServers", () => {
  it("converts stdio and http specs to T3 schema with sensitive Basic auth for matching base", () => {
    const auth = Buffer.from("svc:secret-pass").toString("base64");
    const merged = mergeMcpServers(undefined, SAMPLE_SPECS, {
      home: "/home/u",
      auth,
      authBase: "https://neubuy.example.test/",
    });

    assert.deepEqual(merged.neubuy, {
      enabled: true,
      transport: {
        type: "http",
        url: "https://neubuy.example.test/mcp",
        headers: [{ name: "Authorization", value: `Basic ${auth}`, sensitive: true }],
      },
    });
    assert.deepEqual(merged.external, {
      enabled: true,
      transport: {
        type: "http",
        url: "https://other.example.test/mcp",
        headers: [],
      },
    });
    assert.deepEqual(merged.neuland, {
      enabled: true,
      transport: {
        type: "stdio",
        command: "/nix/store/abc-neuland/bin/neuland-mcp",
        args: [],
        env: [],
      },
    });
    assert.deepEqual(merged.solidcraft, {
      enabled: true,
      transport: {
        type: "stdio",
        command: "/nix/store/def-solidcraft/bin/solidcraft-cli",
        args: ["mcp", "--allow-path", "/home/u/Documents/3D"],
        env: [{ name: "DATA_DIR", value: "/home/u/.local/share/solidcraft", sensitive: false }],
      },
    });
  });

  it("preserves user-added MCP servers while updating Nix-declared ones", () => {
    const existing = {
      custom: {
        enabled: true,
        transport: { type: "stdio", command: "/usr/bin/my-mcp", args: [], env: [] },
      },
      neuland: {
        enabled: true,
        transport: {
          type: "stdio",
          command: "/nix/store/old-neuland/bin/neuland-mcp",
          args: [],
          env: [],
        },
      },
    };
    const merged = mergeMcpServers(
      existing,
      { neuland: SAMPLE_SPECS.neuland },
      {
        home: "/home/u",
        auth: "",
        authBase: "",
      },
    );

    assert.deepEqual(merged.custom, existing.custom);
    assert.equal(merged.neuland.transport.command, "/nix/store/abc-neuland/bin/neuland-mcp");
  });
});

describe("syncFile", () => {
  it("writes atomically with mode 0600, preserves unrelated settings, and is idempotent", () => {
    const dir = mkTmp();
    try {
      const settingsPath = path.join(dir, "userdata", "settings.json");
      const serversPath = path.join(dir, "servers.json");
      const authPath = path.join(dir, "neubuy-app-auth");

      fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
      fs.writeFileSync(
        settingsPath,
        JSON.stringify(
          {
            linkedEnvironmentsEnabled: true,
            mcpServers: {
              keepme: {
                enabled: true,
                transport: { type: "http", url: "https://keep.test/mcp", headers: [] },
              },
            },
          },
          null,
          2,
        ),
        { mode: 0o644 },
      );
      fs.writeFileSync(serversPath, JSON.stringify(SAMPLE_SPECS));
      fs.writeFileSync(authPath, "svc:topsecret");

      const first = syncFile({
        file: settingsPath,
        serversFile: serversPath,
        authFile: authPath,
        authBase: "https://neubuy.example.test/",
        home: "/home/u",
      });
      assert.equal(first.changed, true);
      assert.equal(fs.statSync(settingsPath).mode & 0o777, 0o600);

      const saved = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
      assert.equal(saved.linkedEnvironmentsEnabled, true);
      assert.equal(saved.mcpServers.keepme.transport.url, "https://keep.test/mcp");
      assert.equal(
        saved.mcpServers.neubuy.transport.headers[0].value,
        `Basic ${Buffer.from("svc:topsecret").toString("base64")}`,
      );
      assert.equal(saved.mcpServers.neubuy.transport.headers[0].sensitive, true);
      assert.deepEqual(saved.mcpServers.solidcraft.transport.args, [
        "mcp",
        "--allow-path",
        "/home/u/Documents/3D",
      ]);

      const mtime1 = fs.statSync(settingsPath).mtimeMs;
      const second = syncFile({
        file: settingsPath,
        serversFile: serversPath,
        authFile: authPath,
        authBase: "https://neubuy.example.test/",
        home: "/home/u",
      });
      assert.equal(second.changed, false);
      assert.equal(fs.statSync(settingsPath).mtimeMs, mtime1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("tightens permissions to 0600 even if content already matches", () => {
    const dir = mkTmp();
    try {
      const settingsPath = path.join(dir, "settings.json");
      const serversPath = path.join(dir, "servers.json");
      fs.writeFileSync(serversPath, JSON.stringify({ neuland: SAMPLE_SPECS.neuland }));

      syncFile({
        file: settingsPath,
        serversFile: serversPath,
        authFile: null,
        authBase: "",
        home: "/home/u",
      });
      fs.chmodSync(settingsPath, 0o644);

      const res = syncFile({
        file: settingsPath,
        serversFile: serversPath,
        authFile: null,
        authBase: "",
        home: "/home/u",
      });
      assert.equal(res.changed, true);
      assert.equal(res.chmodOnly, true);
      assert.equal(fs.statSync(settingsPath).mode & 0o777, 0o600);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("creates settings.json when missing and handles missing auth file gracefully via CLI", () => {
    const dir = mkTmp();
    try {
      const settingsPath = path.join(dir, "fresh", "settings.json");
      const serversPath = path.join(dir, "servers.json");
      fs.writeFileSync(serversPath, JSON.stringify({ neubuy: SAMPLE_SPECS.neubuy }));

      execFileSync(process.execPath, [
        path.join(__dirname, "t3-mcp-servers.cjs"),
        settingsPath,
        "--servers",
        serversPath,
        "--auth-file",
        path.join(dir, "missing-secret"),
        "--auth-base",
        "https://neubuy.example.test/",
        "--home",
        "/home/u",
      ]);

      const saved = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
      assert.deepEqual(saved.mcpServers.neubuy.transport.headers, []);
      assert.equal(fs.statSync(settingsPath).mode & 0o777, 0o600);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
