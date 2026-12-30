// oxlint-disable effecttsgo/node-builtin-import -- The sweep works on raw files and SQLite handles while no server runs.
// `t3 redact` works on raw files and SQLite databases, so tables and formats added later are covered.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeZlib from "node:zlib";

export const REDACTION_MARKER = "[redacted]";
export const MIN_SECRET_LENGTH = 8;

const CHUNK_BYTES = 4 * 1024 * 1024;
const SQLITE_HEADER = Buffer.from("SQLite format 3\0");
// Rewriting a sign-in file would log the provider out; a leaked sign-in has to be rotated instead.
const CREDENTIAL_FILES = new Set(["auth.json", ".credentials.json"]);
const SKIPPED_DIRECTORIES = new Set([".git", "node_modules"]);

export interface RedactionReport {
  /** Database values rewritten, per database file. */
  readonly databases: Map<string, number>;
  readonly files: Array<string>;
  /** Paths that still hold a value, or could not be read or rewritten. */
  readonly remaining: Array<string>;
}

const unicodeEscape = (character: string) =>
  `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`;

/** The value raw, inside (nested) JSON strings as JS, Go or Python write them, in URLs and base64. */
export function secretForms(values: ReadonlyArray<string>): ReadonlyArray<string> {
  const forms = new Set<string>();
  for (const value of values) {
    let form = value;
    for (let depth = 0; depth < 4; depth++) {
      forms.add(form);
      const json = JSON.stringify(form).slice(1, -1);
      forms.add(json.replace(/[<>&\u2028\u2029]/g, unicodeEscape));
      forms.add(json.replace(/[\u0080-\uffff]/g, unicodeEscape));
      forms.add(json.replaceAll("/", "\\/"));
      form = json;
    }
    const url = encodeURIComponent(value);
    forms.add(url);
    forms.add(url.replace(/%[0-9A-F]{2}/g, (code) => code.toLowerCase()));
    forms.add(url.replaceAll("%20", "+"));
    forms.add(Buffer.from(value).toString("base64").replace(/=+$/, ""));
  }
  // Longest first, so an escaped form is not left half-replaced by a shorter one.
  return [...forms].sort((a, b) => b.length - a.length);
}

function replaceBytes(data: Buffer, needles: ReadonlyArray<Buffer>): Buffer {
  let current = data;
  for (const needle of needles) {
    let at = current.indexOf(needle);
    if (at === -1) continue;
    const parts: Array<Buffer> = [];
    let from = 0;
    for (; at !== -1; at = current.indexOf(needle, from)) {
      parts.push(current.subarray(from, at), Buffer.from(REDACTION_MARKER));
      from = at + needle.length;
    }
    parts.push(current.subarray(from));
    current = Buffer.concat(parts);
  }
  return current;
}

// Chunked, since session transcripts outgrow what one string or buffer should hold.
function fileContains(path: string, needles: ReadonlyArray<Buffer>): boolean {
  const overlap = Math.max(...needles.map((needle) => needle.length)) - 1;
  const buffer = Buffer.alloc(CHUNK_BYTES + overlap);
  const fd = NodeFS.openSync(path, "r");
  try {
    let held = 0;
    for (;;) {
      const read = NodeFS.readSync(fd, buffer, held, buffer.length - held, null);
      if (read === 0) return false;
      const view = buffer.subarray(0, held + read);
      if (needles.some((needle) => view.includes(needle))) return true;
      held = Math.min(overlap, view.length);
      view.copy(buffer, 0, view.length - held);
    }
  } finally {
    NodeFS.closeSync(fd);
  }
}

function replaceFileContents(path: string, write: (fd: number) => void) {
  const stat = NodeFS.statSync(path);
  const temporary = `${path}.redacting`;
  const fd = NodeFS.openSync(temporary, "w", stat.mode);
  try {
    write(fd);
    NodeFS.fsyncSync(fd);
  } finally {
    NodeFS.closeSync(fd);
  }
  try {
    NodeFS.chownSync(temporary, stat.uid, stat.gid);
  } catch {
    // Only root can hand a file to another user; running as the owner needs no change.
  }
  NodeFS.renameSync(temporary, path);
}

function writeAll(fd: number, data: Buffer) {
  for (let offset = 0; offset < data.length;) {
    offset += NodeFS.writeSync(fd, data, offset);
  }
}

