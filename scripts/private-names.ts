// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - A one-shot check; synchronous Node APIs keep it small.
// Fails when a tracked or untracked file names something that must stay out of a public
// repository (host names, addresses, personal paths). The names are kept out of the repo:
// one per line in the file T3CODE_PRIVATE_NAMES_FILE points to, else `.private-names`
// (gitignored) in the checkout's top level, else ~/.config/t3code/private-names. A hit is reported as file:line only, so the
// failure output never repeats the name.
//
//   node scripts/private-names.ts     scan every tracked and untracked file
//
// check:changed runs the same scan over the changed files.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

export interface PrivateNameHit {
  readonly path: string;
  readonly line: number;
  readonly entry: string;
}

export type DenyList =
  | { readonly kind: "skipped"; readonly reason: string }
  | { readonly kind: "list"; readonly entries: ReadonlyArray<string>; readonly source: string };

const DEFAULT_FILE = ".private-names";
// Vendored upstream references are never ours to scrub.
const VENDORED = /^\.repos\//;

export const parseDenyList = (text: string): ReadonlyArray<string> =>
  text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// An entry matches as a whole token: it is not preceded or followed by a letter or digit
// where it starts or ends with one, so `host1` does not hit `host12` while `203.0.113.` hits `203.0.113.4`.
const entryPattern = (entry: string) =>
  new RegExp(
    `${/^\w/.test(entry) ? "(?<![A-Za-z0-9])" : ""}${escapeRegExp(entry)}${/\w$/.test(entry) ? "(?![A-Za-z0-9])" : ""}`,
    "i",
  );

export const findPrivateNames = (
  files: ReadonlyArray<{ readonly path: string; readonly content: string }>,
  entries: ReadonlyArray<string>,
): ReadonlyArray<PrivateNameHit> => {
  const patterns = entries.map((entry) => ({ entry, pattern: entryPattern(entry) }));
  const hits: Array<PrivateNameHit> = [];
  for (const file of files) {
    if (file.content.includes("\0")) continue;
    file.content.split("\n").forEach((text, index) => {
      for (const { entry, pattern } of patterns) {
        if (pattern.test(text)) hits.push({ path: file.path, line: index + 1, entry });
      }
    });
  }
  return hits;
};

// An explicit file that cannot be read is an error: a typo must not turn the guard off.
export const loadDenyList = (
  root: string,
  env: Readonly<Record<string, string | undefined>>,
  home = NodeOS.homedir(),
): DenyList => {
  const explicit = env.T3CODE_PRIVATE_NAMES_FILE;
  const candidates = explicit
    ? [NodePath.resolve(explicit)]
    : [NodePath.join(root, DEFAULT_FILE), NodePath.join(home, ".config/t3code/private-names")];
  for (const file of candidates) {
    try {
      return {
        kind: "list",
        entries: parseDenyList(NodeFS.readFileSync(file, "utf8")),
        source: file,
      };
    } catch (error) {
      if (!explicit && (error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw new Error(`private names: cannot read ${file}: ${(error as Error).message}`, {
        cause: error,
      });
    }
  }
  return {
    kind: "skipped",
    reason: `no deny list: set T3CODE_PRIVATE_NAMES_FILE or create ${DEFAULT_FILE}`,
  };
};

// Symlinks and files gone since the listing are skipped: only regular files hold text we ship.
export const scanFiles = (
  root: string,
  paths: ReadonlyArray<string>,
  entries: ReadonlyArray<string>,
): ReadonlyArray<PrivateNameHit> => {
  const files = paths.flatMap((path) => {
    if (VENDORED.test(path)) return [];
    const full = NodePath.join(root, path);
    try {
      if (!NodeFS.lstatSync(full).isFile()) return [];
      return [{ path, content: NodeFS.readFileSync(full, "utf8") }];
    } catch {
      return [];
    }
  });
  return findPrivateNames(files, entries);
};

export const formatHits = (hits: ReadonlyArray<PrivateNameHit>): string =>
  [
    ...hits.map((hit) => `${hit.path}:${hit.line}`),
    `${hits.length} place${hits.length === 1 ? "" : "s"} name something on the private-names list; replace it with a neutral name or move it to config.`,
  ].join("\n");

const listFiles = (root: string) =>
  NodeChildProcess.execFileSync(
    "git",
    ["-c", "core.quotePath=false", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
  )
    .split("\0")
    .filter(Boolean);

if (import.meta.main) {
  try {
    const root = NodeChildProcess.execFileSync("git", ["rev-parse", "--show-toplevel"], {
      encoding: "utf8",
    }).trim();
    const list = loadDenyList(root, process.env);
    if (list.kind === "skipped") {
      console.log(`private names: skipped, ${list.reason}`);
    } else {
      const hits = scanFiles(root, listFiles(root), list.entries);
      if (hits.length > 0) {
        console.error(formatHits(hits));
        process.exitCode = 1;
      } else {
        console.log(`private names: none found (${list.entries.length} entries)`);
      }
    }
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
