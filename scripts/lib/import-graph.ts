// A file's type errors and type-aware lint results depend only on itself and what it
// imports, so a change can alter only the results of the files that import it, directly or
// not. Resolution errs wide: a specifier that names no export reaches the whole package.

export interface WorkspacePackage {
  readonly name: string;
  readonly dir: string;
  readonly exports?: unknown;
}

// tsconfig `paths` of a package, such as `~/*` -> `./src/*` in apps/web.
export interface PathAlias {
  readonly dir: string;
  readonly prefix: string;
  readonly target: string;
}

export interface ImportGraphInput {
  // Repo-relative paths with "/" separators, and each file's source text.
  readonly sources: ReadonlyMap<string, string>;
  readonly packages: ReadonlyArray<WorkspacePackage>;
  readonly aliases: ReadonlyArray<PathAlias>;
  // Every repo-relative path that exists, or existed in the changed set (a deleted file is
  // still a target its importers name).
  readonly exists: (file: string) => boolean;
  readonly changed: ReadonlyArray<string>;
}

// Import, export-from, dynamic import, require, vi.mock and triple-slash references.
const SPECIFIER =
  /\b(?:from|import|require|mock)\s*\(?\s*["']([^"'\n]+)["']|\/\/\/\s*<reference\s+path=["']([^"']+)["']/g;
const EXTENSIONS = [
  "",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  "/index.ts",
  "/index.tsx",
  "/index.js",
];

export const specifiersOf = (source: string) =>
  [...source.matchAll(SPECIFIER)].map((match) => (match[1] ?? match[2])!);

const normalize = (file: string) => {
  const parts: Array<string> = [];
  for (const part of file.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return parts.join("/");
};
const dirname = (file: string) => file.slice(0, Math.max(0, file.lastIndexOf("/")));

const exportTargets = (value: unknown): Array<string> =>
  typeof value === "string"
    ? [value]
    : typeof value === "object" && value !== null
      ? Object.values(value).flatMap(exportTargets)
      : [];

export const dependentFiles = (input: ImportGraphInput) => {
  const resolveFile = (base: string) => {
    // A JS extension names the TS source beside it.
    const stem = base.replace(/\.(?:[cm]?js|jsx)$/, "");
    for (const candidate of [base, stem]) {
      for (const extension of EXTENSIONS) {
        if (input.exists(candidate + extension)) return [candidate + extension];
      }
    }
    return [];
  };
  const filesByPackage = new Map<string, Array<string>>();
  const packageFiles = (dir: string) => {
    let files = filesByPackage.get(dir);
    if (!files) {
      files = [...input.sources.keys()].filter((file) => file.startsWith(`${dir}/`));
      filesByPackage.set(dir, files);
    }
    return files;
  };

  const resolve = (from: string, specifier: string): Array<string> => {
    if (specifier.startsWith(".")) return resolveFile(normalize(`${dirname(from)}/${specifier}`));
    for (const alias of input.aliases) {
      if (!from.startsWith(`${alias.dir}/`) || !specifier.startsWith(alias.prefix)) continue;
      return resolveFile(
        normalize(`${alias.dir}/${alias.target}${specifier.slice(alias.prefix.length)}`),
      );
    }
    const pkg = input.packages
      .filter(
        (candidate) => specifier === candidate.name || specifier.startsWith(`${candidate.name}/`),
      )
      .sort((a, b) => b.name.length - a.name.length)[0];
    if (!pkg) return [];
    const subpath = `.${specifier.slice(pkg.name.length)}`;
    const exportsMap =
      typeof pkg.exports === "string" ? { ".": pkg.exports } : (pkg.exports as object | undefined);
    if (exportsMap && typeof exportsMap === "object") {
      for (const [key, value] of Object.entries(exportsMap)) {
        const star = key.indexOf("*");
        const matched =
          star < 0
            ? key === subpath
              ? ""
              : undefined
            : subpath.startsWith(key.slice(0, star)) && subpath.endsWith(key.slice(star + 1))
              ? subpath.slice(star, subpath.length - (key.length - star - 1))
              : undefined;
        if (matched === undefined) continue;
        const files = exportTargets(value).flatMap((target) =>
          resolveFile(normalize(`${pkg.dir}/${target.replace("*", matched)}`)),
        );
        if (files.length > 0) return files;
      }
    }
    if (subpath !== ".") {
      const direct = resolveFile(normalize(`${pkg.dir}/${subpath}`));
      if (direct.length > 0) return direct;
    }
    return packageFiles(pkg.dir);
  };

  const importers = new Map<string, Set<string>>();
  for (const [file, source] of input.sources) {
    for (const specifier of specifiersOf(source)) {
      for (const target of resolve(file, specifier)) {
        if (target === file) continue;
        const set = importers.get(target) ?? new Set<string>();
        set.add(file);
        importers.set(target, set);
      }
    }
  }
  const reached = new Set(input.changed);
  const pending = [...input.changed];
  while (pending.length > 0) {
    for (const importer of importers.get(pending.pop()!) ?? []) {
      if (reached.has(importer)) continue;
      reached.add(importer);
      pending.push(importer);
    }
  }
  return reached;
};

// The wildcard `paths` of a package's tsconfig.json. Exact entries name files outside the
// workspace (node_modules), so only `prefix/*` -> `target/*` aliases matter here.
export const tsconfigAliases = (dir: string, tsconfig: string): Array<PathAlias> => {
  const paths = /"paths"\s*:\s*\{([^}]*)\}/.exec(tsconfig)?.[1] ?? "";
  return [...paths.matchAll(/"([^"]+)\*"\s*:\s*\[\s*"([^"]*)\*"/g)].map(([, prefix, target]) => ({
    dir,
    prefix: prefix!,
    target: target!,
  }));
};
