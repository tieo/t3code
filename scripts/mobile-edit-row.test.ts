import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import ts from "typescript-legacy";

// A standalone editor test can pass while the real timelines mount only the
// expanded editor below the row. Check the nearest View for both message roles.
it.layer(NodeServices.layer)("Android timeline message actions", (it) => {
  it.effect.each([
    "apps/mobile/src/features/threads/ThreadFeed.tsx",
    "apps/mobile-nitro/src/features/thread/Timeline.tsx",
  ])("keeps Edit and Copy together in both message rows in %s", (path) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const paths = yield* Path.Path;
      const source = yield* fs.readFileString(paths.join(import.meta.dirname, "..", path));
      const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest);
      const rows: Set<string>[] = [];
      function visit(node: ts.Node, row?: Set<string>): void {
        if (ts.isJsxElement(node) && node.openingElement.tagName.getText(file) === "View") {
          row = new Set();
          rows.push(row);
        }
        if (row && ts.isJsxSelfClosingElement(node)) {
          const name = node.tagName.getText(file);
          if (["CopyButton", "CopyTextButton", "UserMessageCopyButton"].includes(name))
            row.add("copy");
          if (
            name === "SessionMessageEditor" &&
            node.attributes.properties.some(
              (prop) => ts.isJsxAttribute(prop) && prop.name.getText(file) === "action",
            )
          ) {
            row.add("edit");
          }
        }
        ts.forEachChild(node, (child) => visit(child, row));
      }
      visit(file);
      expect(
        rows.filter((row) => row.has("copy") && row.has("edit")).length,
      ).toBeGreaterThanOrEqual(2);
    }),
  );
});
