import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import { useState } from "react";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { ProviderModelPicker } from "./ProviderModelPicker";

const instanceId = ProviderInstanceId.make("codex");

function Picker({ keybindings = [] }: { keybindings?: ResolvedKeybindingsConfig }) {
  const [model, setModel] = useState("original");
  return (
    <>
      <output aria-label="Selected model">{model}</output>
      <ProviderModelPicker
        environmentId={null}
        activeInstanceId={instanceId}
        model={model}
        lockedProvider={null}
        instanceEntries={deriveProviderInstanceEntries([
          {
            instanceId,
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            installed: true,
            version: null,
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: "2026-01-01T00:00:00.000Z",
            models: [],
            slashCommands: [],
            skills: [],
          },
        ])}
        keybindings={keybindings}
        modelOptionsByInstance={
          new Map([
            [
              instanceId,
              [
                { slug: "original", name: "Original model" },
                { slug: "target", name: "Target model" },
              ],
            ],
          ])
        }
        triggerAriaLabel="Choose model"
        onInstanceModelChange={(_, selected) => setModel(selected)}
      />
    </>
  );
}

it("keeps composition keys out of model selection and dismissal", async () => {
  await using screen = await render(<Picker />);
  await page.getByRole("button", { name: "Choose model" }).click();
  const search = page.getByPlaceholder("Search models...");
  await search.fill("Target");
  await expect.element(page.getByRole("option", { name: /Target model/ })).toBeVisible();

  for (const nativeEvent of [{ isComposing: true }, { keyCode: 229 }]) {
    for (const key of ["Enter", "Escape"]) {
      const event = new KeyboardEvent("keydown", {
        key,
        ...nativeEvent,
        bubbles: true,
        cancelable: true,
      });
      await act(() => search.element().dispatchEvent(event));
      expect(event.defaultPrevented).toBe(false);
      await expect.element(search).toBeVisible();
      await expect
        .element(screen.getByRole("status", { name: "Selected model" }))
        .toHaveTextContent("original");
    }
  }

  await userEvent.keyboard("{Enter}");
  await expect.element(search).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("status", { name: "Selected model" }))
    .toHaveTextContent("target");
  await page.getByRole("button", { name: "Choose model" }).click();
  await expect.element(search).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(search).not.toBeInTheDocument();
});

it("marks a seat whose usage readings are full and still lets it be picked", async () => {
  const fullSeat = ProviderInstanceId.make("claudeAgent");
  const picked: Array<string> = [];
  const provider = (instance: ProviderInstanceId, usedPercent: number) => ({
    instanceId: instance,
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready" as const,
    auth: { status: "authenticated" as const },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: "2026-01-01T00:00:00.000Z",
      windows: [
        { id: "seven_day", kind: "weekly" as const, label: "Weekly", usedPercent: 99 },
        {
          id: "seven_day_opus",
          kind: "weekly" as const,
          label: "Weekly Opus",
          usedPercent,
          modelIds: ["claude-opus-5-5"],
        },
      ],
    },
  });
  await using _screen = await render(
    <ProviderModelPicker
      environmentId={null}
      activeInstanceId={fullSeat}
      model="claude-sonnet-5-5"
      lockedProvider={null}
      instanceEntries={deriveProviderInstanceEntries([provider(fullSeat, 100)])}
      modelOptionsByInstance={
        new Map([
          [
            fullSeat,
            [
              { slug: "claude-opus-5-5", name: "Claude Opus 5.5" },
              { slug: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
            ],
          ],
        ])
      }
      triggerAriaLabel="Choose model"
      onInstanceModelChange={(instance, model) => picked.push(`${instance}/${model}`)}
    />,
  );
  await page.getByRole("button", { name: "Choose model" }).click();
  const opus = page.getByRole("option", { name: /Claude Opus 5\.5/ });
  const sonnet = page.getByRole("option", { name: /Claude Sonnet 5\.5/ });
  await expect.element(opus.getByText("Limited")).toBeVisible();
  await expect.element(sonnet.getByText("Limited")).not.toBeInTheDocument();
  await opus.click();
  expect(picked).toEqual(["claudeAgent/claude-opus-5-5"]);
});

it("marks a seat full for the model a move would run there when it lacks the composer's", async () => {
  const current = ProviderInstanceId.make("claudeAgent");
  const other = ProviderInstanceId.make("seat-second");
  const seat = (instanceId: ProviderInstanceId, displayName: string, usedPercent: number) => ({
    instanceId,
    displayName,
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready" as const,
    auth: { status: "authenticated" as const },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models:
      instanceId === current
        ? [{ slug: "claude-opus-5-5", name: "Claude Opus 5.5", isCustom: false, capabilities: {} }]
        : [
            {
              slug: "claude-sonnet-5-5",
              name: "Claude Sonnet 5.5",
              isCustom: false,
              isDefault: true,
              capabilities: {},
            },
          ],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: "2026-01-01T00:00:00.000Z",
      windows: [
        {
          id: "seven_day_sonnet",
          kind: "weekly" as const,
          label: "Weekly Sonnet",
          usedPercent,
          modelIds: ["claude-sonnet-5-5"],
        },
      ],
    },
  });
  await using _screen = await render(
    <ProviderModelPicker
      environmentId={null}
      activeInstanceId={current}
      model="claude-opus-5-5"
      lockedProvider={null}
      instanceEntries={deriveProviderInstanceEntries([
        seat(current, "Auto seat", 0),
        seat(other, "Second seat", 100),
      ])}
      modelOptionsByInstance={
        new Map([
          [current, [{ slug: "claude-opus-5-5", name: "Claude Opus 5.5" }]],
          [other, [{ slug: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" }]],
        ])
      }
      triggerAriaLabel="Choose model"
      onInstanceModelChange={() => {}}
    />,
  );
  await page.getByRole("button", { name: "Choose model" }).click();
  await expect.element(page.getByRole("button", { name: "Second seat: Limited." })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Auto seat", exact: true })).toBeVisible();
});
