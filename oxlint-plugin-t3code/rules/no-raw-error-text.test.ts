import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-raw-error-text", {
  filename: "fixture.ts",
});

describe("t3code/no-raw-error-text", () => {
  rule.valid(
    "allows the shared helpers",
    `const text = thrownErrorMessage(error) ?? causeDisplayText(cause);`,
  );

  rule.valid(
    "allows other instanceof checks",
    `const name = error instanceof TypeError ? error.name : "unknown";`,
  );

  rule.invalid("reports Cause.squash", `const error = Cause.squash(cause);`, (output) => {
    assert.match(output, /squashCause/);
  });

  rule.invalid(
    "reports reading an error's message",
    `const text = error instanceof Error ? error.message : "Failed";`,
    (output) => {
      assert.match(output, /thrownErrorMessage/);
    },
  );
});
