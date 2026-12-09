// Syncs Nix-declared global instruction files into a T3 Code server's
// userdata/settings.json under `.agentInstructionFiles`, so every provider T3
// runs (Claude, Codex, Antigravity, and future drivers) reads the same global
// rules from one provider-neutral place. Unrelated settings stay untouched.
//
// Usage:
//   node t3-instruction-files.cjs <settings.json> <path1> [path2 ...]
'use strict';
const fs = require('node:fs');
const path = require('node:path');

function normalizePaths(rawPaths) {
  const seen = new Set();
  const out = [];
  for (const raw of rawPaths) {
    const trimmed = String(raw || '').trim();
    if (!trimmed || (!path.isAbsolute(trimmed) && !trimmed.startsWith('~/'))) {
      throw new Error(`instruction file path must be absolute or start with ~/: ${raw}`);
    }
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function parseArgs(argv) {
  const [file, ...rawPaths] = argv;
  if (!file || rawPaths.length === 0) {
    console.error('usage: t3-instruction-files <settings.json> <path1> [path2 ...]');
    process.exit(2);
  }
  let files;
  try {
    files = normalizePaths(rawPaths);
  } catch (error) {
    console.error(`t3-instruction-files: ${error.message}`);
    process.exit(2);
  }
  return { file, files };
}

function syncFile({ file, files }) {
  const normalized = normalizePaths(files);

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
      console.error(`t3-instruction-files: ${file} is not readable JSON (${error.message}); left as it is`);
      process.exit(1);
    }
  }

  const prev = settings.agentInstructionFiles;
  const contentUnchanged = existed && JSON.stringify(prev) === JSON.stringify(normalized);

  if (contentUnchanged) {
    if (existingMode !== 0o600) {
      fs.chmodSync(file, 0o600);
      return { changed: true, chmodOnly: true };
    }
    return { changed: false };
  }

  settings.agentInstructionFiles = normalized;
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

module.exports = { normalizePaths, syncFile };
