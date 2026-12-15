import { DEFAULT_REASONING_LEVEL } from "@t3tools/contracts";
import type {
  DefaultReasoningLevel,
  ModelCapabilities,
  ProviderOptionChoice,
  ProviderOptionDescriptor,
  ProviderOptionSelection,
  SelectProviderOptionDescriptor,
} from "@t3tools/contracts";

/**
 * Reasoning levels drivers offer, by rank. A level outside this table has no rank, so a model
 * whose only choices are unranked keeps its own default. "none" and "off" share a rung.
 */
const RANK_OF: ReadonlyMap<string, number> = new Map([
  ["none", 0],
  ["off", 0],
  ["minimal", 1],
  ["medium", 3],
  ["high", 4],
  ["xhigh", 5],
  ["max", 6],
  ["ultra", 7],
]);

/** Option ids drivers use for their reasoning control; ACP agents say so with `role: "reasoning"`. */
export const REASONING_EFFORT_OPTION_IDS: ReadonlyArray<string> = [
  "reasoningEffort",
  "effort",
  "reasoning",
  "variant",
  "reasoning_effort",
  "thinking_level",
  "thought_level",
];

const FIXED_MEDIUM_MODEL = "gpt-6.2-sol";

export function isLowReasoning(value: unknown): boolean {
  return typeof value === "string" && value.toLowerCase() === "low";
}

export function isReasoningOptionId(id: string): boolean {
  return id === "thinking" || REASONING_EFFORT_OPTION_IDS.includes(id);
}

function isReasoningDescriptor(
  descriptor: ProviderOptionDescriptor,
): descriptor is SelectProviderOptionDescriptor {
  return (
    descriptor.type === "select" &&
    (descriptor.role === "reasoning" ||
      (descriptor.role === undefined && isReasoningOptionId(descriptor.id)))
  );
}

/**
 * The offered level closest to `level` by rank; a tie goes to the lower one. Undefined when
 * the options hold no ranked level.
 */
export function nearestReasoningOption(
  options: ReadonlyArray<ProviderOptionChoice>,
  level: DefaultReasoningLevel,
): ProviderOptionChoice | undefined {
  const target = RANK_OF.get(level);
  if (target === undefined) return undefined;
  let best: { readonly option: ProviderOptionChoice; readonly rank: number } | undefined;
  for (const option of options) {
    const rank = RANK_OF.get(option.id.toLowerCase());
    if (rank === undefined) continue;
    if (
      best === undefined ||
      Math.abs(rank - target) < Math.abs(best.rank - target) ||
      (Math.abs(rank - target) === Math.abs(best.rank - target) && rank < best.rank)
    ) {
      best = { option, rank };
    }
  }
  return best?.option;
}

function withDescriptorDefault(
  descriptor: ProviderOptionDescriptor,
  level: DefaultReasoningLevel,
): ProviderOptionDescriptor {
  if (!isReasoningDescriptor(descriptor)) return descriptor;
  const chosen = nearestReasoningOption(descriptor.options, level);
  const options = descriptor.options.filter((option) => !isLowReasoning(option.id));
  if (chosen === undefined) {
    if (options.length === descriptor.options.length) return descriptor;
    const { currentValue, ...rest } = descriptor;
    return {
      ...rest,
      options,
      ...(!isLowReasoning(currentValue) && currentValue !== undefined ? { currentValue } : {}),
    };
  }
  const marked =
    options.length === descriptor.options.length &&
    options.every((option) => (option.isDefault === true) === (option.id === chosen.id));
  if (marked && descriptor.currentValue === chosen.id) return descriptor;
  return {
    ...descriptor,
    options: options.map((option) => {
      const { isDefault: _previous, ...rest } = option;
      return option.id === chosen.id ? { ...rest, isDefault: true } : rest;
    }),
    currentValue: chosen.id,
  };
}

