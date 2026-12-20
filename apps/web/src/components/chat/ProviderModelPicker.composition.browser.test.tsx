import "~/index.css";
import { RegistryContext } from "@effect/atom-react";
import { Atom, AtomRegistry } from "effect/reactivity";
import { serverEnvironment } from "~/state/server";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import { useState } from "react";
import { createPortal } from "react-dom";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { OwnerWindowContext } from "../../lib/ownerWindow";
import { act, fakeTimers, render } from "../../../test/render";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { PortalContainerContext } from "../ui/portal-container";
import { AccessAppealLink } from "./ModelPickerContent";
import { ProviderModelPicker } from "./ProviderModelPicker";

const instanceId = ProviderInstanceId.make("codex");

it("selects an exact seat for a shared model and can return to Smart routing", async () => {
  const other = ProviderInstanceId.make("other");
  const entries = deriveProviderInstanceEntries(
    [instanceId, other].map((id) => ({
      instanceId: id,
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready" as const,
      auth: { status: "authenticated" as const },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: [{ slug: "target", name: "Shared model", isCustom: false, capabilities: {} }],
      slashCommands: [],
      skills: [],
    })),
  );
  const select = vi.fn();
  const environmentId = EnvironmentId.make("picker-test");
  const settings = serverEnvironment.settingsValueAtom(environmentId);
  const registry = AtomRegistry.make({
    initialValues: [
      Atom.initialValue(settings, {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: Object.fromEntries(
          entries.map(({ instanceId: id }, index) => [
            id,
            {
              driver: ProviderDriverKind.make("codex"),
              seatGroup: "personal",
              enabled: true,
              displayName: "Pro 200 · " + (index + 1),
            },
          ]),
        ),
      }),
    ],
  });
  await using stack = new AsyncDisposableStack();
  stack.defer(() => registry.dispose());
  registry.mount(settings);
  stack.use(
    await render(
      <RegistryContext value={registry}>
        <ProviderModelPicker
          groupSeats
          environmentId={environmentId}
          activeInstanceId={instanceId}
          model="target"
          lockedProvider={null}
          instanceEntries={entries}
          modelOptionsByInstance={
            new Map(entries.map((entry) => [entry.instanceId, entry.snapshot.models]))
          }
          triggerAriaLabel="Choose model"
          onInstanceModelChange={select}
        />
      </RegistryContext>,
    ),
  );
  await page.getByRole("button", { name: "Choose model" }).click();
  expect(registry.get(settings)?.providerInstances[instanceId]?.seatGroup).toBe("personal");
  const smart = page.getByRole("button", { name: /^Smart routing/ });
  await expect.element(smart).toBeVisible();
  expect(smart.element().textContent).toContain("Pro 200 · 1");
  const second = page.getByRole("button", { name: "Pro 200 · 2" });
  await second.click();
  await expect.element(second).toHaveAttribute("aria-pressed", "true");
  await smart.click();
  await expect.element(smart).toHaveAttribute("aria-pressed", "true");
  await second.click();
  await page.getByRole("option", { name: /Shared model/ }).click();
  expect(select).toHaveBeenCalledWith(other, "target", true);
});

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

