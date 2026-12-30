import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { test } from "vite-plus/test";

const source = NodeFS.readFileSync(
  NodePath.join(NodePath.dirname(new URL(import.meta.url).pathname), "release.ts"),
  "utf8",
);

test("archive builds reuse a cached dist and CLI executable keyed by build inputs", () => {
  NodeAssert.match(
    source,
    /const DIST_INPUT_PATHS = \[[\s\S]*?"apps\/server"[\s\S]*?"pnpm-lock\.yaml"[\s\S]*?\];/,
  );
  NodeAssert.match(source, /Reusing cached server and web build/);
  NodeAssert.match(source, /Reusing cached CLI executable/);
  NodeAssert.match(source, /NodePath\.join\(distEntry, "complete"\)/);
  NodeAssert.match(source, /"--build-cache", NodePath\.join\(cache, "webdist"\)/);
});