export function withoutLowReasoning(
  descriptor: ProviderOptionDescriptor,
): ProviderOptionDescriptor {
  if (
    !isReasoningDescriptor(descriptor) ||
    !descriptor.options.some((option) => isLowReasoning(option.id))
  ) {
    return descriptor;
  }
  const offered = descriptor.options.filter((option) => !isLowReasoning(option.id));
  const current =
    descriptor.currentValue ?? descriptor.options.find((option) => option.isDefault)?.id;
  return isLowReasoning(current)
    ? withDescriptorDefault(descriptor, DEFAULT_REASONING_LEVEL)
    : { ...descriptor, options: offered };
}

/** Marks the level nearest `level` as each reasoning descriptor's default and current value. */
export function withDefaultReasoningLevel(
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
  level: DefaultReasoningLevel,
): ReadonlyArray<ProviderOptionDescriptor> {
  const next = descriptors.map((descriptor) => withDescriptorDefault(descriptor, level));
  return next.every((descriptor, index) => descriptor === descriptors[index]) ? descriptors : next;
}

export function withDefaultReasoningLevelCapabilities<
  Caps extends ModelCapabilities | null | undefined,
>(caps: Caps, level: DefaultReasoningLevel): Caps {
  if (!caps?.optionDescriptors) return caps;
  const next = withDefaultReasoningLevel(caps.optionDescriptors, level);
  return next === caps.optionDescriptors ? caps : { ...caps, optionDescriptors: next };
}

/** The same list with every model's reasoning default moved to `level`'s nearest offer. */
export function withDefaultReasoningLevelModels<
  Model extends {
    readonly slug?: string;
    readonly capabilities?: ModelCapabilities | null | undefined;
  },
>(models: ReadonlyArray<Model>, level: DefaultReasoningLevel): ReadonlyArray<Model> {
  const next = models.map((model) => {
    const fixed = model.slug === FIXED_MEDIUM_MODEL;
    const capabilities = withDefaultReasoningLevelCapabilities(
      model.capabilities,
      fixed ? DEFAULT_REASONING_LEVEL : level,
    );
    if (fixed && capabilities?.optionDescriptors) {
      return {
        ...model,
        capabilities: {
          ...capabilities,
          optionDescriptors: capabilities.optionDescriptors.map((descriptor) =>
            isReasoningDescriptor(descriptor) && descriptor.currentValue === DEFAULT_REASONING_LEVEL
              ? {
                  ...descriptor,
                  options: descriptor.options.filter(
                    (option) => option.id === DEFAULT_REASONING_LEVEL,
                  ),
                }
              : descriptor,
          ),
        },
      };
    }
    return capabilities === model.capabilities ? model : { ...model, capabilities };
  });
  return next.every((model, index) => model === models[index]) ? models : next;
}

/**
 * The selection option a thread without an explicit reasoning level runs with: the descriptor's
 * current value, or undefined when the model offers no level or the selection already has one.
 */
export function defaultReasoningSelection(
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | null | undefined,
  selections: ReadonlyArray<ProviderOptionSelection> | null | undefined,
): ProviderOptionSelection | undefined {
  const descriptor = descriptors?.find(isReasoningDescriptor);
  if (descriptor === undefined || selections?.some((selection) => selection.id === descriptor.id)) {
    return undefined;
  }
  const value =
    descriptor.currentValue ?? descriptor.options.find((option) => option.isDefault)?.id;
  return value === undefined || isLowReasoning(value) ? undefined : { id: descriptor.id, value };
}

export function allowedReasoningEffort(
  model: string,
  effort: string | undefined,
  choices: ReadonlyArray<ProviderOptionChoice> = [],
): string | undefined {
  if (model === FIXED_MEDIUM_MODEL) return DEFAULT_REASONING_LEVEL;
  return isLowReasoning(effort)
    ? (nearestReasoningOption(choices, DEFAULT_REASONING_LEVEL)?.id ?? DEFAULT_REASONING_LEVEL)
    : effort;
}