it("locks background scroll on the owning pop-out window instead of the main window", async () => {
  const popout = window.open("about:blank", "", "popup,width=640,height=480");
  if (popout === null) throw new Error("expected pop-out window to open");
  using _popout = { [Symbol.dispose]: () => popout.close() };

  await using _screen = await render(
    createPortal(
      <OwnerWindowContext value={popout}>
        <PortalContainerContext value={popout.document.body}>
          <Picker />
        </PortalContainerContext>
      </OwnerWindowContext>,
      popout.document.body,
    ),
  );

  const trigger = popout.document.querySelector<HTMLButtonElement>(
    'button[aria-label="Choose model"]',
  );
  if (trigger === null) throw new Error("expected model picker trigger in pop-out");
  await act(() => trigger.click());
  const pickerContent = await vi.waitFor(() => {
    const node = popout.document.querySelector<HTMLElement>("[data-model-picker-content]");
    expect(node).not.toBeNull();
    return node!;
  });

  const PopoutWheelEvent = (popout as typeof window).WheelEvent;
  const wheel = (target: EventTarget, Wheel: typeof WheelEvent = PopoutWheelEvent) => {
    const event = new Wheel("wheel", { bubbles: true, cancelable: true, deltaY: 120 });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  };

  expect(wheel(popout.document.body)).toBe(true);
  expect(popout.document.body.style.overflow).toBe("hidden");
  expect(wheel(pickerContent)).toBe(false);
  expect(wheel(document.body, WheelEvent)).toBe(false);
  expect(document.body.style.overflow).not.toBe("hidden");

  await act(() => trigger.click());
  await vi.waitFor(() =>
    expect(popout.document.querySelector("[data-model-picker-content]")).toBeNull(),
  );
  expect(wheel(popout.document.body)).toBe(false);
  expect(popout.document.body.style.overflow).toBe("");
});

const quotaCheckedAt = "2026-09-03T12:00:00.000Z";

it("marks a seat whose usage readings are full and still lets it be picked", async () => {
  using _timers = fakeTimers();
  vi.setSystemTime(quotaCheckedAt);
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
      checkedAt: quotaCheckedAt,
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
  await expect.element(opus.getByText(/^Limited/)).toBeVisible();
  await expect.element(sonnet.getByText(/^Limited/)).not.toBeInTheDocument();
  await opus.click();
  expect(picked).toEqual(["claudeAgent/claude-opus-5-5"]);
});

it("marks a seat full for the model a move would run there when it lacks the composer's", async () => {
  using _timers = fakeTimers();
  vi.setSystemTime(quotaCheckedAt);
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
      checkedAt: quotaCheckedAt,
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
  await expect
    .element(page.getByRole("button", { name: "Auto seat: Not known yet." }))
    .toBeVisible();
});

it("limits only third party Antigravity models and clears the badge at reset", async () => {
  using _timers = fakeTimers();
  vi.setSystemTime(quotaCheckedAt);
  const agy = ProviderInstanceId.make("antigravity");
  const picked: string[] = [];
  const models = (
    [
      ["gemini-4-neon", "Gemini 4 Neon"],
      ["gemini-4-carbon", "Gemini 4 Carbon"],
      ["gemini-4-hydrogen", "Gemini 4 Hydrogen"],
      ["gemini-pro-orchestrator-neon", "Orchestrator (Neon)"],
      ["gemini-pro-orchestrator", "Orchestrator (Carbon)"],
      ["gemini-pro-orchestrator-argon", "Orchestrator (Argon)"],
      ["claude-opus-5-5", "Claude Opus 5.5"],
      ["claude-sonnet-5-5", "Claude Sonnet 5.5 (workspace model with a long display name)"],
    ] as const
  ).map(([slug, name]) => ({ slug, name, isCustom: false, capabilities: {} }));

  const entries = deriveProviderInstanceEntries([
    {
      instanceId: agy,
      driver: ProviderDriverKind.make("antigravity"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: quotaCheckedAt,
      models,
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt: quotaCheckedAt,
        windows: [
          { id: "gemini-5h", kind: "session", label: "Gemini", usedPercent: 0 },
          {
            id: "gemini-weekly",
            kind: "weekly",
            label: "Gemini",
            usedPercent: 0.05061626434326172,
          },
          { id: "3p-5h", kind: "session", label: "Third party", usedPercent: 0 },
          {
            id: "3p-weekly",
            kind: "weekly",
            label: "Third party",
            usedPercent: 100,
            resetsAt: "2026-09-03T12:01:00.000Z",
          },
        ],
      },
    },
  ]);
  await using _screen = await render(
    <ProviderModelPicker
      environmentId={null}
      activeInstanceId={agy}
      model="gemini-4-neon"
      lockedProvider={null}
      instanceEntries={entries}
      modelOptionsByInstance={new Map([[agy, models]])}
      triggerAriaLabel="Choose model"
      onInstanceModelChange={(_, model) => picked.push(model)}
    />,
  );
  await page.getByRole("button", { name: "Choose model" }).click();
  for (const model of models) {
    const row = page.getByRole("option", { name: model.name, exact: false });
    await expect.element(row).toBeVisible();
    const badge = row.getByText(/^Limited/);
    if (model.slug.startsWith("gemini-")) {
      await expect.element(badge).not.toBeInTheDocument();
    } else {
      await expect.element(badge).toBeInTheDocument();
      const badgeLabel = badge.element();
      expect(badgeLabel.closest("[data-slot=badge]")?.getAttribute("title")).toMatch(/^Limited/);
      if (!badgeLabel.classList.contains("sr-only")) {
        expect(badgeLabel.scrollWidth).toBeLessThanOrEqual(badgeLabel.clientWidth);
      }
    }
  }
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60_000);
  });
  await expect.element(page.getByText(/^Limited/).first()).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("option", { name: /Claude Opus 5\.5/ }).getByText("Not known yet"))
    .toBeVisible();
  await page.getByRole("option", { name: "Gemini 4 Carbon", exact: false }).click();
  expect(picked).toEqual(["gemini-4-carbon"]);
});

