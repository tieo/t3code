import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { ForwardCompatibleArray, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderDriverKind } from "./providerInstance.ts";

export const ProviderOptionDescriptorType = Schema.Literals(["select", "boolean"]);
export type ProviderOptionDescriptorType = typeof ProviderOptionDescriptorType.Type;

export const ProviderOptionChoice = Schema.Struct({
  id: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  description: Schema.optional(TrimmedNonEmptyString),
  isDefault: Schema.optional(Schema.Boolean),
});
export type ProviderOptionChoice = typeof ProviderOptionChoice.Type;

const ProviderOptionDescriptorBase = {
  id: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  description: Schema.optional(TrimmedNonEmptyString),
} as const;

export const SelectProviderOptionDescriptor = Schema.Struct({
  ...ProviderOptionDescriptorBase,
  type: Schema.Literal("select"),
  options: Schema.Array(ProviderOptionChoice),
  currentValue: Schema.optional(TrimmedNonEmptyString),
  promptInjectedValues: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  /**
   * `reasoning` marks the reasoning control when its id is an agent's own, such as an ACP
   * `thought_level`. `mode` marks the agent's own session mode, which can skip approvals.
   */
  role: Schema.optional(Schema.Literals(["reasoning", "mode"])),
});
export type SelectProviderOptionDescriptor = typeof SelectProviderOptionDescriptor.Type;

export const BooleanProviderOptionDescriptor = Schema.Struct({
  ...ProviderOptionDescriptorBase,
  type: Schema.Literal("boolean"),
  currentValue: Schema.optional(Schema.Boolean),
  role: Schema.optional(Schema.Literal("mode")),
});
export type BooleanProviderOptionDescriptor = typeof BooleanProviderOptionDescriptor.Type;

export const ProviderOptionDescriptor = Schema.Union([
  SelectProviderOptionDescriptor,
  BooleanProviderOptionDescriptor,
]);
export type ProviderOptionDescriptor = typeof ProviderOptionDescriptor.Type;

export const ProviderOptionSelectionValue = Schema.Union([TrimmedNonEmptyString, Schema.Boolean]);
export type ProviderOptionSelectionValue = typeof ProviderOptionSelectionValue.Type;

export const ProviderOptionSelection = Schema.Struct({
  id: TrimmedNonEmptyString,
  value: ProviderOptionSelectionValue,
});
export type ProviderOptionSelection = typeof ProviderOptionSelection.Type;

const LegacyProviderOptionSelectionsObject = Schema.Record(Schema.String, Schema.Unknown);

const ProviderOptionSelectionsFromLegacyObject = LegacyProviderOptionSelectionsObject.pipe(
  Schema.decodeTo(
    Schema.Array(ProviderOptionSelection),
    SchemaTransformation.transformEffect({
      decode: (record) => Effect.succeed(coerceLegacyOptionsObjectToArray(record)),
      encode: (selections) => Effect.succeed(canonicalSelectionsToLegacyObject(selections)),
    }),
  ),
);

export const ProviderOptionSelections = Schema.Union([
  Schema.Array(ProviderOptionSelection),
  ProviderOptionSelectionsFromLegacyObject,
]);
export type ProviderOptionSelections = typeof ProviderOptionSelections.Type;

function coerceLegacyOptionsObjectToArray(
  record: Record<string, unknown>,
): ReadonlyArray<ProviderOptionSelection> {
  const entries: Array<ProviderOptionSelection> = [];
  for (const [rawKey, rawValue] of Object.entries(record)) {
    const id = typeof rawKey === "string" ? rawKey.trim() : "";
    if (id.length === 0) continue;
    if (typeof rawValue === "string") {
      const trimmed = rawValue.trim();
      if (trimmed.length > 0) entries.push({ id, value: trimmed });
    } else if (typeof rawValue === "boolean") {
      entries.push({ id, value: rawValue });
    }
  }
  return entries;
}

function canonicalSelectionsToLegacyObject(
  selections: ReadonlyArray<ProviderOptionSelection>,
): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (const { id, value } of selections) {
    out[id] = value;
  }
  return out;
}

