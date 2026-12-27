import { expandHomePath } from "./pathExpansion.ts";

interface ProviderStorageLocation {
  readonly variable: string;
  readonly child?: string;
  readonly list?: boolean;
  readonly relativeTo?: {
    readonly variable: string;
    readonly fallback: string;
    readonly child: string;
  };
}

export interface ProviderLocalStorage {
  readonly defaults: ReadonlyArray<string>;
  readonly locations?: ReadonlyArray<ProviderStorageLocation>;
}

export function configuredStoragePaths(
  storage: ProviderLocalStorage,
  environment: NodeJS.ProcessEnv,
  home: string,
  resolve: (...parts: string[]) => string,
): ReadonlyArray<string> {
  const paths = [];
  for (const { variable, child, list, relativeTo } of storage.locations ?? []) {
    const value = environment[variable]?.trim();
    if (!value || value === ":memory:") continue;
    const base = relativeTo
      ? expandHomePath(environment[relativeTo.variable]?.trim() || relativeTo.fallback, home)
      : home;
    for (const entry of list ? value.split(",") : [value]) {
      if (!entry.trim()) continue;
      paths.push(
        resolve(
          base,
          ...(relativeTo ? [relativeTo.child] : []),
          expandHomePath(entry.trim(), home),
          child ?? "",
        ),
      );
    }
  }
  return paths;
}
