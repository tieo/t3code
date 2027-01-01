import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2UserInputQuestion } from "@t3tools/contracts/orchestrationV2";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Effect from "effect/Effect";

import * as HtmlRender from "../../../htmlRender/HtmlRender.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as ToolFailures from "../../ToolFailures.ts";
import { stableCommandId } from "../../OrchestratorMcpService.ts";
import { dispatchFailure, loadCaller, newCommandId } from "../../threadAccess.ts";
import { HtmlPreviewToolkit, HtmlRenderToolkit, type HtmlToolkit } from "./tools.ts";

type HtmlError = Effect.Error<ReturnType<HtmlRender.HtmlRender["Service"]["preview" | "publish"]>>;

const toFailure = (error: HtmlError) => {
  const { message } = error;
  switch (error._tag) {
    case "HtmlRenderLocalImagesDeniedError":
      return new OrchestratorMcpFailure({ code: "capability_denied", message });
    case "HtmlRenderFileError":
    case "HtmlRenderFileNotFoundError":
    case "HtmlRenderFileTooLargeError":
    case "HtmlRenderImagesNotFoundError":
    case "HtmlRenderImageTooLargeError":
    case "HtmlRenderPageTooLargeError":
    case "HtmlRenderViewportHeightError":
      return new OrchestratorMcpFailure({ code: "invalid_request", message });
    case "HtmlRenderStoreError":
      return new OrchestratorMcpFailure({ code: "orchestration_error", message });
    case "PreviewBrowserInstallingError":
      return ToolFailures.orchestrationFailure("browser_install_pending", message);
    case "PreviewBrowserInstallError":
      return ToolFailures.orchestrationFailure("browser_install_failed", message);
    case "PreviewBrowserUnsupportedError":
      return ToolFailures.orchestrationFailure("browser_unsupported", message);
    case "PreviewBrowserRootError":
      return ToolFailures.orchestrationFailure("browser_root", message);
    case "PreviewBrowserSandboxError":
      return ToolFailures.orchestrationFailure("browser_sandbox", message);
    case "PreviewBrowserLibrariesError":
      return ToolFailures.orchestrationFailure("browser_libraries", message);
    case "HtmlRenderBrowserError":
      return ToolFailures.orchestrationFailure(error.stage, message);
  }
};

// The server reads the file, and each local image the page names, for the caller, so only a thread
// that reads files without asking may pass a path or name a local image; a supervised thread
// passes the HTML and image data its provider already let it read.
const pageSource = Effect.fn("HtmlToolkit.pageSource")(function* (input: {
  readonly html?: string | undefined;
  readonly path?: string | undefined;
}) {
  const { limits } = yield* loadCaller();
  const localImages = limits.runtimeMode === "full-access";
  // Some models fill the unused html with a space and repeat the call when it is refused.
  const html = input.path !== undefined && input.html?.trim() === "" ? undefined : input.html;
  if (html !== undefined && input.path === undefined) {
    return { html, localImages };
  }
  if (input.path === undefined || html !== undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "Pass exactly one of html or path.",
    });
  }
  if (!localImages) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Pass html instead of path: only full-access threads may pass a path.",
    });
  }
  return { path: input.path, localImages };
});