export const ModelCapabilities = Schema.Struct({
  optionDescriptors: Schema.optional(Schema.Array(ProviderOptionDescriptor)),
  /** Sent in place of `optionDescriptors` to clients that ask for `modelCapabilityProfiles`. */
  optionProfileId: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ModelCapabilities = typeof ModelCapabilities.Type;

export const ModelCapabilityProfiles = Schema.Record(
  TrimmedNonEmptyString,
  ForwardCompatibleArray(ProviderOptionDescriptor),
);
export type ModelCapabilityProfiles = typeof ModelCapabilityProfiles.Type;

export const CustomModelEntry = Schema.Struct({
  slug: TrimmedNonEmptyString,
  name: Schema.optional(TrimmedNonEmptyString),
  capabilities: Schema.optional(ModelCapabilities),
});
export type CustomModelEntry = typeof CustomModelEntry.Type;

export const CustomModelSetting = Schema.Union([Schema.String, CustomModelEntry]);
export type CustomModelSetting = typeof CustomModelSetting.Type;

const CODEX_DRIVER_KIND = ProviderDriverKind.make("codex");
const CLAUDE_DRIVER_KIND = ProviderDriverKind.make("claudeAgent");
const COPILOT_DRIVER_KIND = ProviderDriverKind.make("githubCopilot");
const CURSOR_DRIVER_KIND = ProviderDriverKind.make("cursor");
const GROK_DRIVER_KIND = ProviderDriverKind.make("grok");
const FX_DRIVER_KIND = ProviderDriverKind.make("fx");
const KIRO_DRIVER_KIND = ProviderDriverKind.make("kiro");
const MUSE_DRIVER_KIND = ProviderDriverKind.make("muse");
const PI_DRIVER_KIND = ProviderDriverKind.make("pi");
const ACP_REGISTRY_DRIVER_KIND = ProviderDriverKind.make("acpRegistry");
const OPENCODE_DRIVER_KIND = ProviderDriverKind.make("opencode");

export const DEFAULT_MODEL = "gpt-6.3-astra";

/** First model present in model/list wins; otherwise use Codex's isDefault. */
export const PREFERRED_DEFAULT_CODEX_MODELS: ReadonlyArray<string> = [
  DEFAULT_MODEL,
  "gpt-6-astra",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
];
export const DEFAULT_TEXT_GENERATION_MODEL = "gpt-6-luna";
/** The model an Antigravity instance advertises as its default. Never send this ID to ACP. */
export const ANTIGRAVITY_DEFAULT_MODEL = "antigravity-default";
export const DEFAULT_TEXT_GENERATION_REASONING_EFFORT = "medium";

/** Levels the server-wide default reasoning level can name, lowest first. */
const SelectableReasoningLevel = Schema.Literals(["medium", "high", "xhigh", "max", "ultra"]);
export type DefaultReasoningLevel = typeof SelectableReasoningLevel.Type;
export const DEFAULT_REASONING_LEVEL: DefaultReasoningLevel = "medium";
export const DEFAULT_REASONING_LEVEL_CHOICES = SelectableReasoningLevel.literals;
export const DefaultReasoningLevel = Schema.Literals([
  "low",
  ...DEFAULT_REASONING_LEVEL_CHOICES,
]).pipe(
  Schema.decodeTo(
    SelectableReasoningLevel,
    SchemaTransformation.transform({
      decode: (level): DefaultReasoningLevel => (level === "low" ? DEFAULT_REASONING_LEVEL : level),
      encode: (level) => level,
    }),
  ),
);

/** Let Muse pick the account's default model. Never send this ID to Muse. */
export const MUSE_DEFAULT_MODEL = "default";

/** The cheapest Muse model; bulk/side text generation names it explicitly instead of the sentinel. */
export const MUSE_CHEAPEST_MODEL = "muse-ember-1.1";

export const DEFAULT_MODEL_BY_PROVIDER: Partial<Record<ProviderDriverKind, string>> = {
  [CODEX_DRIVER_KIND]: DEFAULT_MODEL,
  [CLAUDE_DRIVER_KIND]: "claude-opus-5-6",
  [CURSOR_DRIVER_KIND]: "auto",
  [COPILOT_DRIVER_KIND]: "auto",
  [FX_DRIVER_KIND]: "default",
  // Keeps the Kiro session's current model; real models come from its `model` config option.
  [KIRO_DRIVER_KIND]: "default",
  [MUSE_DRIVER_KIND]: MUSE_DEFAULT_MODEL,
  [ACP_REGISTRY_DRIVER_KIND]: "default",
  // "default" defers to the user's own Pi settings.json model selection.
  [PI_DRIVER_KIND]: "default",
  [OPENCODE_DRIVER_KIND]: "openai/gpt-5",
  [ProviderDriverKind.make("antigravity")]: ANTIGRAVITY_DEFAULT_MODEL,
  // Legacy ACP Grok defers to its agent's own default, like the other ACP drivers.
  [GROK_DRIVER_KIND]: "default",
};

export const DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER: Partial<
  Record<ProviderDriverKind, string>
> = {
  [MUSE_DRIVER_KIND]: MUSE_CHEAPEST_MODEL,
  [CODEX_DRIVER_KIND]: DEFAULT_TEXT_GENERATION_MODEL,
  [ProviderDriverKind.make("antigravity")]: ANTIGRAVITY_DEFAULT_MODEL,
  [CLAUDE_DRIVER_KIND]: "claude-haiku-5-5",
  [CURSOR_DRIVER_KIND]: "composer-2.5",
  [OPENCODE_DRIVER_KIND]: "opencode/big-pickle",
  [PI_DRIVER_KIND]: "default",
  [GROK_DRIVER_KIND]: "default",
  [KIRO_DRIVER_KIND]: "default",
  [ACP_REGISTRY_DRIVER_KIND]: "default",
};

export const MODEL_SLUG_ALIASES_BY_PROVIDER: Partial<
  Record<ProviderDriverKind, Record<string, string>>
> = {
  [CODEX_DRIVER_KIND]: {
    "gpt-5-codex": "gpt-5.4",
    "5.4": "gpt-5.4",
    "5.3": "gpt-5.3-codex",
    "gpt-5.3": "gpt-5.3-codex",
    "5.3-spark": "gpt-5.3-codex-spark",
    "gpt-5.3-spark": "gpt-5.3-codex-spark",
  },
  [CLAUDE_DRIVER_KIND]: {},
  [CURSOR_DRIVER_KIND]: {
    composer: "composer-2.5",
    "composer-1.5": "composer-1.5",
    "composer-1": "composer-1.5",
    "opus-4.6-thinking": "claude-opus-4-6",
    "opus-4.6": "claude-opus-4-6",
    "sonnet-4.6-thinking": "claude-sonnet-4-6",
    "sonnet-4.6": "claude-sonnet-4-6",
    "opus-4.5-thinking": "claude-opus-4-5",
    "opus-4.5": "claude-opus-4-5",
  },
  [OPENCODE_DRIVER_KIND]: {},
};

interface ProviderDefinition {
  readonly label: string;
  /** Default probe endpoint for drivers with a dedicated service. */
  readonly apiHost?: string;
  readonly process?: { readonly group: string; readonly pattern: RegExp };
  readonly metricFamily?: { readonly label: string; readonly pattern: RegExp };
  readonly runtimeModelCatalog?: boolean;
  readonly runtimeDefaultAlias?: boolean;
  readonly completeModelCatalog?: boolean;
}

export const PROVIDER_DEFINITIONS: Partial<Record<ProviderDriverKind, ProviderDefinition>> = {
  [ProviderDriverKind.make("antigravity")]: {
    label: "Antigravity",
    apiHost: "daily-cloudcode-pa.googleapis.com",
    process: { group: "antigravity", pattern: /antigravity|gemini|\bagy\b/i },
    metricFamily: { label: "gemini", pattern: /gemini|^antigravity-default$/i },
    runtimeModelCatalog: true,
    completeModelCatalog: true,
    runtimeDefaultAlias: true,
  },
  [CODEX_DRIVER_KIND]: {
    label: "Codex",
    apiHost: "chatgpt.com",
    process: { group: "codex", pattern: /codex/i },
    metricFamily: { label: "gpt", pattern: /gpt/i },
    runtimeModelCatalog: true,
  },
  [CLAUDE_DRIVER_KIND]: {
    label: "Claude",
    apiHost: "api.anthropic.com",
    process: { group: "claude", pattern: /claude/i },
    metricFamily: { label: "claude", pattern: /claude/i },
  },
  [CURSOR_DRIVER_KIND]: {
    label: "Grok Build",
    apiHost: "api2.cursor.sh",
    process: { group: "cursor", pattern: /cursor/i },
    runtimeModelCatalog: true,
  },
  [COPILOT_DRIVER_KIND]: {
    label: "GitHub Copilot",
    apiHost: "api.githubcopilot.com",
    process: { group: "copilot", pattern: /copilot/i },
    runtimeModelCatalog: true,
  },
  [GROK_DRIVER_KIND]: {
    label: "Grok Build (legacy ACP)",
    apiHost: "api.x.ai",
    process: { group: "grok", pattern: /grok/i },
  },
  [FX_DRIVER_KIND]: { label: "fx", process: { group: "fx", pattern: /\bfx\b/i } },
  [KIRO_DRIVER_KIND]: {
    label: "Kiro",
    apiHost: "q.us-east-1.amazonaws.com",
    process: { group: "kiro", pattern: /kiro/i },
  },
  [MUSE_DRIVER_KIND]: {
    label: "Muse Code",
    apiHost: "api.meta.ai",
    process: { group: "muse", pattern: /\bmuse\b/i },
    metricFamily: { label: "muse", pattern: /\bmuse\b/i },
    runtimeModelCatalog: true,
    runtimeDefaultAlias: true,
  },
  [ACP_REGISTRY_DRIVER_KIND]: {
    label: "ACP Registry",
    runtimeModelCatalog: true,
    runtimeDefaultAlias: true,
  },
  [PI_DRIVER_KIND]: {
    label: "Pi",
    process: { group: "pi", pattern: /\bpi\b/i },
    runtimeModelCatalog: true,
  },
  [OPENCODE_DRIVER_KIND]: {
    label: "OpenCode",
    apiHost: "opencode.ai",
    process: { group: "opencode", pattern: /opencode/i },
    runtimeModelCatalog: true,
  },
};

export const PROVIDER_DISPLAY_NAMES: Partial<Record<ProviderDriverKind, string>> =
  Object.fromEntries(
    Object.entries(PROVIDER_DEFINITIONS).map(([driver, definition]) => [driver, definition.label]),
  );

const providerProcesses = Object.values(PROVIDER_DEFINITIONS).flatMap(({ process }) =>
  process ? [process] : [],
);

export function matchProviderProcessGroup(label: string): string | undefined {
  return providerProcesses.find(({ pattern }) => pattern.test(label))?.group;
}

export const PROVIDER_PROCESS_GROUPS: ReadonlySet<string> = new Set(
  providerProcesses.map(({ group }) => group),
);
