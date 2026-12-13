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
  ["low", 2],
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
    const rank = RANK_OF.get(option.id);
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
  if (chosen === undefined) return descriptor;
  const marked = descriptor.options.every(
    (option) => (option.isDefault === true) === (option.id === chosen.id),
  );
  if (marked && descriptor.currentValue === chosen.id) return descriptor;
  return {
    ...descriptor,
    options: descriptor.options.map((option) => {
      const { isDefault: _previous, ...rest } = option;
      return option.id === chosen.id ? { ...rest, isDefault: true } : rest;
    }),
    currentValue: chosen.id,
  };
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
  Model extends { readonly capabilities?: ModelCapabilities | null | undefined },
>(models: ReadonlyArray<Model>, level: DefaultReasoningLevel): ReadonlyArray<Model> {
  const next = models.map((model) => {
    const capabilities = withDefaultReasoningLevelCapabilities(model.capabilities, level);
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
  return value === undefined ? undefined : { id: descriptor.id, value };
}