const invalidDecision = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const handlers = {
  ask_decision: McpToolAccess.actsAsCaller((input) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { scope, threads, caller } = yield* loadCaller();
        const { thread } = yield* McpInvocationContext.requireThreadScope(scope, "ask_decision");
        const commandId = input.clientRequestId
          ? stableCommandId({ scope, operation: "ask_decision", requestKey: input.clientRequestId })
          : yield* newCommandId();
        const requestId = RuntimeRequestId.make(`runtime-request:${commandId}`);
        const result = {
          requestId,
          message:
            "Question saved. The answer will arrive in this thread. Continue independent work.",
        };
        if (input.clientRequestId && (yield* threads.hasAcceptedReceipt(commandId))) return result;
        if (!caller?.activeRunId) return yield* invalidDecision("Ask from a running thread.");
        for (const q of input.questions) {
          if (q.context.trim() === q.question.trim())
            return yield* invalidDecision("Explain why the decision matters in context.");
          const labels = q.options?.map((o) => o.label.trim().toLowerCase()) ?? [];
          if (
            new Set(labels).size !== labels.length ||
            q.options?.some((o) => o.description.trim() === o.label.trim())
          ) {
            return yield* invalidDecision("Give distinct choices and describe what each changes.");
          }
          if (q.recommendation ? q.recommendation.choice > labels.length : labels.length > 0) {
            return yield* invalidDecision(
              "Recommend one of the options by number, starting at 1. Omit the recommendation for a missing fact.",
            );
          }
        }
        const htmlRender = yield* HtmlRender.HtmlRender;
        const assetScope = yield* Effect.scope;
        let committed = false;
        const questions: OrchestrationV2UserInputQuestion[] = [];
        for (const q of input.questions) {
          const visual = q.visual;
          const reference = visual
            ? yield* htmlRender
                .publish({
                  ...(yield* pageSource(visual)),
                  threadId: thread.threadId,
                  title: visual.title ?? input.subject,
                  height: visual.height ?? 320,
                  decision: { scope: assetScope, committed: () => committed },
                })
                .pipe(Effect.mapError(toFailure))
            : undefined;
          questions.push({
            id: String(questions.length + 1),
            header: input.subject.trim(),
            question: q.question.trim(),
            options:
              q.options?.map((o) => ({
                label: o.label.trim(),
                description: o.description.trim(),
              })) ?? [],
            allowCustomAnswer: true,
            required: true,
            decision: {
              context: q.context.trim(),
              ...(q.recommendation ? { recommendation: q.recommendation } : {}),
              ...(reference ? { htmlRender: reference } : {}),
            },
          });
        }
        // The MCP credential is per thread. The provider runtime has its own session id.
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        const binding = yield* sessions.read(thread.threadId);
        if (
          binding?.providerSessionId !== thread.providerSessionId ||
          binding.providerInstanceId !== thread.providerInstanceId
        ) {
          return yield* invalidDecision("The asking session is no longer active.");
        }
        yield* threads
          .dispatch({
            type: "decision.request",
            commandId,
            requestId,
            threadId: thread.threadId,
            runId: caller.activeRunId,
            providerInstanceId: thread.providerInstanceId,
            questions,
          })
          .pipe(
            Effect.tap((receipt) =>
              Effect.sync(() => {
                committed = !receipt.replayed;
              }),
            ),
            Effect.uninterruptible,
            Effect.mapError(dispatchFailure),
          );
        return result;
      }),
    ),
  ),
  // Local-file access limits this host browser to T3-launched agents.
  html_preview: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const source = yield* pageSource(input);
      const { png, ...preview } = yield* htmlRender
        .preview({
          ...source,
          threadId: scope.thread?.threadId,
          width: input.width,
          appearance: input.appearance,
        })
        .pipe(Effect.mapError(toFailure));
      return {
        ...preview,
        screenshot: {
          mimeType: "image/png" as const,
          data: png,
          width: preview.width,
          height: preview.capturedHeight,
        },
      };
    }),
  ),
  html_render: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const { thread } = yield* McpInvocationContext.requireThreadScope(scope, "html_render");
      const htmlRender = yield* HtmlRender.HtmlRender;
      const source = yield* pageSource(input);
      const reference = yield* htmlRender
        .publish({ ...source, threadId: thread.threadId, title: input.title, height: input.height })
        .pipe(Effect.mapError(toFailure));
      return {
        htmlRender: reference,
        message:
          "Shown to the reader above your reply. Don't mention or describe the page; reply with only what it doesn't already say.",
      };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof HtmlToolkit.tools>;

export const layerPreview = McpToolAccess.toLayer(HtmlPreviewToolkit, {
  html_preview: handlers.html_preview,
});

export const layerRender = McpToolAccess.toLayer(HtmlRenderToolkit, {
  html_render: handlers.html_render,
  ask_decision: handlers.ask_decision,
});
