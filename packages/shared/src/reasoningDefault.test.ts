import { describe, expect, it } from "vite-plus/test";

import {
  defaultReasoningSelection,
  withDefaultReasoningLevel,
  withDefaultReasoningLevelModels,
} from "./reasoningDefault.ts";
import type {
  ProviderOptionDescriptor,
  SelectProviderOptionDescriptor,
} from "@t3tools/contracts/model";

const effortDescriptor = (
  id: string,
  levels: ReadonlyArray<string>,
  defaultLevel?: string,
): SelectProviderOptionDescriptor => ({
  id,
  label: "Reasoning",
  type: "select",
  options: levels.map((level) => ({
    id: level,
    label: level,
    ...(level === defaultLevel ? { isDefault: true } : {}),
  })),
  ...(defaultLevel ? { currentValue: defaultLevel } : {}),
});

const defaultOf = (descriptors: ReadonlyArray<ProviderOptionDescriptor>) => {
  const descriptor = descriptors[0];
  if (descriptor?.type !== "select") throw new Error("expected a select descriptor");
  return {
    current: descriptor.currentValue,
    marked: descriptor.options.filter((option) => option.isDefault).map((option) => option.id),
  };
};

describe("withDefaultReasoningLevel", () => {
  it("moves the default from the model's own level to the setting", () => {
    const next = withDefaultReasoningLevel(
      [effortDescriptor("reasoningEffort", ["low", "medium", "high", "xhigh"], "low")],
      "medium",
    );
    expect(defaultOf(next)).toEqual({ current: "medium", marked: ["medium"] });
  });

  it("omits Low and uses the next supported level", () => {
    const next = withDefaultReasoningLevel(
      [effortDescriptor("reasoningEffort", ["low", "high"], "high")],
      "medium",
    );
    expect(defaultOf(next)).toEqual({ current: "high", marked: ["high"] });
    expect(next[0]).toMatchObject({ options: [{ id: "high" }] });
  });

  it("takes the nearest level when the setting is above every offer", () => {
    const next = withDefaultReasoningLevel(
      [effortDescriptor("effort", ["low", "medium", "high"], "medium")],
      "max",
    );
    expect(defaultOf(next)).toEqual({ current: "high", marked: ["high"] });
  });

  it("reads a role marked reasoning control and leaves other options alone", () => {
    const acp: ProviderOptionDescriptor = {
      ...effortDescriptor("thought_level", ["low", "medium", "high"], "high"),
      role: "reasoning",
    };
    const tier = effortDescriptor("serviceTier", ["standard", "fast"], "standard");
    const next = withDefaultReasoningLevel([acp, tier], "medium");
    expect(next[0] && defaultOf([next[0]]).current).toBe("medium");
    expect(next[1]).toBe(tier);
  });

  it("recognizes untagged effort IDs and respects an explicit mode role", () => {
    const effort = effortDescriptor("reasoning_effort", ["low", "medium"], "low");
    const mode = { ...effort, role: "mode" as const };
    const next = withDefaultReasoningLevel([effort, mode], "medium");
    expect(defaultOf(next).current).toBe("medium");
    expect(next[1]).toBe(mode);
  });

  it("keeps a control whose choices have no rank", () => {
    const modes = [effortDescriptor("variant", ["fast", "slow"], "fast")];
    expect(withDefaultReasoningLevel(modes, "medium")).toBe(modes);
  });

  it("ignores an unranked choice beside ranked ones", () => {
    const next = withDefaultReasoningLevel(
      [effortDescriptor("variant", ["default", "low", "high"], "default")],
      "high",
    );
    expect(defaultOf(next)).toEqual({ current: "high", marked: ["high"] });
  });

  it("is stable when applied again and returns the same list when nothing moves", () => {
    const once = withDefaultReasoningLevel(
      [effortDescriptor("reasoningEffort", ["low", "medium", "high"], "low")],
      "medium",
    );
    expect(withDefaultReasoningLevel(once, "medium")).toBe(once);
  });
});

describe("withDefaultReasoningLevelModels", () => {
  it("leaves a model that offers no level as it is", () => {
    const models = [{ slug: "plain", capabilities: { optionDescriptors: [] } }];
    expect(withDefaultReasoningLevelModels(models, "medium")).toBe(models);
  });
});

describe("defaultReasoningSelection", () => {
  const descriptors = withDefaultReasoningLevel(
    [effortDescriptor("reasoningEffort", ["low", "medium", "high"], "low")],
    "medium",
  );

  it("names the default for a selection without a level", () => {
    expect(defaultReasoningSelection(descriptors, [])).toEqual({
      id: "reasoningEffort",
      value: "medium",
    });
  });

  it("names nothing when the selection already has a level", () => {
    expect(
      defaultReasoningSelection(descriptors, [{ id: "reasoningEffort", value: "high" }]),
    ).toBeUndefined();
  });

  it("names nothing for a model that offers no level", () => {
    expect(defaultReasoningSelection([], [])).toBeUndefined();
  });
});