it("offers an appeal instead of a quota badge for disabled access", async () => {
  const agy = ProviderInstanceId.make("antigravity");
  const models = [
    { slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: {} },
  ];
  const entries = deriveProviderInstanceEntries([
    {
      instanceId: agy,
      driver: ProviderDriverKind.make("antigravity"),
      enabled: true,
      installed: true,
      version: null,
      status: "error",
      availability: "unavailable",
      message: "Antigravity access is disabled for this account.",
      accessRecovery: { label: "Submit Appeal", url: "https://antigravity.google.com/appeal" },
      auth: { status: "authenticated" },
      checkedAt: quotaCheckedAt,
      models,
      slashCommands: [],
      skills: [],
    },
  ]);
  await using _screen = await render(
    <ProviderModelPicker
      environmentId={null}
      activeInstanceId={agy}
      model="gemini-4-neon"
      lockedProvider={null}
      instanceEntries={entries}
      modelOptionsByInstance={new Map([[agy, models]])}
      triggerAriaLabel="Choose model"
      onInstanceModelChange={() => {
        throw Error("Disabled model selected");
      }}
    />,
  );
  await page.getByRole("button", { name: "Choose model" }).click();
  await expect
    .element(page.getByRole("link", { name: "Submit Appeal" }))
    .toHaveAttribute("href", "https://antigravity.google.com/appeal");
  await expect.element(page.getByText(/access refused$/)).toBeInTheDocument();
  await expect.element(page.getByText(/^Limited/)).not.toBeInTheDocument();
  await expect.element(page.getByRole("option", { name: /Gemini 4 Neon/ })).not.toBeInTheDocument();
});

