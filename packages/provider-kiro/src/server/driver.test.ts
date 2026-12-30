import { assert, describe, it } from "@effect/vitest";
import { parsePermissionRequest } from "@t3tools/provider-acp/server/runtimeModel";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { KiroSettings } from "../settings.ts";
import { kiroApprovalPresentation } from "./acpSupport.ts";
import { buildInitialKiroProviderSnapshot, kiroAuthFromWhoami } from "./status.ts";
import { isKiroUsageLimitMessage, kiroUsageLimitsFromPanel } from "./usageLimits.ts";

const decodeKiroSettings = Schema.decodeEffect(KiroSettings);

describe("KiroDriver", () => {
  it.effect("reports that Kiro cannot generate application text", () =>
    Effect.gen(function* () {
      const settings = yield* decodeKiroSettings({ enabled: true });
      const snapshot = yield* buildInitialKiroProviderSnapshot(settings);
      assert.strictEqual(snapshot.supportsTextGeneration, false);
    }),
  );

  // Outputs recorded from `kiro-cli whoami --format json` on Kiro CLI 2.27.0.
  it("reads the sign-in state from kiro-cli whoami", () => {
    assert.deepEqual(kiroAuthFromWhoami({ code: 1, stdout: '{"account":null}\n' }, {}), {
      status: "unauthenticated",
    });
    assert.deepEqual(
      kiroAuthFromWhoami({ code: 0, stdout: '{"accountType":"ApiKey","email":null}\n' }, {}),
      {
        status: "authenticated",
        type: "api_key",
        label: "Kiro API key",
        emailUnavailable: "A Kiro API key names no account email.",
      },
    );
    assert.deepEqual(
      kiroAuthFromWhoami(
        { code: 0, stdout: '{"accountType":"BuilderId","email":"dev@example.com"}\n' },
        {},
      ),
      { status: "authenticated", label: "Kiro account", email: "dev@example.com" },
    );
    assert.deepEqual(kiroAuthFromWhoami({ code: 2, stdout: "error: service error" }, {}), {
      status: "unknown",
    });
    assert.deepEqual(kiroAuthFromWhoami(undefined, {}), { status: "unknown" });
  });

  it("extracts Kiro file-change approval details from _meta.kiro.files and consent resources", () => {
    const turnReview = {
      sessionId: "sess-1",
      toolCall: {
        toolCallId: "turn_approval_1",
        status: "pending" as const,
        title: "Review changes",
      },
      options: [{ optionId: "accept", name: "Accept changes", kind: "allow_once" as const }],
      _meta: {
        kiro: {
          type: "turn_approval",
          files: [
            { path: "/repo/a.ts", toolCallId: "tool-1" },
            { path: "file:///repo/a.ts", toolCallId: "tool-1" },
            { path: "/repo/b.ts", toolCallId: "tool-2" },
          ],
        },
      },
    };
    assert.deepEqual(kiroApprovalPresentation(turnReview, parsePermissionRequest(turnReview)), {
      requestKind: "file-change",
      prompt: "/repo/a.ts\n/repo/b.ts",
    });

    const consentOnly = {
      sessionId: "sess-1",
      toolCall: { toolCallId: "tool-1", status: "pending" as const, title: "Write File" },
      options: [{ optionId: "accept", name: "Allow", kind: "allow_once" as const }],
      _meta: {
        kiro: {
          toolId: "fs_write",
          consent: { capability: "fs_write", resource: "probe.txt" },
        },
      },
    };
    assert.deepEqual(kiroApprovalPresentation(consentOnly, parsePermissionRequest(consentOnly)), {
      requestKind: "file-change",
      prompt: "probe.txt",
    });

    const kindlessWriteWithPath = {
      sessionId: "sess-1",
      toolCall: {
        toolCallId: "tool-2",
        status: "pending" as const,
        title: "Write File",
        rawInput: { path: "probe.txt" },
      },
      options: [{ optionId: "accept", name: "Allow", kind: "allow_once" as const }],
      _meta: {
        kiro: {
          toolId: "fs_write",
          consent: { capability: "fs_write", resource: "probe.txt" },
        },
      },
    };
    const parsedKindlessWrite = parsePermissionRequest(kindlessWriteWithPath);
    const kindlessPresentation = kiroApprovalPresentation(
      kindlessWriteWithPath,
      parsedKindlessWrite,
    );
    assert.deepEqual(kindlessPresentation, {
      requestKind: "file-change",
      prompt: "probe.txt",
    });
    assert.equal(kindlessPresentation?.prompt ?? parsedKindlessWrite.detail, "probe.txt");

    const kindlessReadWithWhitespace = {
      sessionId: "sess-1",
      toolCall: { toolCallId: "tool-3", status: "pending" as const, title: "Read File" },
      options: [{ optionId: "accept", name: "Allow", kind: "allow_once" as const }],
      _meta: {
        kiro: {
          toolId: "fs_read",
          consent: { capability: "fs_read", resource: " notes.md " },
        },
      },
    };
    assert.deepEqual(
      kiroApprovalPresentation(
        kindlessReadWithWhitespace,
        parsePermissionRequest(kindlessReadWithWhitespace),
      ),
      {
        requestKind: "file-read",
        prompt: "Read  notes.md ",
      },
    );

    const typedReadWithTrailingWhitespace = {
      sessionId: "sess-1",
      toolCall: {
        toolCallId: "tool-4",
        kind: "read" as const,
        status: "pending" as const,
        title: "Read File",
      },
      options: [{ optionId: "accept", name: "Allow", kind: "allow_once" as const }],
      _meta: {
        kiro: {
          toolId: "fs_read",
          consent: { capability: "fs_read", resource: "notes.md " },
        },
      },
    };
    assert.deepEqual(
      kiroApprovalPresentation(
        typedReadWithTrailingWhitespace,
        parsePermissionRequest(typedReadWithTrailingWhitespace),
      ),
      {
        prompt: "Read notes.md ",
      },
    );

    const typedReadWithMultiplePaths = {
      sessionId: "sess-1",
      toolCall: {
        toolCallId: "tool-5",
        kind: "read" as const,
        status: "pending" as const,
        title: "Read File",
        locations: [{ path: "/repo/a.ts" }, { path: "/repo/b.ts" }],
      },
      options: [{ optionId: "accept", name: "Allow", kind: "allow_once" as const }],
      _meta: {
        kiro: {
          toolId: "fs_read",
          consent: { capability: "fs_read", resource: "/repo/a.ts" },
        },
      },
    };
    const parsedMultiRead = parsePermissionRequest(typedReadWithMultiplePaths);
    const multiReadPresentation = kiroApprovalPresentation(
      typedReadWithMultiplePaths,
      parsedMultiRead,
    );
    assert.equal(
      multiReadPresentation?.prompt ?? parsedMultiRead.detail,
      "Read /repo/a.ts\nRead /repo/b.ts",
    );
    assert.isUndefined(multiReadPresentation);

    const commandSubjectWithConsent = {
      sessionId: "sess-1",
      subject: { type: "command" as const, command: "git status --short", cwd: "/repo" },
      toolCall: {
        toolCallId: "tool-6",
        status: "pending" as const,
        title: "Run command",
      },
      options: [{ optionId: "accept", name: "Allow", kind: "allow_once" as const }],
      _meta: {
        kiro: {
          toolId: "execute_bash",
          consent: { capability: "execute_bash", resource: "stale-resource" },
        },
      },
    };
    const parsedCommandSubject = parsePermissionRequest(commandSubjectWithConsent);
    const commandSubjectPresentation = kiroApprovalPresentation(
      commandSubjectWithConsent,
      parsedCommandSubject,
    );
    assert.equal(
      commandSubjectPresentation?.prompt ?? parsedCommandSubject.detail,
      "git status --short",
    );
    assert.isUndefined(commandSubjectPresentation);
  });

  // Kiro CLI 3.8.2's own wording, and the service's text Kiro CLI 3.1.0 passed on (kirodotdev/Kiro#12313).
  it("classifies Kiro's monthly credit limit as a usage limit", () => {
    assert.isTrue(isKiroUsageLimitMessage("The monthly usage limit has been reached"));
    assert.isTrue(
      isKiroUsageLimitMessage(
        "You've reached your monthly usage limit. Please return next month to continue building.\n(Request ID: a335f9a0-90f3-4bd2-8d75-1139feb4a388)",
      ),
    );
    assert.isFalse(
      isKiroUsageLimitMessage(
        "Too many requests have been sent recently, please wait and try again later",
      ),
    );
  });

  // `kiro-cli chat --no-interactive /usage` on Kiro CLI 3.8.2, and a Q Developer Pro plan's header
  // as reported in kirodotdev/Kiro#12313.
  it("reads credit usage from Kiro's usage panel", () => {
    const checkedAt = "2026-12-07T20:00:00.000Z";
    assert.deepEqual(
      kiroUsageLimitsFromPanel(
        "Estimated Usage | resets on 2026-01-01 | KIRO PRO\nCredits (412.37 of 1000 covered in plan), 41.2%\nAdditional credits:\n  Add-on credits available for purchase\nManage your plan or purchase add-on credits at https://app.kiro.dev/account/usage\n",
        checkedAt,
      ),
      {
        checkedAt,
        windows: [
          {
            id: "credits",
            kind: "monthly",
            label: "Credits",
            usedPercent: 41.2,
            resetsAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      },
    );
    assert.deepEqual(
      kiroUsageLimitsFromPanel(
        "Estimated Usage | resets on Unknown | Q Developer Pro\n",
        checkedAt,
      ),
      {
        checkedAt,
        windows: [],
        unavailable: {
          reason: "unsupported",
          message: "Kiro: Estimated Usage | resets on Unknown | Q Developer Pro",
        },
      },
    );
  });

  it("reports output without Kiro's usage panel as a failed read", () => {
    const checkedAt = "2026-12-07T20:00:00.000Z";
    assert.deepEqual(kiroUsageLimitsFromPanel("error: not logged in\n", checkedAt), {
      checkedAt,
      windows: [],
      unavailable: {
        reason: "probeFailed",
        message: "Kiro's /usage printed no usage panel: error: not logged in",
      },
    });
    assert.deepEqual(kiroUsageLimitsFromPanel("  \n", checkedAt), {
      checkedAt,
      windows: [],
      unavailable: { reason: "probeFailed", message: "Kiro's /usage printed nothing." },
    });
  });
});
