import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { DecisionRecommendation } from "@t3tools/contracts/orchestrationV2";
import {
  HTML_RENDER_COLUMN_WIDTH,
  HTML_RENDER_LAYOUT_GUIDE,
  HTML_RENDER_MAX_FIT_HEIGHT,
  HTML_RENDER_MAX_HEIGHT,
  HTML_RENDER_MAX_TITLE_LENGTH,
  HTML_RENDER_MIN_HEIGHT,
  HTML_RENDER_THEME_GUIDE,
  HTML_RENDER_TOOL_NAME,
} from "@t3tools/shared/htmlRender";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as HtmlRender from "../../../htmlRender/HtmlRender.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const Html = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512_000));

const HtmlPath = Schema.String.annotate({
  description: "Absolute path to a full HTML document, not a fragment.",
});

const PAGE_RULES = [
  "Self-contained: inline <style> and <script>. Local images as absolute paths are inlined in full-access threads. Remote URLs load as-is.",
  "Relative paths do not load; embed fonts and other local files as data: URIs.",
  "Let content set height: vh, vb, vmax and their s/d/l variants are rejected; height:100% on html/body loops.",
].join(" ");

export const HtmlPreviewTool = Tool.make("html_preview", {
  description: `Check HTML before html_render. Returns PNG, contentHeight, and console output. ${PAGE_RULES} Theme and layout rules are in html_render.`,
  parameters: Schema.Struct({
    path: Schema.optional(HtmlPath),
    html: Schema.optional(Html),
    width: Schema.optional(
      Schema.Int.annotate({
        description: `CSS pixels, 240 to 1600. Default ${HTML_RENDER_COLUMN_WIDTH}. Use about 390 for phones.`,
      }),
    ),
    appearance: Schema.optional(
      Schema.Literals(["dark", "light"]).annotate({
        description: "Override viewer mode.",
      }),
    ),
  }),
  success: Schema.Struct({
    width: Schema.Int,
    contentHeight: Schema.Int,
    capturedHeight: Schema.Int,
    consoleMessages: Schema.Array(
      Schema.Struct({
        level: Schema.Literals(["log", "info", "warning", "error"]),
        text: Schema.String,
      }),
    ),
    missingImages: Schema.optional(Schema.Array(Schema.String)),
    screenshot: Schema.Struct({
      mimeType: Schema.Literal("image/png"),
      data: Schema.String,
      width: Schema.Int,
      height: Schema.Int,
    }),
  }),
  failure: OrchestratorMcpFailure,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    HtmlRender.HtmlRender,
  ],
})
  .annotate(Tool.Title, "Preview HTML")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

// This affects only the caller's thread, not its workspace, so read-only sandboxes and plan mode may use it.
const HtmlRenderTool = Tool.make(HTML_RENDER_TOOL_NAME, {
  description: `Show a finished HTML page (chart, diagram, mockup) inline in this thread, above your final reply. Do not announce or restate the page. Frame fits height to ${HTML_RENDER_MAX_FIT_HEIGHT}px. On mobile, content past the given height scrolls. ${HTML_RENDER_LAYOUT_GUIDE} ${HTML_RENDER_THEME_GUIDE}`,
  parameters: Schema.Struct({
    path: Schema.optional(HtmlPath),
    html: Schema.optional(Html),
    title: Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(HTML_RENDER_MAX_TITLE_LENGTH),
    ),
    height: Schema.Int.annotate({
      description: `Frame height in CSS pixels, ${HTML_RENDER_MIN_HEIGHT} to ${HTML_RENDER_MAX_HEIGHT}. Use the contentHeight from html_preview.`,
    }),
  }),
  success: Schema.Struct({
    htmlRender: Schema.Struct({
      attachmentId: Schema.String,
      title: Schema.String,
      height: Schema.Number,
      heights: Schema.optional(Schema.Array(Schema.Tuple([Schema.Int, Schema.Int]))),
    }),
    message: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    HtmlRender.HtmlRender,
  ],
})
  .annotate(Tool.Title, "Render HTML")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const DecisionText = Schema.String.check(Schema.isPattern(/\S/), Schema.isMaxLength(8192));
const DecisionOption = Schema.Struct({ label: DecisionText, description: DecisionText });
const DecisionQuestion = Schema.Struct({
  question: DecisionText,
  context: DecisionText,
  options: Schema.optional(
    Schema.Array(DecisionOption).check(Schema.isMinLength(2), Schema.isMaxLength(12)),
  ),
  recommendation: Schema.optional(DecisionRecommendation),
  visual: Schema.optional(
    Schema.Struct({
      html: Schema.optional(Html),
      path: Schema.optional(HtmlPath),
      title: Schema.optional(Schema.String.check(Schema.isMaxLength(HTML_RENDER_MAX_TITLE_LENGTH))),
      height: Schema.optional(Schema.Int),
    }),
  ),
});

const AskDecisionTool = Tool.make("ask_decision", {
  description:
    "Ask for a decision in this thread. Give a standalone subject and context explaining what matters now. Include obvious choices as options, including explicit allow and decline choices when requesting permission. Describe what each option changes and recommend one by number (1 first), with confidence 0 to 100 and a reason. Omit options and recommendation only when you need an open-ended fact and cannot give meaningful choices. Attach a free-form visual when helpful: use html_preview first, then pass html or an absolute path and its height here. Returns immediately. The answer arrives as a user message.",
  parameters: Schema.Struct({
    clientRequestId: Schema.optional(
      Schema.String.check(Schema.isPattern(/\S/), Schema.isMaxLength(128)),
    ),
    subject: DecisionText,
    questions: Schema.Array(DecisionQuestion).check(Schema.isMinLength(1), Schema.isMaxLength(12)),
  }),
  success: Schema.Struct({ requestId: Schema.String, message: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    HtmlRender.HtmlRender,
    McpProviderSessions.McpProviderSessions,
    SecureRandom.SecureRandom,
  ],
})
  .annotate(Tool.Title, "Ask for a decision")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const HtmlPreviewToolkit = Toolkit.make(HtmlPreviewTool);

export const HtmlRenderToolkit = Toolkit.make(HtmlRenderTool, AskDecisionTool);

export const HtmlToolkit = Toolkit.make(HtmlPreviewTool, HtmlRenderTool, AskDecisionTool);