it("shows an appeal pending until the recheck it joined answers", async () => {
  let answer = () => {};
  let checks = 0;
  const onRecheck = () =>
    new Promise<void>((resolve) => {
      checks += 1;
      answer = resolve;
    });
  await using screen = await render(
    <AccessAppealLink
      recovery={{ label: "Submit Appeal", url: "https://antigravity.google.com/appeal" }}
      onRecheck={onRecheck}
    />,
  );
  const appealLink = screen.getByRole("link", { name: /Submit Appeal$/ });
  // The appeal page opens in a new tab; the test stays on this one.
  const keepTab = (event: MouseEvent) => event.preventDefault();
  document.addEventListener("click", keepTab, { capture: true });
  try {
    await appealLink.click();
  } finally {
    document.removeEventListener("click", keepTab, { capture: true });
  }
  await expect.element(appealLink).toHaveAttribute("aria-disabled", "true");
  await expect.element(appealLink).not.toHaveAttribute("href");
  await expect.element(screen.getByRole("status", { name: "Loading" })).toBeVisible();
  expect(checks).toBe(1);

  await act(() => answer());
  await expect.element(appealLink).toHaveAttribute("href", "https://antigravity.google.com/appeal");
  await expect.element(appealLink).not.toHaveAttribute("aria-disabled");
  await expect.element(screen.getByRole("status", { name: "Loading" })).not.toBeInTheDocument();
});

it("shows a seat whose usage was never read as not known yet and a full one with its reset", async () => {
  using _timers = fakeTimers();
  vi.setSystemTime(quotaCheckedAt);
  const unread = ProviderInstanceId.make("antigravity");
  const read = ProviderInstanceId.make("codex");
  const seat = (instanceId: ProviderInstanceId, slug: string, name: string) => ({
    instanceId,
    driver: ProviderDriverKind.make(instanceId),
    enabled: true,
    installed: true,
    version: null,
    status: "ready" as const,
    auth: { status: "authenticated" as const },
    checkedAt: quotaCheckedAt,
    models: [{ slug, name, isCustom: false, capabilities: {} }],
    slashCommands: [],
    skills: [],
  });
  const resetsAt = new Date(Date.parse(quotaCheckedAt) + 2 * 60 * 60_000).toISOString();
  const entries = deriveProviderInstanceEntries([
    seat(unread, "gemini-4-neon", "Gemini 4 Neon"),
    {
      ...seat(read, "gpt-5.5", "GPT-5.5"),
      usageLimits: {
        checkedAt: quotaCheckedAt,
        windows: [{ id: "primary", kind: "session", label: "5h", usedPercent: 100, resetsAt }],
      },
    },
  ]);
  await using _screen = await render(
    <ProviderModelPicker
      environmentId={null}
      activeInstanceId={unread}
      model="gemini-4-neon"
      lockedProvider={null}
      instanceEntries={entries}
      modelOptionsByInstance={
        new Map([
          [unread, entries[0]!.snapshot.models],
          [read, entries[1]!.snapshot.models],
        ])
      }
      triggerAriaLabel="Choose model"
      onInstanceModelChange={() => {}}
    />,
  );
  await page.getByRole("button", { name: "Choose model" }).click();
  await page.getByRole("button", { name: /^Antigravity/ }).click();
  await expect
    .element(page.getByRole("option", { name: /Gemini 4 Neon/ }).getByText("Not known yet"))
    .toBeVisible();
  await page.getByRole("button", { name: /^Codex/ }).click();
  await expect
    .element(page.getByRole("option", { name: /GPT-5\.5/ }).getByText(/^Limited until \S/))
    .toBeVisible();
});

