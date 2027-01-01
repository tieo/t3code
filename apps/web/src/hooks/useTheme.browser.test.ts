import { describe, expect, it, vi } from "vite-plus/test";

class FakeMediaQueryList extends EventTarget {
  constructor(public matches: boolean) {
    super();
  }
  media = "(prefers-color-scheme: dark)";
  flip(matches: boolean) {
    this.matches = matches;
    this.dispatchEvent(new Event("change"));
  }
}

const realMatchMedia = window.matchMedia;

async function loadThemeModuleWithSystemDark(systemDark: boolean) {
  localStorage.clear();
  document.documentElement.classList.remove("dark");
  const mq = new FakeMediaQueryList(systemDark);
  window.matchMedia = ((query: string) =>
    query === mq.media ? mq : realMatchMedia.call(window, query)) as typeof window.matchMedia;
  vi.resetModules();
  const theme = await import("./useTheme");
  return {
    mq,
    theme,
    [Symbol.dispose]: () => {
      window.matchMedia = realMatchMedia;
    },
  };
}

describe("system appearance before the first subscriber", () => {
  it.each([
    { from: true, to: false, appearance: "light" },
    { from: false, to: true, appearance: "dark" },
  ] as const)(
    "a change before the first subscription is applied once it subscribes ($appearance)",
    async ({ from, to, appearance }) => {
      using system = await loadThemeModuleWithSystemDark(from);
      const { mq, theme } = system;
      expect(document.documentElement.classList.contains("dark")).toBe(from);

      mq.flip(to);
      const unsubscribe = theme.subscribeRenderedAppearance(() => {});

      expect(document.documentElement.classList.contains("dark")).toBe(to);
      expect(theme.getRenderedAppearance()).toBe(appearance);
      unsubscribe();
    },
  );

  it("tells a listener that read the appearance before subscribing about the change", async () => {
    using system = await loadThemeModuleWithSystemDark(true);
    const { mq, theme } = system;
    expect(theme.getRenderedAppearance()).toBe("dark");

    mq.flip(false);
    const seen = theme.getRenderedAppearance();
    const listener = vi.fn();
    const unsubscribe = theme.subscribeRenderedAppearance(listener);

    expect(seen).toBe("dark");
    expect(theme.getRenderedAppearance()).toBe("light");
    expect(listener).toHaveBeenCalled();
    unsubscribe();
  });
});

it("switches the rendered palette per display and restores the regular theme", async () => {
  const details = Object.assign(new EventTarget(), {
    currentScreen: { label: "DEL DELL U2415" },
  });
  const permission = Object.assign(new EventTarget(), { state: "granted" });
  const getScreenDetails = vi.fn(async () => details);
  vi.stubGlobal("getScreenDetails", getScreenDetails);
  const query = vi
    .spyOn(navigator.permissions, "query")
    .mockResolvedValue(permission as PermissionStatus);
  try {
    using system = await loadThemeModuleWithSystemDark(false);
    const { theme } = system;
    const unsubscribe = theme.subscribeRenderedAppearance(() => {});
    try {
      expect(await theme.setOledTheme("__oled")).toBe("saved");
      await vi.waitFor(() => expect(getScreenDetails).toHaveBeenCalledTimes(2));
      const move = (label: string) => {
        details.currentScreen = { label };
        details.dispatchEvent(new Event("currentscreenchange"));
      };
      move("SAM Odyssey G73SH");
      expect(theme.getThemeSnapshot().activeTheme).toBe("__oled");
      expect(document.documentElement.style.getPropertyValue("--app-theme-canvas")).toBe("#000000");
      expect(theme.getRenderedAppearance()).toBe("dark");
      move("Unknown display");
      expect(theme.getRenderedAppearance()).toBe("light");
      move("SAM Odyssey G73SH");
      permission.state = "denied";
      permission.dispatchEvent(new Event("change"));
      expect(theme.getRenderedAppearance()).toBe("light");
      expect(await theme.setOledTheme(null)).toBe("saved");
      expect(theme.getThemeSnapshot().oledTheme).toBeNull();
    } finally {
      unsubscribe();
    }
  } finally {
    query.mockRestore();
    vi.unstubAllGlobals();
    localStorage.clear();
  }
});
