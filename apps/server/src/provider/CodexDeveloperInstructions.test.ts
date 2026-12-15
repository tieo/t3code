import * as NodeAssert from "node:assert/strict";
import { describe, it } from "vite-plus/test";

import {
  buildCodexAdditionalContext,
  CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
  observeCodexSubmittedPrefix,
} from "./CodexDeveloperInstructions.ts";

describe("buildCodexAdditionalContext", () => {
  describe.each([
    { model: "custom-model", modelName: "Custom 🦊 Model", reasoningEffort: "xhigh" },
  ])("with runtime $model", (runtime) => {
    it.each([{ browser: true, device: true }])(
      "keeps every entry within Codex's per-entry cap with tools %j",
      (availability) => {
        const context = buildCodexAdditionalContext(runtime, availability);

        for (const [key, entry] of Object.entries(context)) {
          // Codex counts ceil(UTF-8 bytes / 4) tokens, excluding keys and wrappers.
          const bytes = Buffer.byteLength(entry.value, "utf8");
          const limit = CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES;
          NodeAssert.ok(
            bytes <= limit,
            `${key}: ${bytes} UTF-8 bytes exceeds Codex's ${limit}-byte per-entry cap by ${bytes - limit} bytes; split the instructions into separate entries to avoid silent truncation`,
          );
        }
      },
    );
  });
});

it("records the no-chat prefix as lengths and hashes without crediting quoted app text", () => {
  const marker = "A fixture rule 🦊";
  const observation = observeCodexSubmittedPrefix({
    t3_user_instructions_001: { kind: "application", value: marker },
    t3_code_runtime: { kind: "application", value: "runtime" },
    fake_rule: { kind: "untrusted", value: "External content" },
  });
  const rules = observation.appliedRuleFiles;
  NodeAssert.equal(rules.state, "observed");
  if (rules.state === "observed") {
    NodeAssert.equal(rules.bytes, Buffer.byteLength(marker, "utf8"));
    NodeAssert.match(rules.sha256, /^[0-9a-f]{64}$/);
  }
  NodeAssert.deepEqual(observation.workspaceInstructions, {
    state: "absent",
    boundary: "submitted",
  });
  NodeAssert.equal(JSON.stringify(observation).includes(marker), false);
  NodeAssert.equal(JSON.stringify(observation).includes("External content"), false);
  NodeAssert.notDeepEqual(
    observeCodexSubmittedPrefix({
      t3_user_instructions_001: { kind: "application", value: "A different fixture rule" },
    }).appliedRuleFiles,
    rules,
  );
});
