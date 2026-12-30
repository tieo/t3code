import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { test } from "vite-plus/test";

const source = NodeFS.readFileSync(
  NodePath.join(NodePath.dirname(new URL(import.meta.url).pathname), "release.ts"),
  "utf8",
);

test("release archive compresses at gzip level 1, not the default level", () => {
  NodeAssert.match(source, /"-I",\s*"gzip -1",\s*"-cf"/);
  NodeAssert.doesNotMatch(source, /"-czf"/);
});