function rewritePlainFile(path: string, needles: ReadonlyArray<Buffer>) {
  const overlap = Math.max(...needles.map((needle) => needle.length)) - 1;
  replaceFileContents(path, (out) => {
    const input = NodeFS.openSync(path, "r");
    try {
      const chunk = Buffer.alloc(CHUNK_BYTES);
      let pending: Buffer = Buffer.alloc(0);
      for (;;) {
        const read = NodeFS.readSync(input, chunk, 0, chunk.length, null);
        pending = replaceBytes(Buffer.concat([pending, chunk.subarray(0, read)]), needles);
        // Hold back a tail that may be the start of a value continuing in the next chunk.
        const flush = read === 0 ? pending.length : Math.max(0, pending.length - overlap);
        writeAll(out, pending.subarray(0, flush));
        pending = Buffer.from(pending.subarray(flush));
        if (read === 0) return;
      }
    } finally {
      NodeFS.closeSync(input);
    }
  });
}

const codecFor = (path: string) =>
  path.endsWith(".gz")
    ? { decode: NodeZlib.gunzipSync, encode: NodeZlib.gzipSync }
    : path.endsWith(".zst")
      ? { decode: NodeZlib.zstdDecompressSync, encode: NodeZlib.zstdCompressSync }
      : null;

/** Returns whether the file held a value; `rewrite` replaces it. */
function redactFile(path: string, needles: ReadonlyArray<Buffer>, rewrite: boolean): boolean {
  const codec = codecFor(path);
  if (codec === null) {
    if (!fileContains(path, needles)) return false;
    if (rewrite) rewritePlainFile(path, needles);
    return true;
  }
  const decoded = codec.decode(NodeFS.readFileSync(path));
  if (!needles.some((needle) => decoded.includes(needle))) return false;
  if (rewrite) {
    const encoded = codec.encode(replaceBytes(decoded, needles));
    replaceFileContents(path, (fd) => writeAll(fd, encoded));
  }
  return true;
}

const quote = (identifier: string) => `"${identifier.replaceAll('"', '""')}"`;

/**
 * Rewrites the text and blob values that hold a value, then drops the old pages. Works on bytes,
 * since a JavaScript string round trip truncates at NUL and replaces invalid UTF-8.
 */
const sqliteSidecarSuffixes = ["-wal", "-shm", "-journal"];

function databaseContains(path: string, needles: ReadonlyArray<Buffer>): boolean {
  return ["", ...sqliteSidecarSuffixes].some((suffix) => {
    const file = path + suffix;
    return NodeFS.existsSync(file) && fileContains(file, needles);
  });
}