it("keeps names on one line and usage badges on one right edge at every width", async () => {
  const seat = ProviderInstanceId.make("claudeAgent");
  const names = [
    "Claude Fable 5.2",
    "Claude Opus 5.5",
    "Claude Sonnet 5.5",
    "Claude Haiku 5.5",
    "Claude Opus 5.5 (Thinking)",
    "Gemini 3.8 Flash (Medium)",
    "Claude Opus 5",
    "Claude Sonnet 5",
    "Claude Haiku 5",
    "Claude Opus 4.8",
    "Claude Sonnet 4.8",
    "Claude Haiku 4.8",
  ];
  const models = names.map((name, index) => ({
    slug: `model-${index}`,
    name,
    isCustom: false,
    capabilities: {},
  }));
  const entries = deriveProviderInstanceEntries([
    {
      instanceId: seat,
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: quotaCheckedAt,
      unknownSince: quotaCheckedAt,
      models,
      slashCommands: [],
      skills: [],
    },
  ]);
  const jumpBindings: ResolvedKeybindingsConfig = Array.from({ length: 9 }, (_, index) => ({
    command: `modelPicker.jump.${index + 1}` as ResolvedKeybindingsConfig[number]["command"],
    shortcut: {
      key: String(index + 1),
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      modKey: true,
    },
    whenAst: { type: "identifier", name: "modelPickerOpen" },
  }));
  for (const width of [360, 1024, 1920]) {
    await page.viewport(width, 900);
    await using _screen = await render(
      <ProviderModelPicker
        environmentId={null}
        activeInstanceId={seat}
        model="model-0"
        lockedProvider={null}
        instanceEntries={entries}
        keybindings={jumpBindings}
        modelOptionsByInstance={new Map([[seat, models]])}
        triggerAriaLabel="Choose model"
        onInstanceModelChange={() => {}}
      />,
    );
    await page.getByRole("button", { name: "Choose model" }).click();
    const rowOf = (name: string) =>
      page.getByRole("option", {
        name: new RegExp(`^${name.replace(/[.()]/g, "\\$&")}\\s*,`),
      });
    await expect.element(rowOf(names[0]!)).toBeInTheDocument();
    const rowObservers = vi
      .spyOn(ResizeObserver.prototype, "observe")
      .mockName("ResizeObserver.observe");
    const badgeFormQueries = vi.spyOn(Element.prototype, "querySelectorAll");
    for (const name of names) {
      await expect.element(rowOf(name)).toBeInTheDocument();
      rowOf(name).element().scrollIntoView({ block: "nearest" });
    }
    expect(
      rowObservers.mock.calls.filter(([target]) => target.closest("[role=option]") !== null),
      `rows observed while scrolling at ${width}px`,
    ).toEqual([]);
    expect(
      badgeFormQueries.mock.calls.filter(([selector]) =>
        selector.includes("data-model-usage-slot"),
      ),
      `badge form decided while scrolling at ${width}px`,
    ).toEqual([]);
    rowObservers.mockRestore();
    badgeFormQueries.mockRestore();
    const badgeInsets = new Set<number>();
    const forms = new Set<string>();
    for (const name of names) {
      const row = rowOf(name);
      await expect.element(row).toBeInTheDocument();
      row.element().scrollIntoView({ block: "nearest" });
      const where = `${name} at ${width}px`;
      const rowRect = row.element().getBoundingClientRect();
      const pill = row.element().querySelector<HTMLElement>("[data-slot=badge]")!;
      expect(pill.title, where).toBe("Not known yet");
      expect(pill.textContent, where).toContain("Not known yet");
      const pillRect = pill.getBoundingClientRect();
      const label = [...row.element().querySelectorAll("div")].find(
        (element) => element.firstChild?.textContent === name,
      )!;
      expect(label.getBoundingClientRect().height, where).toBeLessThan(24);
      expect(
        Math.abs(pillRect.top + pillRect.height / 2 - (rowRect.top + rowRect.height / 2)),
        where,
      ).toBeLessThan(2);
      expect(label.getBoundingClientRect().right, where).toBeLessThanOrEqual(pillRect.left);
      const text = pill.querySelector("span")!;
      if (pillRect.width < 32) {
        forms.add("icon");
      } else {
        forms.add("full");
        expect(text.scrollWidth, where).toBeLessThanOrEqual(text.clientWidth);
        expect(label.scrollWidth, where).toBeLessThanOrEqual(label.clientWidth);
      }
      badgeInsets.add(Math.round(rowRect.right - pillRect.right));
    }
    expect([...badgeInsets], `badge right edge at ${width}px`).toHaveLength(1);
    expect([...forms], `badge forms at ${width}px`).toHaveLength(1);
    if (width === 360) expect([...forms], "badge form at 360px").toEqual(["icon"]);
  }
});
