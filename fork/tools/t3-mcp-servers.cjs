// Syncs Nix-declared global MCP servers into a T3 Code server's
// userdata/settings.json under `.mcpServers`, so every provider T3 runs
// (Claude, Codex, Antigravity, and future drivers) receives the same set from
// one provider-neutral place. Unrelated settings and user-added MCP servers
// stay untouched.
//
// Usage:
//   node t3-mcp-servers.cjs <settings.json> --servers <servers.json> \
//     [--auth-file <path>] [--auth-base <url-prefix>] [--home <dir>]
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

function expandHome(str, home) {
  return String(str).replaceAll('%h', home);
}

function toT3Entry(spec, { home, auth, authBase }) {
  if (!isObj(spec)) {
    throw new Error('server spec must be an object');
  }
  if (spec.type === 'stdio') {
    const envObj = isObj(spec.env) ? spec.env : {};
    const env = Object.entries(envObj).map(([name, value]) => ({
      name,
      value: expandHome(value, home),
      sensitive: false,
    }));
    return {
      enabled: true,
      transport: {
        type: 'stdio',
        command: expandHome(spec.command, home),
        args: (Array.isArray(spec.args) ? spec.args : []).map((a) => expandHome(a, home)),
        env,
      },
    };
  }
  if (spec.type === 'http') {
    const headers = [];
    if (isObj(spec.headers)) {
      for (const [name, value] of Object.entries(spec.headers)) {
        headers.push({ name, value: String(value), sensitive: false });
      }
    }
    if (auth && authBase && typeof spec.url === 'string' && spec.url.startsWith(authBase)) {
      const idx = headers.findIndex((h) => h.name.toLowerCase() === 'authorization');
      const authHeader = { name: 'Authorization', value: `Basic ${auth}`, sensitive: true };
      if (idx >= 0) headers[idx] = authHeader;
      else headers.push(authHeader);
    }
    return {
      enabled: true,
      transport: {
        type: 'http',
        url: spec.url,
        headers,
      },
    };
  }
  throw new Error(`unsupported MCP transport type: ${spec.type}`);
}

function mergeMcpServers(current, specs, opts) {
  const next = isObj(current) ? structuredClone(current) : {};
  for (const [name, spec] of Object.entries(specs)) {
    next[name] = toT3Entry(spec, opts);
  }
  return next;
}

function parseArgs(argv) {
  let file = null;
  let serversFile = null;
  let authFile = null;
  let authBase = '';
  let home = process.env.HOME || '';
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--servers') serversFile = argv[++i];
    else if (a === '--auth-file') authFile = argv[++i];
    else if (a === '--auth-base') authBase = argv[++i] || '';
    else if (a === '--home') home = argv[++i] || '';
    else if (!a.startsWith('--') && !file) file = a;
    else {
      console.error(`t3-mcp-servers: unknown argument ${a}`);
      process.exit(2);
    }
  }
  if (!file || !serversFile) {
    console.error('usage: t3-mcp-servers <settings.json> --servers <servers.json> [--auth-file <path>] [--auth-base <url-prefix>] [--home <dir>]');
    process.exit(2);
  }
  return { file, serversFile, authFile, authBase, home };
}

function readAuthBase64(authFile) {
  if (!authFile) return '';
  try {
    const raw = fs.readFileSync(authFile);
    return raw.length > 0 ? raw.toString('base64') : '';
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'EACCES') return '';
    throw error;
  }
}

function syncFile({ file, serversFile, authFile, authBase, home }) {
  const specs = JSON.parse(fs.readFileSync(serversFile, 'utf8'));
  const auth = readAuthBase64(authFile);

  let settings = {};
  let existed = true;
  let existingMode = null;
  try {
    settings = JSON.parse(fs.readFileSync(file, 'utf8'));
    existingMode = fs.statSync(file).mode & 0o777;
  } catch (error) {
    if (error.code === 'ENOENT') {
      existed = false;
    } else {
      console.error(`t3-mcp-servers: ${file} is not readable JSON (${error.message}); left as it is`);
      process.exit(1);
    }
  }

  const prev = settings.mcpServers;
  const next = mergeMcpServers(prev, specs, { home, auth, authBase });
  const contentUnchanged = existed && JSON.stringify(prev) === JSON.stringify(next);

  if (contentUnchanged) {
    if (existingMode !== 0o600) {
      fs.chmodSync(file, 0o600);
      return { changed: true, chmodOnly: true };
    }
    return { changed: false };
  }

  settings.mcpServers = next;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
  return { changed: true, chmodOnly: false };
}

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  syncFile(args);
}

module.exports = { expandHome, toT3Entry, mergeMcpServers, readAuthBase64, syncFile };