function redactDatabase(path: string, values: ReadonlyArray<string>): number {
  const needles = secretForms(values).map((form) => Buffer.from(form));
  const db = new NodeSqlite.DatabaseSync(path, { enableForeignKeyConstraints: false });
  try {
    db.function("t3_holds", { deterministic: true }, (value) =>
      value instanceof Uint8Array && needles.some((needle) => Buffer.from(value).includes(needle))
        ? 1
        : 0,
    );
    db.function("t3_redact", { deterministic: true }, (value) =>
      replaceBytes(Buffer.from(value as Uint8Array), needles),
    );
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA secure_delete = ON");
    const tables = db
      .prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'table'")
      .all() as Array<{ name: string; sql: string | null }>;
    const virtual = tables.filter((table) => /^CREATE VIRTUAL TABLE/i.test(table.sql ?? ""));
    const storedFts = new Set(
      virtual
        .filter(
          ({ name, sql }) =>
            /\bUSING\s+fts5\s*\(/i.test(sql ?? "") &&
            tables.some((table) => table.name === `${name}_content`),
        )
        .map(({ name }) => name),
    );
    let changed = 0;
    db.exec("BEGIN IMMEDIATE");
    for (const { name } of tables) {
      // Internal-content FTS stores transcript text itself. Other indexes are rebuilt from their
      // source rows, and SQLite maintains the shadow tables when the virtual table is updated.
      if (
        !storedFts.has(name) &&
        virtual.some((table) => name === table.name || name.startsWith(`${table.name}_`))
      )
        continue;
      if (name.startsWith("sqlite_")) continue;
      const columns = db.prepare(`PRAGMA table_info(${quote(name)})`).all() as Array<{
        name: string;
      }>;
      for (const column of columns) {
        const target = quote(column.name);
        changed += Number(
          db
            .prepare(
              `UPDATE ${quote(name)} SET ${target} = CASE typeof(${target})
                 WHEN 'text' THEN CAST(t3_redact(CAST(${target} AS BLOB)) AS TEXT)
                 ELSE t3_redact(${target}) END
               WHERE typeof(${target}) IN ('text', 'blob') AND t3_holds(CAST(${target} AS BLOB))`,
            )
            .run().changes,
        );
      }
    }
    db.exec("COMMIT");
    // Another program's database is left alone unless it holds a value, live or in freed pages.
    if (changed === 0 && !databaseContains(path, needles)) return 0;
    for (const table of virtual) {
      try {
        db.exec(`INSERT INTO ${quote(table.name)}(${quote(table.name)}) VALUES ('rebuild')`);
      } catch {
        // Contentless indexes have no rows to rebuild from; T3 refills its own afterwards.
      }
    }
    // VACUUM drops freed pages, which still hold earlier copies of deleted or rewritten rows.
    db.exec("VACUUM");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    return changed;
  } finally {
    db.close();
  }
}

function isSqlite(path: string): boolean {
  const header = Buffer.alloc(SQLITE_HEADER.length);
  const fd = NodeFS.openSync(path, "r");
  try {
    NodeFS.readSync(fd, header, 0, header.length, 0);
  } finally {
    NodeFS.closeSync(fd);
  }
  return header.equals(SQLITE_HEADER);
}

/** Redacts every file and database under `roots`, then reads them all again. */
export function redactPaths(input: {
  readonly roots: ReadonlyArray<string>;
  readonly skip: ReadonlyArray<string>;
  readonly values: ReadonlyArray<string>;
}): RedactionReport {
  const needles = secretForms(input.values).map((form) => Buffer.from(form));
  const report: RedactionReport = { databases: new Map(), files: [], remaining: [] };
  const skip = new Set(input.skip.map((path) => NodePath.resolve(path)));

  const walk = (visit: (path: string) => void) => {
    const seen = new Set<string>();
    // Deeper links lead into checkouts and dotfiles; a linked folder directly in a root is how
    // provider homes share their transcript folders.
    const enter = (path: string, depth: number) => {
      if (skip.has(path)) return;
      try {
        if (depth > 0 && NodeFS.lstatSync(path).isSymbolicLink()) {
          if (depth > 1 || !NodeFS.statSync(path).isDirectory()) return;
        }
        const real = NodeFS.realpathSync(path);
        if (seen.has(real) || skip.has(real)) return;
        seen.add(real);
        const stat = NodeFS.statSync(real);
        if (stat.isDirectory()) {
          for (const name of NodeFS.readdirSync(real)) {
            if (!SKIPPED_DIRECTORIES.has(name)) enter(NodePath.join(real, name), depth + 1);
          }
        } else if (stat.isFile()) {
          visit(real);
        }
      } catch (cause) {
        // Only the error code: a message could quote file contents.
        const code = (cause as NodeJS.ErrnoException).code ?? (cause as Error).name;
        if (code !== "ENOENT") report.remaining.push(`${path} (${code})`);
      }
    };
    for (const root of input.roots) {
      const resolved = NodePath.resolve(root);
      enter(resolved, 0);
      if (NodeFS.existsSync(resolved) && NodeFS.statSync(resolved).isFile()) {
        for (const suffix of sqliteSidecarSuffixes) enter(resolved + suffix, 0);
      }
    }
  };

  walk((path) => {
    if (/-(wal|shm|journal)$/.test(path)) return;
    if (CREDENTIAL_FILES.has(NodePath.basename(path))) return;
    if (isSqlite(path)) {
      report.databases.set(path, redactDatabase(path, input.values));
    } else if (redactFile(path, needles, true)) {
      report.files.push(path);
    }
  });
  walk((path) => {
    if (redactFile(path, needles, false)) report.remaining.push(path);
  });
  return report;
}

const CONTENT_KEYS = new Set(["text", "output", "input", "result", "command", "prompt", "diff"]);
// Shorter content strings ("done", a file name) would blank unrelated history.
const MIN_ITEM_CONTENT_LENGTH = 24;

/** The content of one message or turn item, so it can be redacted without typing it. */
export function itemContent(dbPath: string, id: string): ReadonlyArray<string> {
  const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db
      .prepare(
        `SELECT payload_json FROM orchestration_v2_projection_messages WHERE message_id = ?
         UNION ALL
         SELECT payload_json FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ?`,
      )
      .all(id, id) as Array<{ payload_json: string }>;
    const found = new Set<string>();
    const visit = (node: unknown, inContent: boolean) => {
      if (typeof node === "string") {
        if (inContent && node.length >= MIN_ITEM_CONTENT_LENGTH) found.add(node);
      } else if (typeof node === "object" && node !== null) {
        for (const [key, value] of Object.entries(node)) {
          visit(value, inContent || CONTENT_KEYS.has(key));
        }
      }
    };
    for (const row of rows) {
      try {
        visit(JSON.parse(row.payload_json), false);
      } catch {
        // A parse error would quote the payload, and with it the secret.
      }
    }
    return [...found];
  } finally {
    db.close();
  }
}
