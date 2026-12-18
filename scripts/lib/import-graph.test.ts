import { describe, expect, it } from "vite-plus/test";

import { dependentFiles, tsconfigAliases } from "./import-graph.ts";

const graph = (sources: Record<string, string>, changed: Array<string>) => {
  const map = new Map(Object.entries(sources));
  return [
    ...dependentFiles({
      sources: map,
      packages: [
        {
          name: "@t3tools/shared",
          dir: "packages/shared",
          exports: {
            "./format": { types: "./src/format.ts" },
            "./unrelated": "./src/unrelated.ts",
            "./util/*": "./src/util/*.ts",
          },
        },
        {
          name: "@t3tools/contracts",
          dir: "packages/contracts",
          exports: { ".": "./src/index.ts" },
        },
      ],
      aliases: tsconfigAliases(
        "apps/web",
        '{ "compilerOptions": { "paths": { "~/*": ["./src/*"] } } }',
      ),
      exists: (file) => map.has(file) || changed.includes(file),
      changed,
    }),
  ].sort();
};

describe("dependentFiles", () => {
  it("reaches importers in other packages through exports, aliases and relative chains", () => {
    const sources = {
      "packages/shared/src/format.ts": "export const format = (n: number) => `${n}`;",
      "packages/shared/src/unrelated.ts": "export const unrelated = 1;",
      "apps/web/src/lib/size.ts":
        'import { format } from "@t3tools/shared/format";\nexport const size = format;',
      "apps/web/src/components/Size.tsx":
        'import { size } from "~/lib/size";\nexport const Size = () => size(1);',
      "apps/web/src/components/Page.tsx": 'export { Size } from "./Size.tsx";',
      "apps/web/src/components/Other.tsx": 'import { unrelated } from "@t3tools/shared/unrelated";',
      "apps/server/src/main.ts": 'import { x } from "@t3tools/contracts";',
    };
    expect(graph(sources, ["packages/shared/src/format.ts"])).toEqual([
      "apps/web/src/components/Page.tsx",
      "apps/web/src/components/Size.tsx",
      "apps/web/src/lib/size.ts",
      "packages/shared/src/format.ts",
    ]);
  });

  it("follows a barrel and wildcard exports, and keeps the importers of a deleted file", () => {
    const sources = {
      "packages/contracts/src/index.ts": 'export * from "./thread.ts";',
      "packages/contracts/src/thread.ts": "export type Thread = { id: string };",
      "apps/server/src/main.ts": 'import type { Thread } from "@t3tools/contracts";',
      "apps/server/src/util.ts": 'import { pad } from "@t3tools/shared/util/pad";',
      "apps/server/src/gone.ts": 'import { old } from "./removed.ts";',
      "packages/shared/src/util/pad.ts": "export const pad = 1;",
    };
    expect(graph(sources, ["packages/contracts/src/thread.ts"])).toEqual([
      "apps/server/src/main.ts",
      "packages/contracts/src/index.ts",
      "packages/contracts/src/thread.ts",
    ]);
    expect(graph(sources, ["packages/shared/src/util/pad.ts"])).toContain(
      "apps/server/src/util.ts",
    );
    expect(graph(sources, ["apps/server/src/removed.ts"])).toContain("apps/server/src/gone.ts");
  });

  it("reaches every file of a package when a specifier names no export of it", () => {
    const sources = {
      "packages/shared/src/format.ts": "export const format = 1;",
      "apps/web/src/a.ts": 'import { x } from "@t3tools/shared/missing";',
    };
    expect(graph(sources, ["packages/shared/src/format.ts"])).toContain("apps/web/src/a.ts");
  });
});
