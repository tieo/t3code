import { defineRule } from "@oxlint/plugins";

/**
 * `Cause.squash` and `error.message` hand Effect's interrupt stand-in ("All fibers interrupted
 * without error") to whatever shows them. The helpers in `@t3tools/client-runtime/errors` give an
 * interrupt no text and resolve marked text in the active language.
 */
export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow Cause.squash and `error instanceof Error ? error.message : …` outside the client-runtime error helpers.",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        const callee = node.callee;
        if (
          callee.type === "MemberExpression" &&
          callee.object.type === "Identifier" &&
          callee.object.name === "Cause" &&
          callee.property.type === "Identifier" &&
          callee.property.name === "squash"
        ) {
          context.report({
            node,
            message:
              "Use squashCause, causeDisplayMessage or causeDisplayText from @t3tools/client-runtime/errors instead of Cause.squash.",
          });
        }
      },
      ConditionalExpression(node) {
        const test = node.test;
        if (
          test.type !== "BinaryExpression" ||
          test.operator !== "instanceof" ||
          test.left.type !== "Identifier" ||
          test.right.type !== "Identifier" ||
          test.right.name !== "Error"
        ) {
          return;
        }
        const consequent = node.consequent;
        if (
          consequent.type === "MemberExpression" &&
          consequent.object.type === "Identifier" &&
          consequent.object.name === test.left.name &&
          consequent.property.type === "Identifier" &&
          consequent.property.name === "message"
        ) {
          context.report({
            node,
            message:
              "Use thrownErrorMessage, errorDisplayMessage or errorText from @t3tools/client-runtime/errors instead of reading error.message.",
          });
        }
      },
    };
  },
});
