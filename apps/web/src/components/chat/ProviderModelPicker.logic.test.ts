import { describe, expect, it } from "vite-plus/test";

import { retainedModelWhileProviderLocked } from "./ProviderModelPicker.logic";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";

const entry = (driverKind: string, enabled = false, isAvailable = false) => ({
  driverKind: ProviderDriverKind.make(driverKind),
  enabled,
  isAvailable,
  models: [{ slug: "saved/model", name: "Saved" }],
});

describe("retainedModelWhileProviderLocked", () => {
  it("keeps the saved model row for opencode while its provider is locked", () => {
    expect(retainedModelWhileProviderLocked(entry("opencode"), "saved/model")).toEqual({
      slug: "saved/model",
      name: "Saved",
    });
    expect(retainedModelWhileProviderLocked(entry("opencode"), "gone/model")).toEqual({
      slug: "gone/model",
      name: "gone/model",
    });
  });

  it("still drops the row for antigravity and while the provider is usable", () => {
    expect(retainedModelWhileProviderLocked(entry("antigravity"), "saved/model")).toBeUndefined();
    expect(
      retainedModelWhileProviderLocked(entry("opencode", true, true), "saved/model"),
    ).toBeUndefined();
    expect(retainedModelWhileProviderLocked(entry("codex"), "saved/model")).toEqual({
      slug: "saved/model",
      name: "Saved",
    });
  });
});
