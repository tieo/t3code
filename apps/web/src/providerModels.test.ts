import type { ModelCapabilities } from "@t3tools/contracts/model";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import { describe, expect, it } from "vite-plus/test";

import { getProviderModelCapabilities, keepsUnavailableModelOptions } from "./providerModels";

const PROVIDER = ProviderDriverKind.make("claudeAgent");

function capabilities(id: string): ModelCapabilities {
  return {
    optionDescriptors: [{ id, label: id, type: "boolean" }],
  };
}

function model(input: {
  slug: string;
  capabilities: ModelCapabilities;
  aliases?: ReadonlyArray<string>;
  isCustom?: boolean;
}): ServerProviderModel {
  return {
    slug: input.slug,
    name: input.slug,
    ...(input.aliases ? { aliases: [...input.aliases] } : {}),
    isCustom: input.isCustom ?? false,
    capabilities: input.capabilities,
  };
}

function agentDescriptor(input: {
  options: ReadonlyArray<{ id: string; isDefault?: true }>;
  currentValue: string;
}) {
  const caps = getProviderModelCapabilities(
    [
      model({
        slug: "synthetic-model",
        capabilities: {
          optionDescriptors: [
            {
              id: "agent",
              label: "Agent",
              type: "select",
              options: input.options.map((option) => ({ ...option, label: option.id })),
              currentValue: input.currentValue,
            },
          ],
        },
      }),
    ],
    "synthetic-model",
    PROVIDER,
  );
  return caps.optionDescriptors?.find((descriptor) => descriptor.id === "agent");
}

describe("getProviderModelCapabilities", () => {
  it("resolves model-declared aliases", () => {
    const aliasCapabilities = capabilities("aliased-option");
    const models = [
      model({
        slug: "synthetic-model",
        aliases: ["Legacy-Synthetic-Model"],
        capabilities: aliasCapabilities,
      }),
    ];

    expect(getProviderModelCapabilities(models, "legacy-synthetic-model", PROVIDER)).toEqual(
      aliasCapabilities,
    );
  });

  it("does not substitute another agent for a hidden plan agent", () => {
    const descriptor = agentDescriptor({
      options: [{ id: "plan", isDefault: true }, { id: "reviewer" }, { id: "writer" }],
      currentValue: "plan",
    });

    expect(descriptor).toMatchObject({ options: [{ id: "reviewer" }, { id: "writer" }] });
    expect(descriptor).not.toHaveProperty("currentValue");
  });

  it("falls back to the declared default agent when plan is hidden", () => {
    const descriptor = agentDescriptor({
      options: [{ id: "plan" }, { id: "reviewer" }, { id: "writer", isDefault: true }],
      currentValue: "plan",
    });

    expect(descriptor?.currentValue).toBe("writer");
  });
});

it("keeps a Muse selection when its runtime catalog omits it", () => {
  expect(keepsUnavailableModelOptions(ProviderDriverKind.make("muse"), "muse-spark")).toBe(true);
  expect(keepsUnavailableModelOptions(ProviderDriverKind.make("muse"), "default")).toBe(false);
  expect(keepsUnavailableModelOptions(PROVIDER, "claude-sonnet")).toBe(false);
});
