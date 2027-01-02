import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import ts from "typescript-legacy";

// Check the native render branches themselves. Testing the label helper alone would
// pass even when a row style dropped the entire search-details slot.
it.layer(NodeServices.layer)("native thread search rows", (it) => {
  it.effect.each([
    {
      path: "apps/mobile-nitro/src/features/home/ThreadListRow.tsx",
      renderers: ["threadCardLines", "defaultThreadCard", "ThreadListRowView"],
      details: "threadSearchDetails",
      label: "parentLabel",
      childGuard: "isSearchChildThread(thread)",
    },
    {
      path: "apps/mobile/src/features/threads/thread-list-items.tsx",
      renderers: ["ThreadListRow", "ThreadListRow"],
      details: "searchDetails",
      label: "parentLabelText",
      childGuard: "showParentLabel",
    },
  ])(
    "renders a parent label beside the excerpt in every native search row layout in $path",
    ({ path, renderers, details, label, childGuard }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const paths = yield* Path.Path;
        const source = yield* fs.readFileString(paths.join(import.meta.dirname, "..", path));
        const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest);
        const detailsSlots: string[] = [];
        let skipsTopLevel = false;

        function visit(node: ts.Node, renderer?: string): void {
          if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) {
            renderer = node.name?.text ?? renderer;
          }
          if (
            ts.isVariableDeclaration(node) &&
            ts.isIdentifier(node.name) &&
            node.name.text === label &&
            node.initializer !== undefined &&
            ts.isConditionalExpression(node.initializer)
          ) {
            skipsTopLevel =
              node.initializer.condition.getText(file) === childGuard &&
              node.initializer.whenFalse.kind === ts.SyntaxKind.NullKeyword;
          }
          if (renderer && (ts.isJsxExpression(node) || ts.isJsxAttribute(node))) {
            const value = ts.isJsxExpression(node) ? node.expression : node.initializer;
            if (value?.getText(file) === details) detailsSlots.push(renderer);
            if (value && ts.isCallExpression(value) && value.expression.getText(file) === details) {
              detailsSlots.push(renderer);
            }
          }
          ts.forEachChild(node, (child) => visit(child, renderer));
        }
        visit(file);
        expect(skipsTopLevel).toBe(true);
        expect(detailsSlots.sort()).toEqual([...renderers].sort());
      }),
  );
});
