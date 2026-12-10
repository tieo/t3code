import { assert, it } from "@effect/vitest";

import { collectKnownNames } from "./DigestKnownNames.ts";

it("lists each name once, trimmed and cut, environments first", () => {
  const names = collectKnownNames([
    ["Home server", " Basement NAS "],
    ["basement nas", "Darts shop", ""],
    ["x".repeat(100)],
  ]);
  assert.deepStrictEqual(names.slice(0, 3), ["Home server", "Basement NAS", "Darts shop"]);
  assert.strictEqual(names[3]?.length, 60);
  assert.strictEqual(names.length, 4);
});
